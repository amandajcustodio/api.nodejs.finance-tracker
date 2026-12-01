import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { db } from '../db/client.js';
import { banco, cartao, integracaoPluggy } from '../db/schema.js';
import { body, type AppEnv } from '../http/types.js';
import { uuid } from '../http/validation.js';
import { encrypt } from '../lib/crypto.js';
import { badRequest, notFound } from '../lib/errors.js';
import { money } from '../lib/finance.js';
import { toBank, toCard } from '../lib/mappers.js';
import { ownedBank, ownedCard } from '../services/ownership.js';
import { PluggyClient, type PluggyAccount } from '../services/pluggy-client.js';
import { pluggyClientFor, syncUser } from '../services/pluggy-sync.js';

const pluggyId = z.string().trim().min(8).max(64).regex(/^[A-Za-z0-9-]+$/, 'formato inválido');

export const integracaoRoutes = new Hono<AppEnv>()
  /** Estado da integração — nunca devolve o client secret. */
  .get('/pluggy', async (c) => {
    const [cfg] = await db().select().from(integracaoPluggy).where(eq(integracaoPluggy.usuario_id, c.get('userId')));
    return c.json(
      cfg
        ? {
            configured: true,
            client_id: cfg.client_id,
            item_ids: cfg.item_ids,
            consent_expires_at: cfg.consentimento_expira_em?.toISOString() ?? null,
            last_sync_at: cfg.ultima_sincronizacao?.toISOString() ?? null,
            last_error: cfg.ultimo_erro,
          }
        : { configured: false },
    );
  })
  .put('/pluggy', async (c) => {
    const userId = c.get('userId');
    const input = await body(
      c,
      z.strictObject({
        client_id: pluggyId,
        client_secret: z.string().trim().min(8).max(200).optional(),
        item_ids: z.array(pluggyId).min(1).max(5),
      }),
    );
    const [current] = await db().select().from(integracaoPluggy).where(eq(integracaoPluggy.usuario_id, userId));
    if (!current && !input.client_secret) throw badRequest('Informe o Client Secret.');

    let secretCifrado = current?.client_secret_cifrado;
    if (input.client_secret) {
      await new PluggyClient(input.client_id, input.client_secret).check(); // valida antes de salvar
      secretCifrado = encrypt(input.client_secret);
    }
    const values = {
      usuario_id: userId,
      client_id: input.client_id,
      client_secret_cifrado: secretCifrado!,
      item_ids: [...new Set(input.item_ids)],
      ultimo_erro: null,
      updated_at: new Date(),
    };
    await db()
      .insert(integracaoPluggy)
      .values(values)
      .onConflictDoUpdate({ target: integracaoPluggy.usuario_id, set: values });
    return c.body(null, 204);
  })
  .delete('/pluggy', async (c) => {
    const userId = c.get('userId');
    await db().delete(integracaoPluggy).where(eq(integracaoPluggy.usuario_id, userId));
    await db().update(banco).set({ pluggy_account_id: null }).where(eq(banco.usuario_id, userId));
    await db().update(cartao).set({ pluggy_account_id: null }).where(eq(cartao.usuario_id, userId));
    return c.body(null, 204);
  })
  /** Contas disponíveis no Pluggy + a que Banco/Cartão cada uma está vinculada. */
  .get('/pluggy/contas', async (c) => {
    const userId = c.get('userId');
    const found = await pluggyClientFor(userId);
    if (!found) throw notFound('Integração Pluggy');
    const accounts: PluggyAccount[] = [];
    for (const itemId of found.cfg.item_ids) accounts.push(...(await found.client.getAccounts(itemId)));
    const banks = await db().select().from(banco).where(eq(banco.usuario_id, userId));
    const cards = await db().select().from(cartao).where(eq(cartao.usuario_id, userId));
    return c.json(
      accounts.map((a) => ({
        id: a.id,
        item_id: a.itemId,
        type: a.type === 'CREDIT' ? 'card' : 'bank',
        name: a.marketingName || a.name,
        number: a.number ?? null,
        balance: a.balance,
        linked_id:
          (a.type === 'CREDIT' ? cards : banks).find((x) => x.pluggy_account_id === a.id)?.id ?? null,
      })),
    );
  })
  /** Vincula uma conta Pluggy a um Banco/Cartão existente, cria um novo, ou desvincula. */
  .put('/pluggy/contas/:accountId', async (c) => {
    const userId = c.get('userId');
    const accountId = pluggyId.parse(c.req.param('accountId'));
    const input = await body(
      c,
      z.strictObject({ type: z.enum(['bank', 'card']), target_id: uuid.nullable(), create: z.boolean().default(false) }),
    );
    const found = await pluggyClientFor(userId);
    if (!found) throw notFound('Integração Pluggy');
    let account: PluggyAccount | undefined;
    for (const itemId of found.cfg.item_ids) {
      account ??= (await found.client.getAccounts(itemId)).find((a) => a.id === accountId);
    }
    if (!account) throw notFound('Conta Pluggy');

    if (input.type === 'bank') {
      await db()
        .update(banco)
        .set({ pluggy_account_id: null })
        .where(and(eq(banco.usuario_id, userId), eq(banco.pluggy_account_id, accountId)));
      if (input.create) {
        const [row] = await db()
          .insert(banco)
          .values({
            usuario_id: userId,
            nome: (account.marketingName || account.name).slice(0, 120),
            saldo_inicial: money(account.balance),
            saldo_atual: money(account.balance),
            pluggy_account_id: accountId,
          })
          .returning();
        return c.json(toBank(row));
      }
      if (input.target_id) {
        await ownedBank(db(), userId, input.target_id);
        const [row] = await db()
          .update(banco)
          .set({ pluggy_account_id: accountId, updated_at: new Date() })
          .where(eq(banco.id, input.target_id))
          .returning();
        return c.json(toBank(row));
      }
      return c.body(null, 204);
    }

    await db()
      .update(cartao)
      .set({ pluggy_account_id: null })
      .where(and(eq(cartao.usuario_id, userId), eq(cartao.pluggy_account_id, accountId)));
    if (input.create) {
      const final = account.number?.replace(/\D/g, '').slice(-4);
      const [row] = await db()
        .insert(cartao)
        .values({
          usuario_id: userId,
          nome: (account.marketingName || account.name).slice(0, 80),
          final: final && final.length === 4 ? final : null,
          limite: account.creditData?.creditLimit ? money(account.creditData.creditLimit) : null,
          pluggy_account_id: accountId,
        })
        .returning();
      return c.json(toCard(row));
    }
    if (input.target_id) {
      await ownedCard(db(), userId, input.target_id);
      const [row] = await db()
        .update(cartao)
        .set({ pluggy_account_id: accountId, updated_at: new Date() })
        .where(eq(cartao.id, input.target_id))
        .returning();
      return c.json(toCard(row));
    }
    return c.body(null, 204);
  })
  .post('/pluggy/sincronizar', async (c) => {
    return c.json(await syncUser(c.get('userId')));
  });
