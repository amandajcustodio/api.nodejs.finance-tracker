import { and, asc, desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { db } from '../db/client.js';
import {
  banco,
  cartao,
  categoria,
  despesa,
  despesaParcela,
  movimentacaoBancaria,
  receita,
  receitaParcela,
  usuario,
} from '../db/schema.js';
import { body, type AppEnv } from '../http/types.js';
import { uuid } from '../http/validation.js';
import { badRequest, notFound } from '../lib/errors.js';
import {
  toBank,
  toCard,
  toCategory,
  toExpense,
  toExpenseInstallment,
  toIncome,
  toIncomeInstallment,
  toTransaction,
  toUser,
} from '../lib/mappers.js';
import { pagarDespesaParcela, receberReceitaParcela } from '../services/liquidacao.js';

export const movimentacaoRoutes = new Hono<AppEnv>()
  .get('/', async (c) => {
    const rows = await db()
      .select({ m: movimentacaoBancaria })
      .from(movimentacaoBancaria)
      .innerJoin(banco, eq(banco.id, movimentacaoBancaria.banco_id))
      .where(eq(banco.usuario_id, c.get('userId')))
      .orderBy(desc(movimentacaoBancaria.data_movimentacao));
    return c.json(rows.map((r) => toTransaction(r.m)));
  })
  /**
   * Vincula uma movimentação real (ex.: importada do banco) a uma parcela pendente,
   * marcando-a como paga/recebida sem criar outra movimentação nem mexer no saldo.
   */
  .post('/:id/vincular', async (c) => {
    const userId = c.get('userId');
    const id = uuid.parse(c.req.param('id'));
    const input = await body(c, z.strictObject({ installment_id: uuid }));
    const changes = await db().transaction(async (tx) => {
      const [row] = await tx
        .select({ m: movimentacaoBancaria })
        .from(movimentacaoBancaria)
        .innerJoin(banco, eq(banco.id, movimentacaoBancaria.banco_id))
        .where(and(eq(movimentacaoBancaria.id, id), eq(banco.usuario_id, userId)))
        .for('update', { of: movimentacaoBancaria });
      if (!row) throw notFound('Movimentação');
      const mov = row.m;
      if (mov.despesa_parcela_id || mov.receita_parcela_id) throw badRequest('Movimentação já vinculada.');
      const data = mov.data_movimentacao.toISOString().slice(0, 10);
      return mov.tipo === 'SAIDA'
        ? pagarDespesaParcela(tx, userId, input.installment_id, data, mov.banco_id, mov.id)
        : receberReceitaParcela(tx, userId, input.installment_id, data, mov.banco_id, mov.id);
    });
    return c.json(changes);
  });

/** Carrega todos os dados do usuário de uma vez (usado ao abrir o app). */
export const bootstrapRoute = new Hono<AppEnv>().get('/', async (c) => {
  const userId = c.get('userId');
  const d = db();
  const [user, banks, categories, cards, expenses, expenseInst, incomes, incomeInst, transactions] =
    await Promise.all([
      d.select().from(usuario).where(eq(usuario.id, userId)),
      d.select().from(banco).where(eq(banco.usuario_id, userId)).orderBy(asc(banco.nome)),
      d.select().from(categoria).where(eq(categoria.usuario_id, userId)).orderBy(asc(categoria.nome)),
      d.select().from(cartao).where(eq(cartao.usuario_id, userId)).orderBy(asc(cartao.nome)),
      d.select().from(despesa).where(eq(despesa.usuario_id, userId)),
      d
        .select({ p: despesaParcela })
        .from(despesaParcela)
        .innerJoin(despesa, eq(despesa.id, despesaParcela.despesa_id))
        .where(eq(despesa.usuario_id, userId)),
      d.select().from(receita).where(eq(receita.usuario_id, userId)),
      d
        .select({ p: receitaParcela })
        .from(receitaParcela)
        .innerJoin(receita, eq(receita.id, receitaParcela.receita_id))
        .where(eq(receita.usuario_id, userId)),
      d
        .select({ m: movimentacaoBancaria })
        .from(movimentacaoBancaria)
        .innerJoin(banco, eq(banco.id, movimentacaoBancaria.banco_id))
        .where(eq(banco.usuario_id, userId)),
    ]);
  return c.json({
    user: user[0] ? toUser(user[0]) : null,
    banks: banks.map(toBank),
    categories: categories.map(toCategory),
    credit_cards: cards.map(toCard),
    expenses: expenses.map(toExpense),
    expense_installments: expenseInst.map((r) => toExpenseInstallment(r.p)),
    incomes: incomes.map(toIncome),
    income_installments: incomeInst.map((r) => toIncomeInstallment(r.p)),
    bank_transactions: transactions.map((r) => toTransaction(r.m)),
  });
});
