/**
 * Liquidação de parcelas: toda entrada/saída real de dinheiro gera uma
 * Movimentacao_Bancaria e ajusta o saldo do banco na MESMA transação.
 *  - Despesa paga    → SAIDA
 *  - Receita recebida → ENTRADA
 * O saldo é ajustado com "saldo_atual = saldo_atual ± valor" (atômico no Postgres).
 */
import { and, eq, sql } from 'drizzle-orm';
import type { Tx } from '../db/client.js';
import { banco, despesaParcela, movimentacaoBancaria, receitaParcela } from '../db/schema.js';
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

export async function ajustarSaldo(tx: Tx, bancoId: string, delta: string) {
  const [row] = await tx
    .update(banco)
    .set({ saldo_atual: sql`${banco.saldo_atual} + ${delta}::numeric`, updated_at: new Date() })
    .where(eq(banco.id, bancoId))
    .returning();
  return row;
}

const toTimestamp = (data: string) => new Date(`${data}T12:00:00.000Z`);

// ─── Despesas ───────────────────────────────────────────────────────────────
export async function pagarDespesaParcela(
  tx: Tx,
  userId: string,
  parcelaId: string,
  dataPagamento: string,
  bancoId: string,
  /** Movimentação já existente (ex.: importada do banco) a ser vinculada em vez de criar outra. */
  movimentacaoExistenteId?: string,
): Promise<Changes> {
  const { parcela, despesa } = await ownedExpenseInstallment(tx, userId, parcelaId, true);
  if (parcela.status !== 'PENDENTE') throw badRequest('Somente parcelas pendentes podem ser pagas.');
  await ownedBank(tx, userId, bancoId);

  const [atualizada] = await tx
    .update(despesaParcela)
    .set({ status: 'PAGA', data_pagamento: dataPagamento, banco_id: bancoId, updated_at: new Date() })
    .where(eq(despesaParcela.id, parcela.id))
    .returning();

  if (movimentacaoExistenteId) {
    const [mov] = await tx
      .update(movimentacaoBancaria)
      .set({ despesa_parcela_id: parcela.id, updated_at: new Date() })
      .where(eq(movimentacaoBancaria.id, movimentacaoExistenteId))
      .returning();
    return { expense_installments: [toExpenseInstallment(atualizada)], bank_transactions: [toTransaction(mov)] };
  }

  const [mov] = await tx
    .insert(movimentacaoBancaria)
    .values({
      banco_id: bancoId,
      despesa_parcela_id: parcela.id,
      tipo: 'SAIDA',
      valor: parcela.valor,
      data_movimentacao: toTimestamp(dataPagamento),
      descricao: `${despesa.nome} ${parcela.numero_parcela}/${despesa.qtd_parcelas}`.slice(0, 300),
    })
    .returning();
  const bancoAtualizado = await ajustarSaldo(tx, bancoId, `-${parcela.valor}`);
  return {
    expense_installments: [toExpenseInstallment(atualizada)],
    bank_transactions: [toTransaction(mov)],
    banks: [toBank(bancoAtualizado)],
  };
}

export async function estornarDespesaParcela(tx: Tx, userId: string, parcelaId: string): Promise<Changes> {
  const { parcela } = await ownedExpenseInstallment(tx, userId, parcelaId, true);
  if (parcela.status !== 'PAGA') throw badRequest('Somente parcelas pagas podem ser estornadas.');
  const changes: Changes = { banks: [], bank_transactions: [], removed_transaction_ids: [] };

  const movs = await tx
    .select()
    .from(movimentacaoBancaria)
    .where(eq(movimentacaoBancaria.despesa_parcela_id, parcela.id));
  for (const mov of movs) {
    if (mov.origem === 'MANUAL') {
      await tx.delete(movimentacaoBancaria).where(eq(movimentacaoBancaria.id, mov.id));
      changes.removed_transaction_ids!.push(mov.id);
      changes.banks!.push(toBank(await ajustarSaldo(tx, mov.banco_id, mov.valor)));
    } else {
      // Movimentação real do banco (Open Finance): só desvincula, o dinheiro de fato saiu.
      const [m] = await tx
        .update(movimentacaoBancaria)
        .set({ despesa_parcela_id: null, updated_at: new Date() })
        .where(eq(movimentacaoBancaria.id, mov.id))
        .returning();
      changes.bank_transactions!.push(toTransaction(m));
    }
  }
  const [atualizada] = await tx
    .update(despesaParcela)
    .set({ status: 'PENDENTE', data_pagamento: null, updated_at: new Date() })
    .where(eq(despesaParcela.id, parcela.id))
    .returning();
  changes.expense_installments = [toExpenseInstallment(atualizada)];
  return changes;
}

export async function cancelarDespesaParcela(tx: Tx, userId: string, parcelaId: string): Promise<Changes> {
  const { parcela } = await ownedExpenseInstallment(tx, userId, parcelaId, true);
  if (parcela.status !== 'PENDENTE') throw badRequest('Somente parcelas pendentes podem ser canceladas.');
  const [atualizada] = await tx
    .update(despesaParcela)
    .set({ status: 'CANCELADA', updated_at: new Date() })
    .where(and(eq(despesaParcela.id, parcela.id)))
    .returning();
  return { expense_installments: [toExpenseInstallment(atualizada)] };
}

// ─── Receitas ───────────────────────────────────────────────────────────────
export async function receberReceitaParcela(
  tx: Tx,
  userId: string,
  parcelaId: string,
  dataRecebimento: string,
  bancoId: string,
  movimentacaoExistenteId?: string,
): Promise<Changes> {
  const { parcela, receita } = await ownedIncomeInstallment(tx, userId, parcelaId, true);
  if (parcela.status !== 'PENDENTE') throw badRequest('Somente parcelas pendentes podem ser recebidas.');
  await ownedBank(tx, userId, bancoId);

  const [atualizada] = await tx
    .update(receitaParcela)
    .set({ status: 'RECEBIDA', data_pagamento: dataRecebimento, banco_id: bancoId, updated_at: new Date() })
    .where(eq(receitaParcela.id, parcela.id))
    .returning();

  if (movimentacaoExistenteId) {
    const [mov] = await tx
      .update(movimentacaoBancaria)
      .set({ receita_parcela_id: parcela.id, updated_at: new Date() })
      .where(eq(movimentacaoBancaria.id, movimentacaoExistenteId))
      .returning();
    return { income_installments: [toIncomeInstallment(atualizada)], bank_transactions: [toTransaction(mov)] };
  }

  const [mov] = await tx
    .insert(movimentacaoBancaria)
    .values({
      banco_id: bancoId,
      receita_parcela_id: parcela.id,
      tipo: 'ENTRADA',
      valor: parcela.valor,
      data_movimentacao: toTimestamp(dataRecebimento),
      descricao: `${receita.nome} ${parcela.numero_parcela}/${receita.qtd_parcelas}`.slice(0, 300),
    })
    .returning();
  const bancoAtualizado = await ajustarSaldo(tx, bancoId, parcela.valor);
  return {
    income_installments: [toIncomeInstallment(atualizada)],
    bank_transactions: [toTransaction(mov)],
    banks: [toBank(bancoAtualizado)],
  };
}

export async function estornarReceitaParcela(tx: Tx, userId: string, parcelaId: string): Promise<Changes> {
  const { parcela } = await ownedIncomeInstallment(tx, userId, parcelaId, true);
  if (parcela.status !== 'RECEBIDA') throw badRequest('Somente parcelas recebidas podem ser estornadas.');
  const changes: Changes = { banks: [], bank_transactions: [], removed_transaction_ids: [] };

  const movs = await tx
    .select()
    .from(movimentacaoBancaria)
    .where(eq(movimentacaoBancaria.receita_parcela_id, parcela.id));
  for (const mov of movs) {
    if (mov.origem === 'MANUAL') {
      await tx.delete(movimentacaoBancaria).where(eq(movimentacaoBancaria.id, mov.id));
      changes.removed_transaction_ids!.push(mov.id);
      changes.banks!.push(toBank(await ajustarSaldo(tx, mov.banco_id, `-${mov.valor}`)));
    } else {
      const [m] = await tx
        .update(movimentacaoBancaria)
        .set({ receita_parcela_id: null, updated_at: new Date() })
        .where(eq(movimentacaoBancaria.id, mov.id))
        .returning();
      changes.bank_transactions!.push(toTransaction(m));
    }
  }
  const [atualizada] = await tx
    .update(receitaParcela)
    .set({ status: 'PENDENTE', data_pagamento: null, updated_at: new Date() })
    .where(eq(receitaParcela.id, parcela.id))
    .returning();
  changes.income_installments = [toIncomeInstallment(atualizada)];
  return changes;
}

export async function cancelarReceitaParcela(tx: Tx, userId: string, parcelaId: string): Promise<Changes> {
  const { parcela } = await ownedIncomeInstallment(tx, userId, parcelaId, true);
  if (parcela.status !== 'PENDENTE') throw badRequest('Somente parcelas pendentes podem ser canceladas.');
  const [atualizada] = await tx
    .update(receitaParcela)
    .set({ status: 'CANCELADA', updated_at: new Date() })
    .where(eq(receitaParcela.id, parcela.id))
    .returning();
  return { income_installments: [toIncomeInstallment(atualizada)] };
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
