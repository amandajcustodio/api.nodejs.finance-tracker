/**
 * Rotina diária (Vercel Cron, 08:00 de Brasília):
 *  1. Sincroniza o Open Finance de quem configurou o Meu Pluggy.
 *     Sincroniza os saldos das contas Binance.
 *  2. Atualiza as cotações dos investimentos com cotação automática.
 *  3. Avisa sobre investimentos que vencem em 7 dias ou hoje.
 *  4. Envia um resumo push com o que vence hoje, amanhã e o que está atrasado.
 */
import { and, eq, inArray, isNull, lte, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { db } from '../db/client.js';
import { expenseInstallments, expenses, incomeInstallments, incomes, binanceIntegrations, investments, pluggyIntegrations, users } from '../db/schema.js';
import { env } from '../env.js';
import { safeEqual } from '../lib/crypto.js';
import { HttpError } from '../lib/errors.js';
import { todayBR } from '../lib/finance.js';
import { claimNotification, releaseNotification, sendToUser } from '../services/notifications.js';
import { syncBinance } from '../services/binance-sync.js';
import { syncUser } from '../services/pluggy-sync.js';
import { refreshQuotes } from '../services/quotes.js';

const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

export const cronRoutes = new Hono().get('/daily', async (c) => {
  const secret = env().CRON_SECRET;
  const auth = c.req.header('authorization') ?? '';
  if (!secret || !safeEqual(auth, `Bearer ${secret}`)) throw new HttpError(401, 'Não autorizado.');

  const today = todayBR();
  const tomorrow = todayBR(1);
  const report = { synced: 0, quoted: 0, notified: 0, errors: 0 };

  // 1) Open Finance
  // Um usuário pode ter várias integrações: syncUser cuida de todas de uma vez.
  const integrations = await db().selectDistinct({ user_id: pluggyIntegrations.user_id }).from(pluggyIntegrations);
  for (const { user_id } of integrations) {
    try {
      const s = await syncUser(user_id);
      report.synced++;
      const newItems = s.imported + s.card_expenses;
      if (newItems > 0 && (await claimNotification(user_id, `sync:${today}`))) {
        await sendToUser(user_id, {
          title: 'Movimentações importadas',
          body: `${newItems} nova(s) transação(ões) do banco${s.reconciled ? `, ${s.reconciled} conciliada(s) automaticamente` : ''}.`,
          url: '/transactions',
          tag: 'sync',
        });
      }
    } catch {
      report.errors++;
    }
  }

  // 1b) Binance
  const binanceUsers = await db().selectDistinct({ user_id: binanceIntegrations.user_id }).from(binanceIntegrations);
  for (const { user_id } of binanceUsers) {
    try {
      const b = await syncBinance(user_id);
      report.synced++;
      if (b.errors.length) report.errors++;
    } catch {
      report.errors++;
    }
  }

  // 2) Cotações automáticas
  const quoteUsers = await db()
    .selectDistinct({ user_id: investments.user_id })
    .from(investments)
    .where(and(eq(investments.active, true), eq(investments.auto_quote, true)));
  for (const { user_id } of quoteUsers) {
    try {
      const q = await refreshQuotes(user_id);
      report.quoted += q.updated;
      if (q.errors.length) report.errors++;
    } catch {
      report.errors++;
    }
  }

  // 3) Vencimento de investimentos (7 dias antes e no dia)
  const in7 = todayBR(7);
  const maturing = await db()
    .select({ id: investments.id, user_id: investments.user_id, name: investments.name, date: investments.maturity_date, value: investments.current_value })
    .from(investments)
    .where(and(eq(investments.active, true), inArray(investments.maturity_date, [today, in7])));
  for (const m of maturing) {
    const days = m.date === today ? 0 : 7;
    const key = `maturity:${m.id}:${m.date}:${days}`;
    if (!(await claimNotification(m.user_id, key))) continue;
    try {
      const sent = await sendToUser(m.user_id, {
        title: days ? 'Investimento vence em 7 dias' : 'Investimento vence hoje',
        body: `${m.name} · ${brl(Number(m.value))}. Decida se vai resgatar ou reinvestir.`,
        url: `/investments/${m.id}`,
        tag: `maturity-${m.id}`,
      });
      if (sent) report.notified++;
      else await releaseNotification(m.user_id, key);
    } catch {
      await releaseNotification(m.user_id, key);
      report.errors++;
    }
  }

  // 4) Vencimentos
  const activeUsers = await db()
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.active, true), isNull(users.deleted_at)));

  for (const { id: userId } of activeUsers) {
    const due = await db()
      .select({ amount: expenseInstallments.amount, dueDate: expenseInstallments.due_date })
      .from(expenseInstallments)
      .innerJoin(expenses, eq(expenses.id, expenseInstallments.expense_id))
      .where(
        and(
          eq(expenses.user_id, userId),
          eq(expenses.active, true),
          eq(expenseInstallments.status, 'pending'),
          lte(expenseInstallments.due_date, tomorrow),
          sql`${expenseInstallments.due_date} >= ${todayBR(-60)}`,
        ),
      );
    const expected = await db()
      .select({ amount: incomeInstallments.amount })
      .from(incomeInstallments)
      .innerJoin(incomes, eq(incomes.id, incomeInstallments.income_id))
      .where(
        and(
          eq(incomes.user_id, userId),
          eq(incomes.active, true),
          eq(incomeInstallments.status, 'pending'),
          eq(incomeInstallments.due_date, today),
        ),
      );

    const group = (match: (dueDate: string) => boolean) => {
      const items = due.filter((d) => match(d.dueDate));
      return { n: items.length, total: items.reduce((s, d) => s + Number(d.amount), 0) };
    };
    const dueToday = group((v) => v === today);
    const dueTomorrow = group((v) => v === tomorrow);
    const overdue = group((v) => v < today);
    const incomeTotal = expected.reduce((s, r) => s + Number(r.amount), 0);

    const lines = [
      dueToday.n && `${dueToday.n} conta(s) vence(m) hoje: ${brl(dueToday.total)}`,
      dueTomorrow.n && `${dueTomorrow.n} vence(m) amanhã: ${brl(dueTomorrow.total)}`,
      overdue.n && `${overdue.n} em atraso: ${brl(overdue.total)}`,
      expected.length && `${expected.length} receita(s) prevista(s) hoje: ${brl(incomeTotal)}`,
    ].filter(Boolean) as string[];
    if (!lines.length) continue;

    const key = `summary:${today}`;
    if (!(await claimNotification(userId, key))) continue;
    try {
      const sent = await sendToUser(userId, {
        title: dueToday.n || overdue.n ? '⚠️ Contas para pagar' : 'Lembrete financeiro',
        body: lines.join(' · '),
        url: '/expenses',
        tag: 'due-dates',
      });
      if (sent) report.notified++;
      else await releaseNotification(userId, key);
    } catch {
      await releaseNotification(userId, key);
      report.errors++;
    }
  }

  return c.json(report);
});
