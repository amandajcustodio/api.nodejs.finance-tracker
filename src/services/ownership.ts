/**
 * Isolamento entre usuários: todo id recebido do cliente é conferido aqui antes
 * de ser usado. Um id de outro usuário se comporta exatamente como inexistente (404).
 */
import { and, eq } from 'drizzle-orm';
import type { DbOrTx } from '../db/client.js';
import {
  banks,
  events,
  holders,
  investmentGoals,
  investmentMovements,
  investments,
  categories,
  creditCards,
  expenseInstallments,
  expenses,
  incomeInstallments,
  incomes,
} from '../db/schema.js';
import { badRequest, notFound } from '../lib/errors.js';

export async function ownedBank(tx: DbOrTx, userId: string, id: string) {
  const [row] = await tx.select().from(banks).where(and(eq(banks.id, id), eq(banks.user_id, userId)));
  if (!row) throw notFound('Banco');
  return row;
}

export async function ownedCard(tx: DbOrTx, userId: string, id: string) {
  const [row] = await tx
    .select()
    .from(creditCards)
    .where(and(eq(creditCards.id, id), eq(creditCards.user_id, userId)));
  if (!row) throw notFound('Cartão');
  return row;
}

export async function ownedCategory(tx: DbOrTx, userId: string, id: string, type: 'income' | 'expense') {
  const [row] = await tx
    .select()
    .from(categories)
    .where(and(eq(categories.id, id), eq(categories.user_id, userId)));
  if (!row) throw notFound('Categoria');
  if (row.type !== type) throw badRequest('A categoria não é do tipo correto.');
  return row;
}

export async function ownedExpense(tx: DbOrTx, userId: string, id: string) {
  const [row] = await tx.select().from(expenses).where(and(eq(expenses.id, id), eq(expenses.user_id, userId)));
  if (!row) throw notFound('Despesa');
  return row;
}

export async function ownedIncome(tx: DbOrTx, userId: string, id: string) {
  const [row] = await tx.select().from(incomes).where(and(eq(incomes.id, id), eq(incomes.user_id, userId)));
  if (!row) throw notFound('Receita');
  return row;
}

export async function ownedExpenseInstallment(tx: DbOrTx, userId: string, id: string, lock = false) {
  const q = tx
    .select({ installment: expenseInstallments, expense: expenses })
    .from(expenseInstallments)
    .innerJoin(expenses, eq(expenses.id, expenseInstallments.expense_id))
    .where(and(eq(expenseInstallments.id, id), eq(expenses.user_id, userId)));
  const [row] = lock ? await q.for('update', { of: expenseInstallments }) : await q;
  if (!row) throw notFound('Parcela');
  return row;
}

export async function ownedIncomeInstallment(tx: DbOrTx, userId: string, id: string, lock = false) {
  const q = tx
    .select({ installment: incomeInstallments, income: incomes })
    .from(incomeInstallments)
    .innerJoin(incomes, eq(incomes.id, incomeInstallments.income_id))
    .where(and(eq(incomeInstallments.id, id), eq(incomes.user_id, userId)));
  const [row] = lock ? await q.for('update', { of: incomeInstallments }) : await q;
  if (!row) throw notFound('Parcela');
  return row;
}

export async function ownedInvestment(tx: DbOrTx, userId: string, id: string) {
  const [row] = await tx
    .select()
    .from(investments)
    .where(and(eq(investments.id, id), eq(investments.user_id, userId)));
  if (!row) throw notFound('Investimento');
  return row;
}

export async function ownedInvestmentMovement(tx: DbOrTx, userId: string, id: string) {
  const [row] = await tx
    .select({ movement: investmentMovements, investment: investments })
    .from(investmentMovements)
    .innerJoin(investments, eq(investments.id, investmentMovements.investment_id))
    .where(and(eq(investmentMovements.id, id), eq(investments.user_id, userId)));
  if (!row) throw notFound('Movimento');
  return row;
}

export async function ownedGoal(tx: DbOrTx, userId: string, id: string) {
  const [row] = await tx
    .select()
    .from(investmentGoals)
    .where(and(eq(investmentGoals.id, id), eq(investmentGoals.user_id, userId)));
  if (!row) throw notFound('Meta');
  return row;
}

export async function ownedHolder(tx: DbOrTx, userId: string, id: string) {
  const [row] = await tx.select().from(holders).where(and(eq(holders.id, id), eq(holders.user_id, userId)));
  if (!row) throw notFound('Pessoa');
  return row;
}

export async function ownedEvent(tx: DbOrTx, userId: string, id: string) {
  const [row] = await tx.select().from(events).where(and(eq(events.id, id), eq(events.user_id, userId)));
  if (!row) throw notFound('Evento');
  return row;
}

/** Confere os ids opcionais de pessoa e evento recebidos num lançamento. */
export async function assertHolderAndEvent(
  tx: DbOrTx,
  userId: string,
  input: { holder_id?: string | null; event_id?: string | null },
) {
  if (input.holder_id) await ownedHolder(tx, userId, input.holder_id);
  if (input.event_id) await ownedEvent(tx, userId, input.event_id);
}
