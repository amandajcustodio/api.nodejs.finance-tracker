import { and, asc, desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { db } from '../db/client.js';
import {
  bankTransactions,
  banks,
  categories,
  creditCards,
  events,
  expenseInstallments,
  expenses,
  incomeInstallments,
  holders,
  incomes,
  investmentGoals,
  investmentMovements,
  investments,
  investmentTargets,
  investmentValuations,
  users,
} from '../db/schema.js';
import { body, type AppEnv } from '../http/types.js';
import { uuid } from '../http/validation.js';
import { badRequest, notFound } from '../lib/errors.js';
import {
  toBank,
  toCard,
  toCategory,
  toEvent,
  toExpense,
  toExpenseInstallment,
  toHolder,
  toIncome,
  toIncomeInstallment,
  toGoal,
  toInvestment,
  toInvestmentMovement,
  toTarget,
  toValuation,
  toTransaction,
  toUser,
} from '../lib/mappers.js';
import { payExpenseInstallment, receiveIncomeInstallment } from '../services/settlement.js';

export const transactionRoutes = new Hono<AppEnv>()
  .get('/', async (c) => {
    const rows = await db()
      .select({ t: bankTransactions })
      .from(bankTransactions)
      .innerJoin(banks, eq(banks.id, bankTransactions.bank_id))
      .where(eq(banks.user_id, c.get('userId')))
      .orderBy(desc(bankTransactions.transaction_date));
    return c.json(rows.map((r) => toTransaction(r.t)));
  })
  /**
   * Vincula uma transação real (ex.: importada do banco) a uma parcela pendente,
   * marcando-a como paga/recebida sem criar outra transação nem mexer no saldo.
   */
  .post('/:id/link', async (c) => {
    const userId = c.get('userId');
    const id = uuid.parse(c.req.param('id'));
    const input = await body(c, z.strictObject({ installment_id: uuid }));
    const changes = await db().transaction(async (tx) => {
      const [row] = await tx
        .select({ t: bankTransactions })
        .from(bankTransactions)
        .innerJoin(banks, eq(banks.id, bankTransactions.bank_id))
        .where(and(eq(bankTransactions.id, id), eq(banks.user_id, userId)))
        .for('update', { of: bankTransactions });
      if (!row) throw notFound('Movimentação');
      const t = row.t;
      if (t.expense_installment_id || t.income_installment_id) throw badRequest('Movimentação já vinculada.');
      const date = t.transaction_date.toISOString().slice(0, 10);
      return t.type === 'expense'
        ? payExpenseInstallment(tx, userId, input.installment_id, date, t.bank_id, t.id)
        : receiveIncomeInstallment(tx, userId, input.installment_id, date, t.bank_id, t.id);
    });
    return c.json(changes);
  });

/** Carrega todos os dados do usuário de uma vez (usado ao abrir o app). */
export const bootstrapRoute = new Hono<AppEnv>().get('/', async (c) => {
  const userId = c.get('userId');
  const d = db();
  const [user, bankRows, categoryRows, cardRows, expenseRows, expenseInst, incomeRows, incomeInst, transactions, investmentRows, movementRows, valuationRows, goalRows, targetRows, holderRows, eventRows] =
    await Promise.all([
      d.select().from(users).where(eq(users.id, userId)),
      d.select().from(banks).where(eq(banks.user_id, userId)).orderBy(asc(banks.name)),
      d.select().from(categories).where(eq(categories.user_id, userId)).orderBy(asc(categories.name)),
      d.select().from(creditCards).where(eq(creditCards.user_id, userId)).orderBy(asc(creditCards.nickname)),
      d.select().from(expenses).where(eq(expenses.user_id, userId)),
      d
        .select({ p: expenseInstallments })
        .from(expenseInstallments)
        .innerJoin(expenses, eq(expenses.id, expenseInstallments.expense_id))
        .where(eq(expenses.user_id, userId)),
      d.select().from(incomes).where(eq(incomes.user_id, userId)),
      d
        .select({ p: incomeInstallments })
        .from(incomeInstallments)
        .innerJoin(incomes, eq(incomes.id, incomeInstallments.income_id))
        .where(eq(incomes.user_id, userId)),
      d
        .select({ t: bankTransactions })
        .from(bankTransactions)
        .innerJoin(banks, eq(banks.id, bankTransactions.bank_id))
        .where(eq(banks.user_id, userId)),
      d.select().from(investments).where(eq(investments.user_id, userId)).orderBy(asc(investments.name)),
      d
        .select({ m: investmentMovements })
        .from(investmentMovements)
        .innerJoin(investments, eq(investments.id, investmentMovements.investment_id))
        .where(eq(investments.user_id, userId)),
      d
        .select({ v: investmentValuations })
        .from(investmentValuations)
        .innerJoin(investments, eq(investments.id, investmentValuations.investment_id))
        .where(eq(investments.user_id, userId))
        .orderBy(asc(investmentValuations.date)),
      d.select().from(investmentGoals).where(eq(investmentGoals.user_id, userId)).orderBy(asc(investmentGoals.name)),
      d.select().from(investmentTargets).where(eq(investmentTargets.user_id, userId)),
      d.select().from(holders).where(eq(holders.user_id, userId)).orderBy(asc(holders.name)),
      d.select().from(events).where(eq(events.user_id, userId)).orderBy(asc(events.date)),
    ]);
  return c.json({
    user: user[0] ? toUser(user[0]) : null,
    banks: bankRows.map(toBank),
    categories: categoryRows.map(toCategory),
    credit_cards: cardRows.map(toCard),
    expenses: expenseRows.map(toExpense),
    expense_installments: expenseInst.map((r) => toExpenseInstallment(r.p)),
    incomes: incomeRows.map(toIncome),
    income_installments: incomeInst.map((r) => toIncomeInstallment(r.p)),
    bank_transactions: transactions.map((r) => toTransaction(r.t)),
    investments: investmentRows.map(toInvestment),
    investment_movements: movementRows.map((r) => toInvestmentMovement(r.m)),
    investment_valuations: valuationRows.map((r) => toValuation(r.v)),
    investment_goals: goalRows.map(toGoal),
    investment_targets: targetRows.map(toTarget),
    holders: holderRows.map(toHolder),
    events: eventRows.map(toEvent),
  });
});
