import { and, asc, eq, gte, lte } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { db, type Tx } from '../db/client.js';
import { despesa, despesaParcela, receita, receitaParcela } from '../db/schema.js';
import { body, type AppEnv } from '../http/types.js';
import { amount, entryType, frequency, isoDate, name, notes, scope, uuid } from '../http/validation.js';
import { badRequest } from '../lib/errors.js';
import { gerarParcelas, hojeBR, money, resolverQtdParcelas, somarMeses } from '../lib/finance.js';
import {
  PERIOD,
  TIPO_LANC,
  toExpense,
  toExpenseInstallment,
  toIncome,
  toIncomeInstallment,
} from '../lib/mappers.js';
import {
  cancelarDespesaParcela,
  cancelarReceitaParcela,
  estornarDespesaParcela,
  estornarReceitaParcela,
  mergeChanges,
  pagarDespesaParcela,
  receberReceitaParcela,
  type Changes,
} from '../services/liquidacao.js';
import {
  ownedBank,
  ownedCard,
  ownedCategory,
  ownedExpense,
  ownedExpenseInstallment,
  ownedIncome,
  ownedIncomeInstallment,
} from '../services/ownership.js';

type Scope = z.infer<typeof scope>;

function scopeRange(scopeValue: Scope, current: number) {
  return {
    min: scopeValue === 'current' || scopeValue === 'current_and_next' ? current : 1,
    max: scopeValue === 'current' || scopeValue === 'current_and_previous' ? current : 2_147_483_647, // int4
  };
}

/** Novo vencimento para parcelas "irmãs": mantém o mês de cada uma e aplica o novo dia. */
const mesmoMesNovoDia = (original: string, novaData: string) =>
  somarMeses(original.slice(0, 8) + '01', 0, Number(novaData.slice(8, 10)));

const createSchema = z.strictObject({
  name: name(140),
  category_id: uuid,
  type: entryType,
  total_amount: amount,
  first_due_date: isoDate,
  installment_count: z.number().int().min(1).max(480),
  frequency: frequency.nullable(),
  notes,
});

const updateSchema = z.strictObject({
  name: name(140).optional(),
  category_id: uuid.optional(),
  type: entryType.optional(),
  frequency: frequency.nullable().optional(),
  notes: notes.optional(),
});

const settleSchema = z.strictObject({ payment_date: isoDate, bank_id: uuid });

// ═══ DESPESAS ═══════════════════════════════════════════════════════════════
export const despesaRoutes = new Hono<AppEnv>()
  .get('/', async (c) => {
    const rows = await db()
      .select()
      .from(despesa)
      .where(eq(despesa.usuario_id, c.get('userId')))
      .orderBy(asc(despesa.created_at));
    return c.json(rows.map(toExpense));
  })
  /** Exclusão lógica: a despesa fica inativa e as parcelas pendentes são canceladas. */
  .delete('/:id', async (c) => {
    const userId = c.get('userId');
    const id = uuid.parse(c.req.param('id'));
    const result = await db().transaction(async (tx) => {
      await ownedExpense(tx, userId, id);
      const [d] = await tx
        .update(despesa)
        .set({ ativa: false, updated_at: new Date() })
        .where(eq(despesa.id, id))
        .returning();
      const parcelas = await tx
        .update(despesaParcela)
        .set({ status: 'CANCELADA', updated_at: new Date() })
        .where(and(eq(despesaParcela.despesa_id, id), eq(despesaParcela.status, 'PENDENTE')))
        .returning();
      return { expenses: [toExpense(d)], expense_installments: parcelas.map(toExpenseInstallment) };
    });
    return c.json(result);
  })
  .get('/parcelas', async (c) => {
    const rows = await db()
      .select({ p: despesaParcela })
      .from(despesaParcela)
      .innerJoin(despesa, eq(despesa.id, despesaParcela.despesa_id))
      .where(eq(despesa.usuario_id, c.get('userId')))
      .orderBy(asc(despesaParcela.data_vencimento));
    return c.json(rows.map((r) => toExpenseInstallment(r.p)));
  })
  .post('/', async (c) => {
    const userId = c.get('userId');
    const input = await body(
      c,
      createSchema.extend({ credit_card_id: uuid.nullable() }),
    );
    const result = await db().transaction(async (tx) => {
      await ownedCategory(tx, userId, input.category_id, 'DESPESA');
      if (input.credit_card_id) await ownedCard(tx, userId, input.credit_card_id);
      const tipo = TIPO_LANC[input.type];
      const per = input.frequency ? PERIOD[input.frequency] : tipo === 'FIXA' ? 'MENSAL' : null;
      const [d] = await tx
        .insert(despesa)
        .values({
          usuario_id: userId,
          categoria_id: input.category_id,
          cartao_id: input.credit_card_id,
          nome: input.name,
          tipo,
          valor_total: money(input.total_amount),
          qtd_parcelas: resolverQtdParcelas(tipo, input.installment_count),
          periodicidade: per,
          observacoes: input.notes,
        })
        .returning();
      const parcelas = await tx
        .insert(despesaParcela)
        .values(
          gerarParcelas({
            tipo,
            valorTotal: input.total_amount,
            qtdParcelas: input.installment_count,
            primeiroVencimento: input.first_due_date,
            periodicidade: per,
          }).map((p) => ({ ...p, despesa_id: d.id })),
        )
        .returning();
      return { expense: toExpense(d), installments: parcelas.map(toExpenseInstallment) };
    });
    return c.json(result, 201);
  })
  .patch('/:id', async (c) => {
    const userId = c.get('userId');
    const id = uuid.parse(c.req.param('id'));
    const input = await body(c, updateSchema.extend({ credit_card_id: uuid.nullable().optional() }));
    await ownedExpense(db(), userId, id);
    if (input.category_id) await ownedCategory(db(), userId, input.category_id, 'DESPESA');
    if (input.credit_card_id) await ownedCard(db(), userId, input.credit_card_id);
    const [row] = await db()
      .update(despesa)
      .set({
        nome: input.name,
        categoria_id: input.category_id,
        cartao_id: input.credit_card_id,
        tipo: input.type ? TIPO_LANC[input.type] : undefined,
        periodicidade: input.frequency === undefined ? undefined : input.frequency && PERIOD[input.frequency],
        observacoes: input.notes,
        updated_at: new Date(),
      })
      .where(and(eq(despesa.id, id), eq(despesa.usuario_id, userId)))
      .returning();
    return c.json(toExpense(row));
  })
  .patch('/parcelas/:id', async (c) => {
    const userId = c.get('userId');
    const id = uuid.parse(c.req.param('id'));
    const input = await body(
      c,
      z.strictObject({
        amount: amount.optional(),
        due_date: isoDate.optional(),
        bank_id: uuid.nullable().optional(),
        status: z.enum(['pending', 'paid', 'canceled']).optional(),
        scope: scope.default('current'),
      }),
    );
    const changes = await db().transaction((tx) => editarParcelaDespesa(tx, userId, id, input));
    return c.json(changes);
  })
  .post('/parcelas/:id/pagar', async (c) => {
    const userId = c.get('userId');
    const id = uuid.parse(c.req.param('id'));
    const input = await body(c, settleSchema);
    const changes = await db().transaction((tx) =>
      pagarDespesaParcela(tx, userId, id, input.payment_date, input.bank_id),
    );
    return c.json(changes);
  })
  .post('/parcelas/:id/cancelar', async (c) => {
    const id = uuid.parse(c.req.param('id'));
    return c.json(await db().transaction((tx) => cancelarDespesaParcela(tx, c.get('userId'), id)));
  })
  .post('/parcelas/:id/estornar', async (c) => {
    const id = uuid.parse(c.req.param('id'));
    return c.json(await db().transaction((tx) => estornarDespesaParcela(tx, c.get('userId'), id)));
  });

async function editarParcelaDespesa(
  tx: Tx,
  userId: string,
  id: string,
  input: { amount?: number; due_date?: string; bank_id?: string | null; status?: string; scope: Scope },
): Promise<Changes> {
  const { parcela } = await ownedExpenseInstallment(tx, userId, id, true);
  if (input.bank_id) await ownedBank(tx, userId, input.bank_id);
  const parts: Changes[] = [];
  const target = input.status ? ({ pending: 'PENDENTE', paid: 'PAGA', canceled: 'CANCELADA' } as const)[input.status] : parcela.status;

  // 1) Sai do estado "paga" primeiro (desfaz movimentação e saldo).
  if (parcela.status === 'PAGA' && target !== 'PAGA') parts.push(await estornarDespesaParcela(tx, userId, id));
  if (parcela.status === 'CANCELADA' && target !== 'CANCELADA') {
    await tx.update(despesaParcela).set({ status: 'PENDENTE' }).where(eq(despesaParcela.id, id));
  }

  // 2) Campos editáveis — só em parcelas pendentes dentro do escopo.
  const { min, max } = scopeRange(input.scope, parcela.numero_parcela);
  const irmas = await tx
    .select()
    .from(despesaParcela)
    .where(
      and(
        eq(despesaParcela.despesa_id, parcela.despesa_id),
        eq(despesaParcela.status, 'PENDENTE'),
        gte(despesaParcela.numero_parcela, min),
        lte(despesaParcela.numero_parcela, max),
      ),
    );
  const atualizadas = [];
  for (const p of irmas) {
    const [u] = await tx
      .update(despesaParcela)
      .set({
        valor: input.amount === undefined ? undefined : money(input.amount),
        banco_id: input.bank_id,
        data_vencimento:
          input.due_date === undefined ? undefined : p.id === id ? input.due_date : mesmoMesNovoDia(p.data_vencimento, input.due_date),
        updated_at: new Date(),
      })
      .where(eq(despesaParcela.id, p.id))
      .returning();
    atualizadas.push(toExpenseInstallment(u));
  }
  parts.push({ expense_installments: atualizadas });

  // 3) Entra no novo estado.
  if (target === 'PAGA' && parcela.status !== 'PAGA') {
    const bancoId = input.bank_id ?? parcela.banco_id;
    if (!bancoId) throw badRequest('Informe o banco para marcar a parcela como paga.');
    parts.push(await pagarDespesaParcela(tx, userId, id, hojeBR(), bancoId));
  } else if (target === 'CANCELADA' && parcela.status !== 'CANCELADA') {
    parts.push(await cancelarDespesaParcela(tx, userId, id));
  } else if (parcela.status === 'CANCELADA' && target === 'PENDENTE') {
    const [p] = await tx.select().from(despesaParcela).where(eq(despesaParcela.id, id));
    parts.push({ expense_installments: [toExpenseInstallment(p)] });
  }
  return mergeChanges(...parts);
}

// ═══ RECEITAS ═══════════════════════════════════════════════════════════════
export const receitaRoutes = new Hono<AppEnv>()
  .get('/', async (c) => {
    const rows = await db()
      .select()
      .from(receita)
      .where(eq(receita.usuario_id, c.get('userId')))
      .orderBy(asc(receita.created_at));
    return c.json(rows.map(toIncome));
  })
  .delete('/:id', async (c) => {
    const userId = c.get('userId');
    const id = uuid.parse(c.req.param('id'));
    const result = await db().transaction(async (tx) => {
      await ownedIncome(tx, userId, id);
      const [r] = await tx
        .update(receita)
        .set({ ativa: false, updated_at: new Date() })
        .where(eq(receita.id, id))
        .returning();
      const parcelas = await tx
        .update(receitaParcela)
        .set({ status: 'CANCELADA', updated_at: new Date() })
        .where(and(eq(receitaParcela.receita_id, id), eq(receitaParcela.status, 'PENDENTE')))
        .returning();
      return { incomes: [toIncome(r)], income_installments: parcelas.map(toIncomeInstallment) };
    });
    return c.json(result);
  })
  .get('/parcelas', async (c) => {
    const rows = await db()
      .select({ p: receitaParcela })
      .from(receitaParcela)
      .innerJoin(receita, eq(receita.id, receitaParcela.receita_id))
      .where(eq(receita.usuario_id, c.get('userId')))
      .orderBy(asc(receitaParcela.data_vencimento));
    return c.json(rows.map((r) => toIncomeInstallment(r.p)));
  })
  .post('/', async (c) => {
    const userId = c.get('userId');
    const input = await body(c, createSchema);
    const result = await db().transaction(async (tx) => {
      await ownedCategory(tx, userId, input.category_id, 'RECEITA');
      const tipo = TIPO_LANC[input.type];
      const per = input.frequency ? PERIOD[input.frequency] : tipo === 'FIXA' ? 'MENSAL' : null;
      const [r] = await tx
        .insert(receita)
        .values({
          usuario_id: userId,
          categoria_id: input.category_id,
          nome: input.name,
          tipo,
          valor_total: money(input.total_amount),
          qtd_parcelas: resolverQtdParcelas(tipo, input.installment_count),
          periodicidade: per,
          observacoes: input.notes,
        })
        .returning();
      const parcelas = await tx
        .insert(receitaParcela)
        .values(
          gerarParcelas({
            tipo,
            valorTotal: input.total_amount,
            qtdParcelas: input.installment_count,
            primeiroVencimento: input.first_due_date,
            periodicidade: per,
          }).map((p) => ({ ...p, receita_id: r.id })),
        )
        .returning();
      return { income: toIncome(r), installments: parcelas.map(toIncomeInstallment) };
    });
    return c.json(result, 201);
  })
  .patch('/:id', async (c) => {
    const userId = c.get('userId');
    const id = uuid.parse(c.req.param('id'));
    const input = await body(c, updateSchema);
    await ownedIncome(db(), userId, id);
    if (input.category_id) await ownedCategory(db(), userId, input.category_id, 'RECEITA');
    const [row] = await db()
      .update(receita)
      .set({
        nome: input.name,
        categoria_id: input.category_id,
        tipo: input.type ? TIPO_LANC[input.type] : undefined,
        periodicidade: input.frequency === undefined ? undefined : input.frequency && PERIOD[input.frequency],
        observacoes: input.notes,
        updated_at: new Date(),
      })
      .where(and(eq(receita.id, id), eq(receita.usuario_id, userId)))
      .returning();
    return c.json(toIncome(row));
  })
  .patch('/parcelas/:id', async (c) => {
    const userId = c.get('userId');
    const id = uuid.parse(c.req.param('id'));
    const input = await body(
      c,
      z.strictObject({
        amount: amount.optional(),
        due_date: isoDate.optional(),
        bank_id: uuid.nullable().optional(),
        status: z.enum(['pending', 'received', 'canceled']).optional(),
        scope: scope.default('current'),
      }),
    );
    const changes = await db().transaction((tx) => editarParcelaReceita(tx, userId, id, input));
    return c.json(changes);
  })
  .post('/parcelas/:id/receber', async (c) => {
    const userId = c.get('userId');
    const id = uuid.parse(c.req.param('id'));
    const input = await body(c, settleSchema);
    const changes = await db().transaction((tx) =>
      receberReceitaParcela(tx, userId, id, input.payment_date, input.bank_id),
    );
    return c.json(changes);
  })
  .post('/parcelas/:id/cancelar', async (c) => {
    const id = uuid.parse(c.req.param('id'));
    return c.json(await db().transaction((tx) => cancelarReceitaParcela(tx, c.get('userId'), id)));
  })
  .post('/parcelas/:id/estornar', async (c) => {
    const id = uuid.parse(c.req.param('id'));
    return c.json(await db().transaction((tx) => estornarReceitaParcela(tx, c.get('userId'), id)));
  });

async function editarParcelaReceita(
  tx: Tx,
  userId: string,
  id: string,
  input: { amount?: number; due_date?: string; bank_id?: string | null; status?: string; scope: Scope },
): Promise<Changes> {
  const { parcela } = await ownedIncomeInstallment(tx, userId, id, true);
  if (input.bank_id) await ownedBank(tx, userId, input.bank_id);
  const parts: Changes[] = [];
  const target = input.status
    ? ({ pending: 'PENDENTE', received: 'RECEBIDA', canceled: 'CANCELADA' } as const)[input.status]
    : parcela.status;

  if (parcela.status === 'RECEBIDA' && target !== 'RECEBIDA') parts.push(await estornarReceitaParcela(tx, userId, id));
  if (parcela.status === 'CANCELADA' && target !== 'CANCELADA') {
    await tx.update(receitaParcela).set({ status: 'PENDENTE' }).where(eq(receitaParcela.id, id));
  }

  const { min, max } = scopeRange(input.scope, parcela.numero_parcela);
  const irmas = await tx
    .select()
    .from(receitaParcela)
    .where(
      and(
        eq(receitaParcela.receita_id, parcela.receita_id),
        eq(receitaParcela.status, 'PENDENTE'),
        gte(receitaParcela.numero_parcela, min),
        lte(receitaParcela.numero_parcela, max),
      ),
    );
  const atualizadas = [];
  for (const p of irmas) {
    const [u] = await tx
      .update(receitaParcela)
      .set({
        valor: input.amount === undefined ? undefined : money(input.amount),
        banco_id: input.bank_id,
        data_vencimento:
          input.due_date === undefined ? undefined : p.id === id ? input.due_date : mesmoMesNovoDia(p.data_vencimento, input.due_date),
        updated_at: new Date(),
      })
      .where(eq(receitaParcela.id, p.id))
      .returning();
    atualizadas.push(toIncomeInstallment(u));
  }
  parts.push({ income_installments: atualizadas });

  if (target === 'RECEBIDA' && parcela.status !== 'RECEBIDA') {
    const bancoId = input.bank_id ?? parcela.banco_id;
    if (!bancoId) throw badRequest('Informe o banco para marcar a parcela como recebida.');
    parts.push(await receberReceitaParcela(tx, userId, id, hojeBR(), bancoId));
  } else if (target === 'CANCELADA' && parcela.status !== 'CANCELADA') {
    parts.push(await cancelarReceitaParcela(tx, userId, id));
  } else if (parcela.status === 'CANCELADA' && target === 'PENDENTE') {
    const [p] = await tx.select().from(receitaParcela).where(eq(receitaParcela.id, id));
    parts.push({ income_installments: [toIncomeInstallment(p)] });
  }
  return mergeChanges(...parts);
}

