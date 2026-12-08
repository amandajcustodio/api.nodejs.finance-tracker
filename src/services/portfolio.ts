/**
 * Regras da carteira de investimentos.
 *
 *  - Aporte    → custo (invested_amount) e valor atual sobem pelo valor aportado.
 *  - Resgate   → valor atual cai pelo valor resgatado; o custo cai na MESMA proporção
 *                (resgatar 50% do valor tira 50% do custo), preservando o rendimento do que ficou.
 *  - Provento  → não altera custo nem valor; soma em total_income.
 *
 * O banco é opcional em cada movimento: com banco, gera uma bank_transaction e ajusta o saldo
 * (aporte = saída, resgate/provento = entrada); sem banco (ex.: Bitcoin numa exchange),
 * o movimento só é registrado na carteira.
 *
 * Cada movimento guarda cost_delta/value_delta: excluí-lo desfaz exatamente o que ele fez.
 * Toda mudança de valor grava um ponto do dia em investment_valuations (gráfico de evolução).
 */
import { and, eq, sql } from 'drizzle-orm';
import type { DbOrTx, Tx } from '../db/client.js';
import { bankTransactions, investmentMovements, investments, investmentValuations } from '../db/schema.js';
import { badRequest } from '../lib/errors.js';
import { fromCents, money, todayBR, toCents } from '../lib/finance.js';
import { toBank, toInvestment, toInvestmentMovement, toTransaction, toValuation } from '../lib/mappers.js';
import { ownedBank, ownedInvestment, ownedInvestmentMovement } from './ownership.js';
import { adjustBalance } from './settlement.js';

type InvestmentRow = typeof investments.$inferSelect;
type MovementType = 'contribution' | 'withdrawal' | 'income';

export interface PortfolioChanges {
  investments?: ReturnType<typeof toInvestment>[];
  investment_movements?: ReturnType<typeof toInvestmentMovement>[];
  investment_valuations?: ReturnType<typeof toValuation>[];
  banks?: ReturnType<typeof toBank>[];
  bank_transactions?: ReturnType<typeof toTransaction>[];
  removed_transaction_ids?: string[];
  removed_investment_movement_ids?: string[];
}

export interface MovementInput {
  type: MovementType;
  date: string;
  amount: number;
  quantity?: number | null;
  bank_id?: string | null;
  notes?: string | null;
}

const toTimestamp = (date: string) => new Date(`${date}T12:00:00.000Z`);
const qty = (v: string | null) => (v === null ? 0 : Number(v));
/** Quantidades com até 8 casas, sem erro de ponto flutuante acumulado. */
const fmtQty = (v: number) => (Math.round(v * 1e8) / 1e8).toFixed(8);

const MOVEMENT_LABEL: Record<MovementType, string> = {
  contribution: 'Aporte',
  withdrawal: 'Resgate',
  income: 'Proventos',
};

/** Grava (ou substitui) o ponto do dia no histórico de valor. */
export async function recordValuation(
  tx: DbOrTx,
  inv: InvestmentRow,
  source: 'manual' | 'movement' | 'quote' | 'pluggy',
  date = todayBR(),
) {
  const values = { investment_id: inv.id, date, value: inv.current_value, invested: inv.invested_amount, source };
  const [row] = await tx
    .insert(investmentValuations)
    .values(values)
    .onConflictDoUpdate({
      target: [investmentValuations.investment_id, investmentValuations.date],
      set: { value: values.value, invested: values.invested, source, created_at: new Date() },
    })
    .returning();
  return row;
}

/** Atualiza o valor atual (manual, cotação ou Open Finance) e registra no histórico. */
export async function setCurrentValue(
  tx: DbOrTx,
  inv: InvestmentRow,
  value: number,
  source: 'manual' | 'quote' | 'pluggy',
  extra: Partial<typeof investments.$inferInsert> = {},
): Promise<PortfolioChanges> {
  const [updated] = await tx
    .update(investments)
    .set({ current_value: money(value), updated_at: new Date(), ...extra })
    .where(eq(investments.id, inv.id))
    .returning();
  const valuation = await recordValuation(tx, updated, source);
  return { investments: [toInvestment(updated)], investment_valuations: [toValuation(valuation)] };
}

export async function addMovement(
  tx: Tx,
  userId: string,
  investmentId: string,
  input: MovementInput,
): Promise<PortfolioChanges> {
  const inv = await ownedInvestment(tx, userId, investmentId);
  if (input.bank_id) await ownedBank(tx, userId, input.bank_id);

  const amountC = toCents(input.amount);
  const investedC = toCents(Number(inv.invested_amount));
  const currentC = toCents(Number(inv.current_value));
  const currentQty = qty(inv.quantity);
  let costDeltaC = 0;
  let valueDeltaC = 0;
  let qtyDelta = 0;
  let movementQty = input.quantity ?? null;

  if (input.type === 'contribution') {
    costDeltaC = amountC;
    valueDeltaC = amountC;
    qtyDelta = input.quantity ?? 0;
  } else if (input.type === 'withdrawal') {
    if (amountC > currentC) throw badRequest('O resgate é maior que o valor atual do investimento.');
    valueDeltaC = -amountC;
    costDeltaC = amountC === currentC ? -investedC : -Math.round((investedC * amountC) / currentC);
    if (input.quantity) {
      if (input.quantity > currentQty + 1e-9) throw badRequest('A quantidade resgatada é maior que a quantidade em carteira.');
      qtyDelta = -input.quantity;
    } else if (amountC === currentC && currentQty) {
      qtyDelta = -currentQty; // resgate total zera a posição
      movementQty = currentQty;
    }
  }

  const [movement] = await tx
    .insert(investmentMovements)
    .values({
      investment_id: inv.id,
      bank_id: input.bank_id ?? null,
      type: input.type,
      date: input.date,
      amount: money(input.amount),
      quantity: movementQty ? fmtQty(movementQty) : null,
      cost_delta: fromCents(costDeltaC).toFixed(2),
      value_delta: fromCents(valueDeltaC).toFixed(2),
      notes: input.notes || null,
    })
    .returning();

  const [updated] = await tx
    .update(investments)
    .set({
      invested_amount: fromCents(investedC + costDeltaC).toFixed(2),
      current_value: fromCents(currentC + valueDeltaC).toFixed(2),
      total_income:
        input.type === 'income' ? sql`${investments.total_income} + ${money(input.amount)}::numeric` : undefined,
      quantity: qtyDelta ? fmtQty(Math.max(0, currentQty + qtyDelta)) : undefined,
      updated_at: new Date(),
    })
    .where(eq(investments.id, inv.id))
    .returning();

  const changes: PortfolioChanges = {
    investments: [toInvestment(updated)],
    investment_movements: [toInvestmentMovement(movement)],
  };
  if (input.type !== 'income') {
    changes.investment_valuations = [toValuation(await recordValuation(tx, updated, 'movement'))];
  }

  if (input.bank_id) {
    const isOutflow = input.type === 'contribution';
    const [t] = await tx
      .insert(bankTransactions)
      .values({
        bank_id: input.bank_id,
        investment_movement_id: movement.id,
        type: isOutflow ? 'expense' : 'income',
        amount: money(input.amount),
        transaction_date: toTimestamp(input.date),
        description: `${MOVEMENT_LABEL[input.type]}: ${inv.name}`.slice(0, 300),
      })
      .returning();
    const bank = await adjustBalance(tx, input.bank_id, `${isOutflow ? '-' : ''}${money(input.amount)}`);
    changes.bank_transactions = [toTransaction(t)];
    changes.banks = [toBank(bank)];
  }
  return changes;
}

export async function removeMovement(tx: Tx, userId: string, movementId: string): Promise<PortfolioChanges> {
  const { movement, investment: inv } = await ownedInvestmentMovement(tx, userId, movementId);
  const changes: PortfolioChanges = {
    banks: [],
    removed_transaction_ids: [],
    removed_investment_movement_ids: [movement.id],
  };

  // Desfaz a movimentação bancária criada pelo movimento (e devolve o saldo).
  const linked = await tx
    .select()
    .from(bankTransactions)
    .where(and(eq(bankTransactions.investment_movement_id, movement.id), eq(bankTransactions.source, 'manual')));
  for (const t of linked) {
    await tx.delete(bankTransactions).where(eq(bankTransactions.id, t.id));
    changes.removed_transaction_ids!.push(t.id);
    const delta = t.type === 'expense' ? t.amount : `-${t.amount}`;
    changes.banks!.push(toBank(await adjustBalance(tx, t.bank_id, delta)));
  }

  const qtyDelta = movement.quantity
    ? movement.type === 'contribution'
      ? -Number(movement.quantity)
      : movement.type === 'withdrawal'
        ? Number(movement.quantity)
        : 0
    : 0;
  const clamp = (cents: number) => fromCents(Math.max(0, cents)).toFixed(2);
  await tx.delete(investmentMovements).where(eq(investmentMovements.id, movement.id));
  const [updated] = await tx
    .update(investments)
    .set({
      invested_amount: clamp(toCents(Number(inv.invested_amount)) - toCents(Number(movement.cost_delta))),
      current_value: clamp(toCents(Number(inv.current_value)) - toCents(Number(movement.value_delta))),
      total_income:
        movement.type === 'income'
          ? sql`greatest(${investments.total_income} - ${movement.amount}::numeric, 0)`
          : undefined,
      quantity: qtyDelta ? fmtQty(Math.max(0, qty(inv.quantity) + qtyDelta)) : undefined,
      updated_at: new Date(),
    })
    .where(eq(investments.id, inv.id))
    .returning();
  changes.investments = [toInvestment(updated)];
  if (movement.type !== 'income') {
    changes.investment_valuations = [toValuation(await recordValuation(tx, updated, 'movement'))];
  }
  return changes;
}
