/** Lançamentos: despesas e receitas, com suas parcelas. */
import { and, asc, eq, gte, inArray, lte } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { db, type Tx } from '../db/client.js';
import { expenseInstallments, expenses, incomeInstallments, incomes } from '../db/schema.js';
import { body, type AppEnv } from '../http/types.js';
import { amount, entryType, frequency, isoDate, name, notes, scope, uuid } from '../http/validation.js';
import { badRequest } from '../lib/errors.js';
import { addMonths, generateInstallments, money, planFixedEnd, resolveInstallmentCount, todayBR } from '../lib/finance.js';
import { toExpense, toExpenseInstallment, toIncome, toIncomeInstallment } from '../lib/mappers.js';
import { applyLearnedCategory, type EntryKind } from '../services/category-rules.js';
import { importedCategoryId } from '../services/pluggy-sync.js';
import {
  cancelExpenseInstallment,
  cancelIncomeInstallment,
  mergeChanges,
  payExpenseInstallment,
  receiveIncomeInstallment,
  reverseExpenseInstallment,
  reverseIncomeInstallment,
  type Changes,
} from '../services/settlement.js';
import {
  ownedBank,
  ownedCard,
  ownedCategory,
  ownedExpense,
  ownedExpenseInstallment,
  ownedIncome,
  ownedIncomeInstallment,
  assertHolderAndEvent,
} from '../services/ownership.js';

type Scope = z.infer<typeof scope>;

function scopeRange(scopeValue: Scope, current: number) {
  return {
    min: scopeValue === 'current' || scopeValue === 'current_and_next' ? current : 1,
    max: scopeValue === 'current' || scopeValue === 'current_and_previous' ? current : 2_147_483_647, // int4
  };
}

/** Novo vencimento para parcelas "irmãs": mantém o mês de cada uma e aplica o novo dia. */
const sameMonthNewDay = (original: string, newDate: string) =>
  addMonths(original.slice(0, 8) + '01', 0, Number(newDate.slice(8, 10)));

const createSchema = z.strictObject({
  name: name(140),
  category_id: uuid,
  type: entryType,
  total_amount: amount,
  first_due_date: isoDate,
  installment_count: z.number().int().min(1).max(480),
  frequency: frequency.nullable(),
  /** Só para fixas: último vencimento (inclusive). Sem data → 24 ocorrências. */
  end_date: isoDate.nullable().optional(),
  notes,
  holder_id: uuid.nullable().default(null),
});

const endDateSchema = z.strictObject({ end_date: isoDate });

function assertEndDate(input: { type: string; first_due_date: string; end_date?: string | null }) {
  if (input.type === 'fixed' && input.end_date && input.end_date < input.first_due_date) {
    throw badRequest('A data final deve ser igual ou posterior ao primeiro vencimento.');
  }
}

const fixedCount = (input: z.infer<typeof createSchema>, freq: z.infer<typeof frequency> | null) =>
  resolveInstallmentCount(input.type, input.installment_count, {
    firstDueDate: input.first_due_date,
    frequency: freq,
    endDate: input.end_date,
  });

const updateSchema = z.strictObject({
  name: name(140).optional(),
  category_id: uuid.optional(),
  type: entryType.optional(),
  frequency: frequency.nullable().optional(),
  notes: notes.optional(),
  holder_id: uuid.nullable().optional(),
});

const settleSchema = z.strictObject({ payment_date: isoDate, bank_id: uuid });

// ═══ EXPENSES ═══════════════════════════════════════════════════════════════

/** Lançamento importado mudou de categoria: os iguais que ainda estão em "Importado" seguem. */
async function learnFromEdit(
  userId: string,
  kind: EntryKind,
  before: { external_id: string | null; category_id: string; name: string },
  after: { category_id: string; name: string },
): Promise<number> {
  if (!before.external_id || before.category_id === after.category_id) return 0;
  const imported = await importedCategoryId(userId, kind);
  return applyLearnedCategory(db(), userId, kind, before.name, after.category_id, imported);
}

export const expenseRoutes = new Hono<AppEnv>()
  .get('/', async (c) => {
    const rows = await db()
      .select()
      .from(expenses)
      .where(eq(expenses.user_id, c.get('userId')))
      .orderBy(asc(expenses.created_at));
    return c.json(rows.map(toExpense));
  })
  /** Exclusão lógica: a despesa fica inativa e as parcelas pendentes são canceladas. */
  .delete('/:id', async (c) => {
    const userId = c.get('userId');
    const id = uuid.parse(c.req.param('id'));
    const result = await db().transaction(async (tx) => {
      await ownedExpense(tx, userId, id);
      const [e] = await tx
        .update(expenses)
        .set({ active: false, updated_at: new Date() })
        .where(eq(expenses.id, id))
        .returning();
      const canceled = await tx
        .update(expenseInstallments)
        .set({ status: 'canceled', updated_at: new Date() })
        .where(and(eq(expenseInstallments.expense_id, id), eq(expenseInstallments.status, 'pending')))
        .returning();
      return { expenses: [toExpense(e)], expense_installments: canceled.map(toExpenseInstallment) };
    });
    return c.json(result);
  })
  .get('/installments', async (c) => {
    const rows = await db()
      .select({ p: expenseInstallments })
      .from(expenseInstallments)
      .innerJoin(expenses, eq(expenses.id, expenseInstallments.expense_id))
      .where(eq(expenses.user_id, c.get('userId')))
      .orderBy(asc(expenseInstallments.due_date));
    return c.json(rows.map((r) => toExpenseInstallment(r.p)));
  })
  .post('/', async (c) => {
    const userId = c.get('userId');
    const input = await body(
      c,
      createSchema.extend({ credit_card_id: uuid.nullable(), event_id: uuid.nullable().default(null) }),
    );
    const result = await db().transaction(async (tx) => {
      await ownedCategory(tx, userId, input.category_id, 'expense');
      if (input.credit_card_id) await ownedCard(tx, userId, input.credit_card_id);
      await assertHolderAndEvent(tx, userId, input);
      assertEndDate(input);
      const freq = input.frequency ?? (input.type === 'fixed' ? 'monthly' : null);
      const [e] = await tx
        .insert(expenses)
        .values({
          user_id: userId,
          category_id: input.category_id,
          credit_card_id: input.credit_card_id,
          holder_id: input.holder_id,
          event_id: input.event_id,
          name: input.name,
          type: input.type,
          total_amount: money(input.total_amount),
          installment_count: fixedCount(input, freq),
          frequency: freq,
          notes: input.notes,
        })
        .returning();
      const installments = await tx
        .insert(expenseInstallments)
        .values(
          generateInstallments({
            type: input.type,
            totalAmount: input.total_amount,
            installmentCount: input.installment_count,
            firstDueDate: input.first_due_date,
            frequency: freq,
            endDate: input.end_date,
          }).map((p) => ({ ...p, expense_id: e.id })),
        )
        .returning();
      return { expense: toExpense(e), installments: installments.map(toExpenseInstallment) };
    });
    return c.json(result, 201);
  })
  .patch('/:id', async (c) => {
    const userId = c.get('userId');
    const id = uuid.parse(c.req.param('id'));
    const input = await body(
      c,
      updateSchema.extend({ credit_card_id: uuid.nullable().optional(), event_id: uuid.nullable().optional() }),
    );
    const before = await ownedExpense(db(), userId, id);
    await assertHolderAndEvent(db(), userId, input);
    if (input.category_id) await ownedCategory(db(), userId, input.category_id, 'expense');
    if (input.credit_card_id) await ownedCard(db(), userId, input.credit_card_id);
    const [row] = await db()
      .update(expenses)
      .set({
        name: input.name,
        category_id: input.category_id,
        credit_card_id: input.credit_card_id,
        holder_id: input.holder_id,
        event_id: input.event_id,
        type: input.type,
        frequency: input.frequency,
        notes: input.notes,
        updated_at: new Date(),
      })
      .where(and(eq(expenses.id, id), eq(expenses.user_id, userId)))
      .returning();
    const learned = await learnFromEdit(userId, 'expense', before, row);
    c.header('X-Learned-Category', String(learned));
    return c.json(toExpense(row));
  })
  .put('/:id/end-date', async (c) => {
    const userId = c.get('userId');
    const id = uuid.parse(c.req.param('id'));
    const input = await body(c, endDateSchema);
    const result = await db().transaction(async (tx) => {
      const e = await ownedExpense(tx, userId, id);
      if (e.type !== 'fixed' || !e.active) throw badRequest('Só despesas fixas ativas têm data final.');
      const rows = await tx.select().from(expenseInstallments).where(eq(expenseInstallments.expense_id, id));
      const plan = planFixedEnd(rows, e.frequency, input.end_date);
      if (!plan) throw badRequest('A data final deve ser igual ou posterior ao primeiro vencimento.');
      if (plan.remove.length) await tx.delete(expenseInstallments).where(inArray(expenseInstallments.id, plan.remove));
      const added = plan.add.length
        ? await tx.insert(expenseInstallments).values(plan.add.map((p) => ({ ...p, expense_id: id }))).returning()
        : [];
      const [row] = await tx
        .update(expenses)
        .set({ installment_count: plan.count, updated_at: new Date() })
        .where(eq(expenses.id, id))
        .returning();
      return {
        expenses: [toExpense(row)],
        expense_installments: added.map(toExpenseInstallment),
        removed_expense_installment_ids: plan.remove,
      };
    });
    return c.json(result);
  })
  .patch('/installments/:id', async (c) => {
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
    const changes = await db().transaction((tx) => editExpenseInstallment(tx, userId, id, input));
    return c.json(changes);
  })
  .post('/installments/:id/pay', async (c) => {
    const userId = c.get('userId');
    const id = uuid.parse(c.req.param('id'));
    const input = await body(c, settleSchema);
    const changes = await db().transaction((tx) =>
      payExpenseInstallment(tx, userId, id, input.payment_date, input.bank_id),
    );
    return c.json(changes);
  })
  .post('/installments/:id/cancel', async (c) => {
    const id = uuid.parse(c.req.param('id'));
    return c.json(await db().transaction((tx) => cancelExpenseInstallment(tx, c.get('userId'), id)));
  })
  .post('/installments/:id/reverse', async (c) => {
    const id = uuid.parse(c.req.param('id'));
    return c.json(await db().transaction((tx) => reverseExpenseInstallment(tx, c.get('userId'), id)));
  });

async function editExpenseInstallment(
  tx: Tx,
  userId: string,
  id: string,
  input: {
    amount?: number;
    due_date?: string;
    bank_id?: string | null;
    status?: 'pending' | 'paid' | 'canceled';
    scope: Scope;
  },
): Promise<Changes> {
  const { installment } = await ownedExpenseInstallment(tx, userId, id, true);
  if (input.bank_id) await ownedBank(tx, userId, input.bank_id);
  const parts: Changes[] = [];
  const target = input.status ?? installment.status;

  // 1) Sai do estado "paga" primeiro (desfaz transação e saldo).
  if (installment.status === 'paid' && target !== 'paid') parts.push(await reverseExpenseInstallment(tx, userId, id));
  if (installment.status === 'canceled' && target !== 'canceled') {
    await tx.update(expenseInstallments).set({ status: 'pending' }).where(eq(expenseInstallments.id, id));
  }

  // 2) Campos editáveis — só em parcelas pendentes dentro do escopo.
  const { min, max } = scopeRange(input.scope, installment.installment_number);
  const siblings = await tx
    .select()
    .from(expenseInstallments)
    .where(
      and(
        eq(expenseInstallments.expense_id, installment.expense_id),
        eq(expenseInstallments.status, 'pending'),
        gte(expenseInstallments.installment_number, min),
        lte(expenseInstallments.installment_number, max),
      ),
    );
  const updated = [];
  for (const p of siblings) {
    const [u] = await tx
      .update(expenseInstallments)
      .set({
        amount: input.amount === undefined ? undefined : money(input.amount),
        bank_id: input.bank_id,
        due_date:
          input.due_date === undefined ? undefined : p.id === id ? input.due_date : sameMonthNewDay(p.due_date, input.due_date),
        updated_at: new Date(),
      })
      .where(eq(expenseInstallments.id, p.id))
      .returning();
    updated.push(toExpenseInstallment(u));
  }
  parts.push({ expense_installments: updated });

  // 3) Entra no novo estado.
  if (target === 'paid' && installment.status !== 'paid') {
    const bankId = input.bank_id ?? installment.bank_id;
    if (!bankId) throw badRequest('Informe o banco para marcar a parcela como paga.');
    parts.push(await payExpenseInstallment(tx, userId, id, todayBR(), bankId));
  } else if (target === 'canceled' && installment.status !== 'canceled') {
    parts.push(await cancelExpenseInstallment(tx, userId, id));
  } else if (installment.status === 'canceled' && target === 'pending') {
    const [p] = await tx.select().from(expenseInstallments).where(eq(expenseInstallments.id, id));
    parts.push({ expense_installments: [toExpenseInstallment(p)] });
  }
  return mergeChanges(...parts);
}

// ═══ INCOMES ════════════════════════════════════════════════════════════════
export const incomeRoutes = new Hono<AppEnv>()
  .get('/', async (c) => {
    const rows = await db()
      .select()
      .from(incomes)
      .where(eq(incomes.user_id, c.get('userId')))
      .orderBy(asc(incomes.created_at));
    return c.json(rows.map(toIncome));
  })
  .delete('/:id', async (c) => {
    const userId = c.get('userId');
    const id = uuid.parse(c.req.param('id'));
    const result = await db().transaction(async (tx) => {
      await ownedIncome(tx, userId, id);
      const [i] = await tx
        .update(incomes)
        .set({ active: false, updated_at: new Date() })
        .where(eq(incomes.id, id))
        .returning();
      const canceled = await tx
        .update(incomeInstallments)
        .set({ status: 'canceled', updated_at: new Date() })
        .where(and(eq(incomeInstallments.income_id, id), eq(incomeInstallments.status, 'pending')))
        .returning();
      return { incomes: [toIncome(i)], income_installments: canceled.map(toIncomeInstallment) };
    });
    return c.json(result);
  })
  .get('/installments', async (c) => {
    const rows = await db()
      .select({ p: incomeInstallments })
      .from(incomeInstallments)
      .innerJoin(incomes, eq(incomes.id, incomeInstallments.income_id))
      .where(eq(incomes.user_id, c.get('userId')))
      .orderBy(asc(incomeInstallments.due_date));
    return c.json(rows.map((r) => toIncomeInstallment(r.p)));
  })
  .post('/', async (c) => {
    const userId = c.get('userId');
    const input = await body(c, createSchema);
    const result = await db().transaction(async (tx) => {
      await ownedCategory(tx, userId, input.category_id, 'income');
      await assertHolderAndEvent(tx, userId, input);
      assertEndDate(input);
      const freq = input.frequency ?? (input.type === 'fixed' ? 'monthly' : null);
      const [i] = await tx
        .insert(incomes)
        .values({
          user_id: userId,
          category_id: input.category_id,
          holder_id: input.holder_id,
          name: input.name,
          type: input.type,
          total_amount: money(input.total_amount),
          installment_count: fixedCount(input, freq),
          frequency: freq,
          notes: input.notes,
        })
        .returning();
      const installments = await tx
        .insert(incomeInstallments)
        .values(
          generateInstallments({
            type: input.type,
            totalAmount: input.total_amount,
            installmentCount: input.installment_count,
            firstDueDate: input.first_due_date,
            frequency: freq,
            endDate: input.end_date,
          }).map((p) => ({ ...p, income_id: i.id })),
        )
        .returning();
      return { income: toIncome(i), installments: installments.map(toIncomeInstallment) };
    });
    return c.json(result, 201);
  })
  .patch('/:id', async (c) => {
    const userId = c.get('userId');
    const id = uuid.parse(c.req.param('id'));
    const input = await body(c, updateSchema);
    const before = await ownedIncome(db(), userId, id);
    await assertHolderAndEvent(db(), userId, input);
    if (input.category_id) await ownedCategory(db(), userId, input.category_id, 'income');
    const [row] = await db()
      .update(incomes)
      .set({
        name: input.name,
        category_id: input.category_id,
        holder_id: input.holder_id,
        type: input.type,
        frequency: input.frequency,
        notes: input.notes,
        updated_at: new Date(),
      })
      .where(and(eq(incomes.id, id), eq(incomes.user_id, userId)))
      .returning();
    const learned = await learnFromEdit(userId, 'income', before, row);
    c.header('X-Learned-Category', String(learned));
    return c.json(toIncome(row));
  })
  .put('/:id/end-date', async (c) => {
    const userId = c.get('userId');
    const id = uuid.parse(c.req.param('id'));
    const input = await body(c, endDateSchema);
    const result = await db().transaction(async (tx) => {
      const i = await ownedIncome(tx, userId, id);
      if (i.type !== 'fixed' || !i.active) throw badRequest('Só receitas fixas ativas têm data final.');
      const rows = await tx.select().from(incomeInstallments).where(eq(incomeInstallments.income_id, id));
      const plan = planFixedEnd(rows, i.frequency, input.end_date);
      if (!plan) throw badRequest('A data final deve ser igual ou posterior ao primeiro vencimento.');
      if (plan.remove.length) await tx.delete(incomeInstallments).where(inArray(incomeInstallments.id, plan.remove));
      const added = plan.add.length
        ? await tx.insert(incomeInstallments).values(plan.add.map((p) => ({ ...p, income_id: id }))).returning()
        : [];
      const [row] = await tx
        .update(incomes)
        .set({ installment_count: plan.count, updated_at: new Date() })
        .where(eq(incomes.id, id))
        .returning();
      return {
        incomes: [toIncome(row)],
        income_installments: added.map(toIncomeInstallment),
        removed_income_installment_ids: plan.remove,
      };
    });
    return c.json(result);
  })
  .patch('/installments/:id', async (c) => {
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
    const changes = await db().transaction((tx) => editIncomeInstallment(tx, userId, id, input));
    return c.json(changes);
  })
  .post('/installments/:id/receive', async (c) => {
    const userId = c.get('userId');
    const id = uuid.parse(c.req.param('id'));
    const input = await body(c, settleSchema);
    const changes = await db().transaction((tx) =>
      receiveIncomeInstallment(tx, userId, id, input.payment_date, input.bank_id),
    );
    return c.json(changes);
  })
  .post('/installments/:id/cancel', async (c) => {
    const id = uuid.parse(c.req.param('id'));
    return c.json(await db().transaction((tx) => cancelIncomeInstallment(tx, c.get('userId'), id)));
  })
  .post('/installments/:id/reverse', async (c) => {
    const id = uuid.parse(c.req.param('id'));
    return c.json(await db().transaction((tx) => reverseIncomeInstallment(tx, c.get('userId'), id)));
  });

async function editIncomeInstallment(
  tx: Tx,
  userId: string,
  id: string,
  input: {
    amount?: number;
    due_date?: string;
    bank_id?: string | null;
    status?: 'pending' | 'received' | 'canceled';
    scope: Scope;
  },
): Promise<Changes> {
  const { installment } = await ownedIncomeInstallment(tx, userId, id, true);
  if (input.bank_id) await ownedBank(tx, userId, input.bank_id);
  const parts: Changes[] = [];
  const target = input.status ?? installment.status;

  if (installment.status === 'received' && target !== 'received') {
    parts.push(await reverseIncomeInstallment(tx, userId, id));
  }
  if (installment.status === 'canceled' && target !== 'canceled') {
    await tx.update(incomeInstallments).set({ status: 'pending' }).where(eq(incomeInstallments.id, id));
  }

  const { min, max } = scopeRange(input.scope, installment.installment_number);
  const siblings = await tx
    .select()
    .from(incomeInstallments)
    .where(
      and(
        eq(incomeInstallments.income_id, installment.income_id),
        eq(incomeInstallments.status, 'pending'),
        gte(incomeInstallments.installment_number, min),
        lte(incomeInstallments.installment_number, max),
      ),
    );
  const updated = [];
  for (const p of siblings) {
    const [u] = await tx
      .update(incomeInstallments)
      .set({
        amount: input.amount === undefined ? undefined : money(input.amount),
        bank_id: input.bank_id,
        due_date:
          input.due_date === undefined ? undefined : p.id === id ? input.due_date : sameMonthNewDay(p.due_date, input.due_date),
        updated_at: new Date(),
      })
      .where(eq(incomeInstallments.id, p.id))
      .returning();
    updated.push(toIncomeInstallment(u));
  }
  parts.push({ income_installments: updated });

  if (target === 'received' && installment.status !== 'received') {
    const bankId = input.bank_id ?? installment.bank_id;
    if (!bankId) throw badRequest('Informe o banco para marcar a parcela como recebida.');
    parts.push(await receiveIncomeInstallment(tx, userId, id, todayBR(), bankId));
  } else if (target === 'canceled' && installment.status !== 'canceled') {
    parts.push(await cancelIncomeInstallment(tx, userId, id));
  } else if (installment.status === 'canceled' && target === 'pending') {
    const [p] = await tx.select().from(incomeInstallments).where(eq(incomeInstallments.id, id));
    parts.push({ income_installments: [toIncomeInstallment(p)] });
  }
  return mergeChanges(...parts);
}
