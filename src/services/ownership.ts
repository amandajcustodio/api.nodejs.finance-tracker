/**
 * Isolamento entre usuários: todo id recebido do cliente é conferido aqui antes
 * de ser usado. Um id de outro usuário se comporta exatamente como inexistente (404).
 */
import { and, eq } from 'drizzle-orm';
import type { DbOrTx } from '../db/client.js';
import { banco, cartao, categoria, despesa, despesaParcela, receita, receitaParcela } from '../db/schema.js';
import { badRequest, notFound } from '../lib/errors.js';

export async function ownedBank(tx: DbOrTx, userId: string, id: string) {
  const [row] = await tx.select().from(banco).where(and(eq(banco.id, id), eq(banco.usuario_id, userId)));
  if (!row) throw notFound('Banco');
  return row;
}

export async function ownedCard(tx: DbOrTx, userId: string, id: string) {
  const [row] = await tx.select().from(cartao).where(and(eq(cartao.id, id), eq(cartao.usuario_id, userId)));
  if (!row) throw notFound('Cartão');
  return row;
}

export async function ownedCategory(tx: DbOrTx, userId: string, id: string, tipo: 'RECEITA' | 'DESPESA') {
  const [row] = await tx
    .select()
    .from(categoria)
    .where(and(eq(categoria.id, id), eq(categoria.usuario_id, userId)));
  if (!row) throw notFound('Categoria');
  if (row.tipo !== tipo) throw badRequest('A categoria não é do tipo correto.');
  return row;
}

export async function ownedExpense(tx: DbOrTx, userId: string, id: string) {
  const [row] = await tx.select().from(despesa).where(and(eq(despesa.id, id), eq(despesa.usuario_id, userId)));
  if (!row) throw notFound('Despesa');
  return row;
}

export async function ownedIncome(tx: DbOrTx, userId: string, id: string) {
  const [row] = await tx.select().from(receita).where(and(eq(receita.id, id), eq(receita.usuario_id, userId)));
  if (!row) throw notFound('Receita');
  return row;
}

export async function ownedExpenseInstallment(tx: DbOrTx, userId: string, id: string, lock = false) {
  const q = tx
    .select({ parcela: despesaParcela, despesa })
    .from(despesaParcela)
    .innerJoin(despesa, eq(despesa.id, despesaParcela.despesa_id))
    .where(and(eq(despesaParcela.id, id), eq(despesa.usuario_id, userId)));
  const [row] = lock ? await q.for('update', { of: despesaParcela }) : await q;
  if (!row) throw notFound('Parcela');
  return row;
}

export async function ownedIncomeInstallment(tx: DbOrTx, userId: string, id: string, lock = false) {
  const q = tx
    .select({ parcela: receitaParcela, receita })
    .from(receitaParcela)
    .innerJoin(receita, eq(receita.id, receitaParcela.receita_id))
    .where(and(eq(receitaParcela.id, id), eq(receita.usuario_id, userId)));
  const [row] = lock ? await q.for('update', { of: receitaParcela }) : await q;
  if (!row) throw notFound('Parcela');
  return row;
}
