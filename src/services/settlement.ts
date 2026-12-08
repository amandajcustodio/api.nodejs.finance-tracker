/**
 * Liquidação de parcelas: toda entrada/saída real de dinheiro gera uma
 * bank_transaction e ajusta o saldo do banco na MESMA transação.
 *  - Despesa paga     → transação do tipo 'expense'
 *  - Receita recebida → transação do tipo 'income'
 * O saldo é ajustado com "current_balance = current_balance ± amount" (atômico no Postgres).
 */
import { eq, sql } from 'drizzle-orm';
import type { Tx } from '../db/client.js';
import { bankTransactions, banks, expenseInstallments, incomeInstallments } from '../db/schema.js';
import { badRequest } from '../lib/errors.js';
import { toBank, toExpenseInstallment, toIncomeInstallment, toTransaction } from '../lib/mappers.js';
import { ownedBank, ownedExpenseInstallment, ownedIncomeInstallment } from './ownership.js';

/** Conjunto de alterações devolvido ao frontend para ele atualizar o estado local. */
export interface Changes {
  expenses?: unknown[];
  expense_installments?: ReturnType<typeof toExpenseInstallment>[];
  incomes?: unknown[];
  income_installments?: ReturnType<typeof toIncomeInstallment>[];
  banks?: ReturnType<typeof toBank>[];
  bank_transactions?: ReturnType<typeof toTransaction>[];
  removed_transaction_ids?: string[];
}

export async function adjustBalance(tx: Tx, bankId: string, delta: string) {
  const [row] = await tx
    .update(banks)
    .set({ current_balance: sql`${banks.current_balance} + ${delta}::numeric`, updated_at: new Date() })
    .where(eq(banks.id, bankId))
    .returning();
  return row;
}

const toTimestamp = (date: string) => new Date(`${date}T12:00:00.000Z`);

// ─── Expenses ───────────────────────────────────────────────────────────────
export async function payExpenseInstallment(
  tx: Tx,
  userId: string,
  installmentId: string,
  paymentDate: string,
  bankId: string,
  /** Transação já existente (ex.: importada do banco) a ser vinculada em vez de criar outra. */
  existingTransactionId?: string,
): Promise<Changes> {
  const { installment, expense } = await ownedExpenseInstallment(tx, userId, installmentId, true);
  if (installment.status !== 'pending') throw badRequest('Somente parcelas pendentes podem ser pagas.');
  await ownedBank(tx, userId, bankId);

  const [updated] = await tx
    .update(expenseInstallments)
    .set({ status: 'paid', payment_date: paymentDate, bank_id: bankId, updated_at: new Date() })
    .where(eq(expenseInstallments.id, installment.id))
    .returning();

  if (existingTransactionId) {
    const [t] = await tx
      .update(bankTransactions)
      .set({ expense_installment_id: installment.id, updated_at: new Date() })
      .where(eq(bankTransactions.id, existingTransactionId))
      .returning();
    return { expense_installments: [toExpenseInstallment(updated)], bank_transactions: [toTransaction(t)] };
  }

  const [t] = await tx
    .insert(bankTransactions)
    .values({
      bank_id: bankId,
      expense_installment_id: installment.id,
      type: 'expense',
      amount: installment.amount,
      transaction_date: toTimestamp(paymentDate),
      description: `${expense.name} ${installment.installment_number}/${expense.installment_count}`.slice(0, 300),
    })
    .returning();
  const bank = await adjustBalance(tx, bankId, `-${installment.amount}`);
  return {
    expense_installments: [toExpenseInstallment(updated)],
    bank_transactions: [toTransaction(t)],
    banks: [toBank(bank)],
  };
}

export async function reverseExpenseInstallment(tx: Tx, userId: string, installmentId: string): Promise<Changes> {
  const { installment } = await ownedExpenseInstallment(tx, userId, installmentId, true);
  if (installment.status !== 'paid') throw badRequest('Somente parcelas pagas podem ser estornadas.');
  const changes: Changes = { banks: [], bank_transactions: [], removed_transaction_ids: [] };

  const linked = await tx
    .select()
    .from(bankTransactions)
    .where(eq(bankTransactions.expense_installment_id, installment.id));
  for (const t of linked) {
    if (t.source === 'manual') {
      await tx.delete(bankTransactions).where(eq(bankTransactions.id, t.id));
      changes.removed_transaction_ids!.push(t.id);
      changes.banks!.push(toBank(await adjustBalance(tx, t.bank_id, t.amount)));
    } else {
      // Transação real do banco (Open Finance): só desvincula, o dinheiro de fato saiu.
      const [u] = await tx
        .update(bankTransactions)
        .set({ expense_installment_id: null, updated_at: new Date() })
        .where(eq(bankTransactions.id, t.id))
        .returning();
      changes.bank_transactions!.push(toTransaction(u));
    }
  }
  const [updated] = await tx
    .update(expenseInstallments)
    .set({ status: 'pending', payment_date: null, updated_at: new Date() })
    .where(eq(expenseInstallments.id, installment.id))
    .returning();
  changes.expense_installments = [toExpenseInstallment(updated)];
  return changes;
}

export async function cancelExpenseInstallment(tx: Tx, userId: string, installmentId: string): Promise<Changes> {
  const { installment } = await ownedExpenseInstallment(tx, userId, installmentId, true);
  if (installment.status !== 'pending') throw badRequest('Somente parcelas pendentes podem ser canceladas.');
  const [updated] = await tx
    .update(expenseInstallments)
    .set({ status: 'canceled', updated_at: new Date() })
    .where(eq(expenseInstallments.id, installment.id))
    .returning();
  return { expense_installments: [toExpenseInstallment(updated)] };
}

// ─── Incomes ────────────────────────────────────────────────────────────────
export async function receiveIncomeInstallment(
  tx: Tx,
  userId: string,
  installmentId: string,
  receivedDate: string,
  bankId: string,
  existingTransactionId?: string,
): Promise<Changes> {
  const { installment, income } = await ownedIncomeInstallment(tx, userId, installmentId, true);
  if (installment.status !== 'pending') throw badRequest('Somente parcelas pendentes podem ser recebidas.');
  await ownedBank(tx, userId, bankId);

  const [updated] = await tx
    .update(incomeInstallments)
    .set({ status: 'received', payment_date: receivedDate, bank_id: bankId, updated_at: new Date() })
    .where(eq(incomeInstallments.id, installment.id))
    .returning();

  if (existingTransactionId) {
    const [t] = await tx
      .update(bankTransactions)
      .set({ income_installment_id: installment.id, updated_at: new Date() })
      .where(eq(bankTransactions.id, existingTransactionId))
      .returning();
    return { income_installments: [toIncomeInstallment(updated)], bank_transactions: [toTransaction(t)] };
  }

  const [t] = await tx
    .insert(bankTransactions)
    .values({
      bank_id: bankId,
      income_installment_id: installment.id,
      type: 'income',
      amount: installment.amount,
      transaction_date: toTimestamp(receivedDate),
      description: `${income.name} ${installment.installment_number}/${income.installment_count}`.slice(0, 300),
    })
    .returning();
  const bank = await adjustBalance(tx, bankId, installment.amount);
  return {
    income_installments: [toIncomeInstallment(updated)],
    bank_transactions: [toTransaction(t)],
    banks: [toBank(bank)],
  };
}

export async function reverseIncomeInstallment(tx: Tx, userId: string, installmentId: string): Promise<Changes> {
  const { installment } = await ownedIncomeInstallment(tx, userId, installmentId, true);
  if (installment.status !== 'received') throw badRequest('Somente parcelas recebidas podem ser estornadas.');
  const changes: Changes = { banks: [], bank_transactions: [], removed_transaction_ids: [] };

  const linked = await tx
    .select()
    .from(bankTransactions)
    .where(eq(bankTransactions.income_installment_id, installment.id));
  for (const t of linked) {
    if (t.source === 'manual') {
      await tx.delete(bankTransactions).where(eq(bankTransactions.id, t.id));
      changes.removed_transaction_ids!.push(t.id);
      changes.banks!.push(toBank(await adjustBalance(tx, t.bank_id, `-${t.amount}`)));
    } else {
      const [u] = await tx
        .update(bankTransactions)
        .set({ income_installment_id: null, updated_at: new Date() })
        .where(eq(bankTransactions.id, t.id))
        .returning();
      changes.bank_transactions!.push(toTransaction(u));
    }
  }
  const [updated] = await tx
    .update(incomeInstallments)
    .set({ status: 'pending', payment_date: null, updated_at: new Date() })
    .where(eq(incomeInstallments.id, installment.id))
    .returning();
  changes.income_installments = [toIncomeInstallment(updated)];
  return changes;
}

export async function cancelIncomeInstallment(tx: Tx, userId: string, installmentId: string): Promise<Changes> {
  const { installment } = await ownedIncomeInstallment(tx, userId, installmentId, true);
  if (installment.status !== 'pending') throw badRequest('Somente parcelas pendentes podem ser canceladas.');
  const [updated] = await tx
    .update(incomeInstallments)
    .set({ status: 'canceled', updated_at: new Date() })
    .where(eq(incomeInstallments.id, installment.id))
    .returning();
  return { income_installments: [toIncomeInstallment(updated)] };
}

/** Junta vários Changes (ex.: edição em lote + mudança de status). */
export function mergeChanges(...all: Changes[]): Changes {
  const out: Record<string, unknown[]> = {};
  for (const ch of all) {
    for (const [k, v] of Object.entries(ch)) {
      if (Array.isArray(v)) out[k] = [...(out[k] ?? []), ...v];
    }
  }
  return out as Changes;
}
