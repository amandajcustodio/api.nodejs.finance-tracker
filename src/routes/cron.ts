/**
 * Rotina diária (Vercel Cron, 08:00 de Brasília):
 *  1. Sincroniza o Open Finance de quem configurou o Meu Pluggy.
 *  2. Envia um resumo push com o que vence hoje, amanhã e o que está atrasado.
 */
import { and, eq, isNull, lte, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { db } from '../db/client.js';
import { despesa, despesaParcela, integracaoPluggy, receita, receitaParcela, usuario } from '../db/schema.js';
import { env } from '../env.js';
import { safeEqual } from '../lib/crypto.js';
import { HttpError } from '../lib/errors.js';
import { hojeBR } from '../lib/finance.js';
import { claimNotification, releaseNotification, sendToUser } from '../services/notifications.js';
import { syncUser } from '../services/pluggy-sync.js';

const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

export const cronRoutes = new Hono().get('/diario', async (c) => {
  const secret = env().CRON_SECRET;
  const auth = c.req.header('authorization') ?? '';
  if (!secret || !safeEqual(auth, `Bearer ${secret}`)) throw new HttpError(401, 'Não autorizado.');

  const hoje = hojeBR();
  const amanha = hojeBR(1);
  const report = { synced: 0, notified: 0, errors: 0 };

  // 1) Open Finance
  const integracoes = await db().select({ usuario_id: integracaoPluggy.usuario_id }).from(integracaoPluggy);
  for (const { usuario_id } of integracoes) {
    try {
      const s = await syncUser(usuario_id);
      report.synced++;
      const novos = s.imported + s.card_expenses;
      if (novos > 0 && (await claimNotification(usuario_id, `sync:${hoje}`))) {
        await sendToUser(usuario_id, {
          title: 'Movimentações importadas',
          body: `${novos} nova(s) transação(ões) do banco${s.reconciled ? `, ${s.reconciled} conciliada(s) automaticamente` : ''}.`,
          url: '/transactions',
          tag: 'sync',
        });
      }
    } catch {
      report.errors++;
    }
  }

  // 2) Vencimentos
  const usuarios = await db()
    .select({ id: usuario.id })
    .from(usuario)
    .where(and(eq(usuario.ativo, true), isNull(usuario.excluido_em)));

  for (const { id: userId } of usuarios) {
    const desp = await db()
      .select({ valor: despesaParcela.valor, venc: despesaParcela.data_vencimento })
      .from(despesaParcela)
      .innerJoin(despesa, eq(despesa.id, despesaParcela.despesa_id))
      .where(
        and(
          eq(despesa.usuario_id, userId),
          eq(despesa.ativa, true),
          eq(despesaParcela.status, 'PENDENTE'),
          lte(despesaParcela.data_vencimento, amanha),
          sql`${despesaParcela.data_vencimento} >= ${hojeBR(-60)}`,
        ),
      );
    const rec = await db()
      .select({ valor: receitaParcela.valor, venc: receitaParcela.data_vencimento })
      .from(receitaParcela)
      .innerJoin(receita, eq(receita.id, receitaParcela.receita_id))
      .where(
        and(
          eq(receita.usuario_id, userId),
          eq(receita.ativa, true),
          eq(receitaParcela.status, 'PENDENTE'),
          eq(receitaParcela.data_vencimento, hoje),
        ),
      );

    const grupo = (venc: (v: string) => boolean) => {
      const itens = desp.filter((d) => venc(d.venc));
      return { n: itens.length, total: itens.reduce((s, d) => s + Number(d.valor), 0) };
    };
    const hojeG = grupo((v) => v === hoje);
    const amanhaG = grupo((v) => v === amanha);
    const atrasG = grupo((v) => v < hoje);
    const recTotal = rec.reduce((s, r) => s + Number(r.valor), 0);

    const linhas = [
      hojeG.n && `${hojeG.n} conta(s) vence(m) hoje: ${brl(hojeG.total)}`,
      amanhaG.n && `${amanhaG.n} vence(m) amanhã: ${brl(amanhaG.total)}`,
      atrasG.n && `${atrasG.n} em atraso: ${brl(atrasG.total)}`,
      rec.length && `${rec.length} receita(s) prevista(s) hoje: ${brl(recTotal)}`,
    ].filter(Boolean) as string[];
    if (!linhas.length) continue;

    const chave = `resumo:${hoje}`;
    if (!(await claimNotification(userId, chave))) continue;
    try {
      const sent = await sendToUser(userId, {
        title: hojeG.n || atrasG.n ? '⚠️ Contas para pagar' : 'Lembrete financeiro',
        body: linhas.join(' · '),
        url: '/expenses',
        tag: 'vencimentos',
      });
      if (sent) report.notified++;
      else await releaseNotification(userId, chave);
    } catch {
      await releaseNotification(userId, chave);
      report.errors++;
    }
  }

  return c.json(report);
});
