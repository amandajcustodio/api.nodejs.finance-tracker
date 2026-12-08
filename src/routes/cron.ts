/**
 * Rotina diária (Vercel Cron, 08:00 de Brasília):
 *  1. Sincroniza o Open Finance de quem configurou o Meu Pluggy.
 *  2. Envia um resumo push com o que vence hoje, amanhã e o que está atrasado.
 */
import { and, eq, isNull, lte, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { db } from '../db/client.js';
import { expenseInstallments, expenses, incomeInstallments, incomes, pluggyIntegrations, users } from '../db/schema.js';
import { env } from '../env.js';
import { safeEqual } from '../lib/crypto.js';
import { HttpError } from '../lib/errors.js';
import { todayBR } from '../lib/finance.js';
import { claimNotification, releaseNotification, sendToUser } from '../services/notifications.js';
import { syncUser } from '../services/pluggy-sync.js';

const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

export const cronRoutes = new Hono().get('/daily', async (c) => {
  const secret = env().CRON_SECRET;
  const auth = c.req.header('authorization') ?? '';
  if (!secret || !safeEqual(auth, `Bearer ${secret}`)) throw new HttpError(401, 'Não autorizado.');

  const today = todayBR();
  const tomorrow = todayBR(1);
  const report = { synced: 0, notified: 0, errors: 0 };

  // 1) Open Finance
  const integrations = await db().select({ user_id: pluggyIntegrations.user_id }).from(pluggyIntegrations);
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

  // 2) Vencimentos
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
