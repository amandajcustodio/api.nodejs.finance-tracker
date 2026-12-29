/**
 * Integrações Open Finance (Meu Pluggy). Um mesmo login pode ter várias
 * integrações — por exemplo, uma para cada pessoa da família —, cada uma com
 * suas próprias credenciais, conexões (item ids) e pessoa titular.
 */
import { and, asc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { db } from '../db/client.js';
import { banks, creditCards, pluggyIntegrations } from '../db/schema.js';
import { body, type AppEnv } from '../http/types.js';
import { name, uuid } from '../http/validation.js';
import { encrypt } from '../lib/crypto.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { money } from '../lib/finance.js';
import { toBank, toCard, toPluggyIntegration } from '../lib/mappers.js';
import { ownedBank, ownedCard, ownedHolder } from '../services/ownership.js';
import { PluggyClient, type PluggyAccount } from '../services/pluggy-client.js';
import { pluggyClientsFor, syncUser } from '../services/pluggy-sync.js';

const pluggyId = z.string().trim().min(8).max(64).regex(/^[A-Za-z0-9-]+$/, 'formato inválido');
const MAX_INTEGRATIONS = 10;

const integrationFields = {
  name: name(60),
  holder_id: uuid.nullable(),
  client_id: pluggyId,
  client_secret: z.string().trim().min(8).max(200),
  item_ids: z.array(pluggyId).min(1).max(5),
};

async function ownedIntegration(userId: string, id: string) {
  const [row] = await db()
    .select()
    .from(pluggyIntegrations)
    .where(and(eq(pluggyIntegrations.id, id), eq(pluggyIntegrations.user_id, userId)));
  if (!row) throw notFound('Integração Pluggy');
  return row;
}

async function assertUniqueClient(userId: string, clientId: string, ignoreId?: string) {
  const rows = await db()
    .select({ id: pluggyIntegrations.id })
    .from(pluggyIntegrations)
    .where(and(eq(pluggyIntegrations.user_id, userId), eq(pluggyIntegrations.client_id, clientId)));
  if (rows.some((r) => r.id !== ignoreId)) throw conflict('Já existe uma integração com este Client ID.');
}

export const integrationRoutes = new Hono<AppEnv>()
  /** Lista as integrações — nunca devolve o client secret. */
  .get('/pluggy', async (c) => {
    const rows = await db()
      .select()
      .from(pluggyIntegrations)
      .where(eq(pluggyIntegrations.user_id, c.get('userId')))
      .orderBy(asc(pluggyIntegrations.created_at));
    return c.json(rows.map(toPluggyIntegration));
  })
  .post('/pluggy', async (c) => {
    const userId = c.get('userId');
    const input = await body(
      c,
      z.strictObject({ ...integrationFields, holder_id: integrationFields.holder_id.default(null) }),
    );
    const existing = await db()
      .select({ id: pluggyIntegrations.id })
      .from(pluggyIntegrations)
      .where(eq(pluggyIntegrations.user_id, userId));
    if (existing.length >= MAX_INTEGRATIONS) throw badRequest(`Limite de ${MAX_INTEGRATIONS} integrações atingido.`);
    if (input.holder_id) await ownedHolder(db(), userId, input.holder_id);
    await assertUniqueClient(userId, input.client_id);
    await new PluggyClient(input.client_id, input.client_secret).check(); // valida antes de salvar
    const [row] = await db()
      .insert(pluggyIntegrations)
      .values({
        user_id: userId,
        name: input.name,
        holder_id: input.holder_id,
        client_id: input.client_id,
        client_secret_encrypted: encrypt(input.client_secret),
        item_ids: [...new Set(input.item_ids)],
      })
      .returning();
    return c.json(toPluggyIntegration(row), 201);
  })
  .patch('/pluggy/:id', async (c) => {
    const userId = c.get('userId');
    const id = uuid.parse(c.req.param('id'));
    const input = await body(c, z.strictObject(integrationFields).partial());
    const current = await ownedIntegration(userId, id);
    if (input.holder_id) await ownedHolder(db(), userId, input.holder_id);
    const clientId = input.client_id ?? current.client_id;
    if (input.client_id) await assertUniqueClient(userId, input.client_id, id);
    // Trocar o Client ID exige informar o secret correspondente.
    if (input.client_id && input.client_id !== current.client_id && !input.client_secret) {
      throw badRequest('Informe o Client Secret do novo Client ID.');
    }
    let encryptedSecret: string | undefined;
    if (input.client_secret) {
      await new PluggyClient(clientId, input.client_secret).check();
      encryptedSecret = encrypt(input.client_secret);
    }
    const [row] = await db()
      .update(pluggyIntegrations)
      .set({
        name: input.name,
        holder_id: input.holder_id,
        client_id: input.client_id,
        client_secret_encrypted: encryptedSecret,
        item_ids: input.item_ids ? [...new Set(input.item_ids)] : undefined,
        last_error: input.client_secret || input.item_ids ? null : undefined,
        updated_at: new Date(),
      })
      .where(eq(pluggyIntegrations.id, id))
      .returning();
    return c.json(toPluggyIntegration(row));
  })
  /** Remove a integração e desvincula só as contas que vinham dela (os dados importados ficam). */
  .delete('/pluggy/:id', async (c) => {
    const userId = c.get('userId');
    const id = uuid.parse(c.req.param('id'));
    await ownedIntegration(userId, id);
    await db().transaction(async (tx) => {
      const unlink = { pluggy_account_id: null, pluggy_integration_id: null, updated_at: new Date() };
      await tx
        .update(banks)
        .set(unlink)
        .where(and(eq(banks.user_id, userId), eq(banks.pluggy_integration_id, id)));
      await tx
        .update(creditCards)
        .set(unlink)
        .where(and(eq(creditCards.user_id, userId), eq(creditCards.pluggy_integration_id, id)));
      await tx.delete(pluggyIntegrations).where(eq(pluggyIntegrations.id, id));
    });
    return c.body(null, 204);
  })
  /** Contas de todas as integrações + a que banco/cartão cada uma está vinculada. */
  .get('/pluggy/accounts', async (c) => {
    const userId = c.get('userId');
    const clients = await pluggyClientsFor(userId);
    const bankRows = await db().select().from(banks).where(eq(banks.user_id, userId));
    const cardRows = await db().select().from(creditCards).where(eq(creditCards.user_id, userId));
    const accounts = [];
    const errors: string[] = [];
    for (const { cfg, client } of clients) {
      for (const itemId of cfg.item_ids) {
        try {
          for (const a of await client.getAccounts(itemId)) {
            accounts.push({
              id: a.id,
              item_id: a.itemId,
              integration_id: cfg.id,
              integration_name: cfg.name,
              type: a.type === 'CREDIT' ? 'card' : 'bank',
              name: a.marketingName || a.name,
              number: a.number ?? null,
              balance: a.balance,
              linked_id:
                (a.type === 'CREDIT' ? cardRows : bankRows).find((x) => x.pluggy_account_id === a.id)?.id ?? null,
            });
          }
        } catch (err) {
          errors.push(`${cfg.name}: ${(err as Error).message}`.slice(0, 200));
        }
      }
    }
    return c.json({ accounts, errors });
  })
  /** Vincula uma conta Pluggy a um banco/cartão existente, cria um novo, ou desvincula. */
  .put('/pluggy/accounts/:accountId', async (c) => {
    const userId = c.get('userId');
    const accountId = pluggyId.parse(c.req.param('accountId'));
    const input = await body(
      c,
      z.strictObject({
        integration_id: uuid,
        type: z.enum(['bank', 'card']),
        target_id: uuid.nullable(),
        create: z.boolean().default(false),
      }),
    );
    const found = (await pluggyClientsFor(userId)).find((x) => x.cfg.id === input.integration_id);
    if (!found) throw notFound('Integração Pluggy');
    let account: PluggyAccount | undefined;
    for (const itemId of found.cfg.item_ids) {
      account ??= (await found.client.getAccounts(itemId)).find((a) => a.id === accountId);
    }
    if (!account) throw notFound('Conta Pluggy');
    const link = { pluggy_account_id: accountId, pluggy_integration_id: found.cfg.id };
    const unlink = { pluggy_account_id: null, pluggy_integration_id: null };

    if (input.type === 'bank') {
      await db()
        .update(banks)
        .set(unlink)
        .where(and(eq(banks.user_id, userId), eq(banks.pluggy_account_id, accountId)));
      if (input.create) {
        const [row] = await db()
          .insert(banks)
          .values({
            user_id: userId,
            holder_id: found.cfg.holder_id,
            name: (account.marketingName || account.name).slice(0, 120),
            initial_balance: money(account.balance),
            current_balance: money(account.balance),
            ...link,
          })
          .returning();
        return c.json(toBank(row));
      }
      if (input.target_id) {
        const bank = await ownedBank(db(), userId, input.target_id);
        const [row] = await db()
          .update(banks)
          .set({ ...link, holder_id: bank.holder_id ?? found.cfg.holder_id, updated_at: new Date() })
          .where(eq(banks.id, input.target_id))
          .returning();
        return c.json(toBank(row));
      }
      return c.body(null, 204);
    }

    await db()
      .update(creditCards)
      .set(unlink)
      .where(and(eq(creditCards.user_id, userId), eq(creditCards.pluggy_account_id, accountId)));
    if (input.create) {
      const digits = account.number?.replace(/\D/g, '').slice(-4);
      const [row] = await db()
        .insert(creditCards)
        .values({
          user_id: userId,
          holder_id: found.cfg.holder_id,
          nickname: (account.marketingName || account.name).slice(0, 80),
          last_digits: digits && digits.length === 4 ? digits : null,
          credit_limit: account.creditData?.creditLimit ? money(account.creditData.creditLimit) : null,
          ...link,
        })
        .returning();
      return c.json(toCard(row));
    }
    if (input.target_id) {
      const card = await ownedCard(db(), userId, input.target_id);
      const [row] = await db()
        .update(creditCards)
        .set({ ...link, holder_id: card.holder_id ?? found.cfg.holder_id, updated_at: new Date() })
        .where(eq(creditCards.id, input.target_id))
        .returning();
      return c.json(toCard(row));
    }
    return c.body(null, 204);
  })
  .post('/pluggy/sync', async (c) => {
    return c.json(await syncUser(c.get('userId')));
  });
