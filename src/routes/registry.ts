/** Cadastros básicos: bancos, categorias e cartões de crédito. */
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { db } from '../db/client.js';
import { banks, categories, creditCards, expenses, investments } from '../db/schema.js';
import { body, type AppEnv } from '../http/types.js';
import { amount, day, name, signedAmount, uuid } from '../http/validation.js';
import { conflict, notFound } from '../lib/errors.js';
import { money } from '../lib/finance.js';
import { toBank, toCard, toCategory } from '../lib/mappers.js';
import { ownedBank, ownedHolder } from '../services/ownership.js';

// ─── Banks ──────────────────────────────────────────────────────────────────
export const bankRoutes = new Hono<AppEnv>()
  .get('/', async (c) => {
    const rows = await db()
      .select()
      .from(banks)
      .where(eq(banks.user_id, c.get('userId')))
      .orderBy(asc(banks.name));
    return c.json(rows.map(toBank));
  })
  .post('/', async (c) => {
    const input = await body(
      c,
      z.strictObject({ name: name(120), initial_balance: signedAmount, holder_id: uuid.nullable().default(null) }),
    );
    if (input.holder_id) await ownedHolder(db(), c.get('userId'), input.holder_id);
    const [row] = await db()
      .insert(banks)
      .values({
        user_id: c.get('userId'),
        holder_id: input.holder_id,
        name: input.name,
        initial_balance: money(input.initial_balance),
        current_balance: money(input.initial_balance),
      })
      .returning();
    return c.json(toBank(row), 201);
  })
  .patch('/:id', async (c) => {
    const id = uuid.parse(c.req.param('id'));
    const input = await body(
      c,
      z.strictObject({
        name: name(120).optional(),
        active: z.boolean().optional(),
        holder_id: uuid.nullable().optional(),
      }),
    );
    const userId = c.get('userId');
    await ownedBank(db(), userId, id);
    if (input.holder_id) await ownedHolder(db(), userId, input.holder_id);
    const row = await db().transaction(async (tx) => {
      const [old] = await tx.select({ holder_id: banks.holder_id }).from(banks).where(eq(banks.id, id));
      const [updated] = await tx
        .update(banks)
        .set({ name: input.name, active: input.active, holder_id: input.holder_id, updated_at: new Date() })
        .where(and(eq(banks.id, id), eq(banks.user_id, userId)))
        .returning();
      if (input.holder_id !== undefined && input.holder_id !== old!.holder_id) {
        await tx
          .update(investments)
          .set({ holder_id: input.holder_id, updated_at: new Date() })
          .where(
            and(eq(investments.user_id, userId), eq(investments.bank_id, id), holderCondition(investments.holder_id, old!.holder_id)),
          );
      }
      return updated;
    });
    return c.json(toBank(row));
  });

/**
 * Quando a pessoa de um cartão/banco muda, os registros dele que seguiam a pessoa antiga
 * (ex.: compras importadas com o cartão ainda sem pessoa) passam para a nova. Os que já
 * tinham outra pessoa escolhida à mão ficam como estão.
 */
function holderCondition(column: typeof expenses.holder_id | typeof investments.holder_id, oldHolder: string | null) {
  return oldHolder ? eq(column, oldHolder) : isNull(column);
}

// ─── Categories ─────────────────────────────────────────────────────────────
type CategoryType = 'expense' | 'income';
const categoryType = z.enum(['expense', 'income']);

async function assertUniqueCategory(userId: string, categoryName: string, type: CategoryType, ignoreId?: string) {
  const rows = await db()
    .select({ id: categories.id })
    .from(categories)
    .where(
      and(
        eq(categories.user_id, userId),
        eq(categories.type, type),
        sql`lower(${categories.name}) = ${categoryName.toLowerCase()}`,
      ),
    );
  if (rows.some((r) => r.id !== ignoreId)) throw conflict('Já existe uma categoria com este nome e tipo.');
}

export const categoryRoutes = new Hono<AppEnv>()
  .get('/', async (c) => {
    const rows = await db()
      .select()
      .from(categories)
      .where(eq(categories.user_id, c.get('userId')))
      .orderBy(asc(categories.name));
    return c.json(rows.map(toCategory));
  })
  .post('/', async (c) => {
    const input = await body(c, z.strictObject({ name: name(80), type: categoryType }));
    await assertUniqueCategory(c.get('userId'), input.name, input.type);
    const [row] = await db()
      .insert(categories)
      .values({ user_id: c.get('userId'), name: input.name, type: input.type })
      .returning();
    return c.json(toCategory(row), 201);
  })
  .patch('/:id', async (c) => {
    const id = uuid.parse(c.req.param('id'));
    const userId = c.get('userId');
    const input = await body(
      c,
      z.strictObject({ name: name(80).optional(), type: categoryType.optional(), active: z.boolean().optional() }),
    );
    const [current] = await db()
      .select()
      .from(categories)
      .where(and(eq(categories.id, id), eq(categories.user_id, userId)));
    if (!current) throw notFound('Categoria');
    const newName = input.name ?? current.name;
    const newType = input.type ?? current.type;
    await assertUniqueCategory(userId, newName, newType, id);
    const [row] = await db()
      .update(categories)
      .set({ name: newName, type: newType, active: input.active, updated_at: new Date() })
      .where(and(eq(categories.id, id), eq(categories.user_id, userId)))
      .returning();
    return c.json(toCategory(row));
  });

// ─── Credit cards ───────────────────────────────────────────────────────────
const cardFields = {
  nickname: name(80),
  number: z.number().int().min(0).max(9999).nullable(),
  limit: amount.nullable(),
  bank_id: uuid.nullable(),
  closing_day: day.nullable(),
  due_day: day.nullable(),
  holder_id: uuid.nullable(),
};

const lastDigits = (n: number | null | undefined) =>
  n === undefined ? undefined : n === null ? null : String(n).padStart(4, '0');

export const creditCardRoutes = new Hono<AppEnv>()
  .get('/', async (c) => {
    const rows = await db()
      .select()
      .from(creditCards)
      .where(eq(creditCards.user_id, c.get('userId')))
      .orderBy(asc(creditCards.nickname));
    return c.json(rows.map(toCard));
  })
  .post('/', async (c) => {
    const userId = c.get('userId');
    const input = await body(c, z.strictObject({ ...cardFields, holder_id: cardFields.holder_id.default(null) }));
    if (input.bank_id) await ownedBank(db(), userId, input.bank_id);
    if (input.holder_id) await ownedHolder(db(), userId, input.holder_id);
    const [row] = await db()
      .insert(creditCards)
      .values({
        user_id: userId,
        bank_id: input.bank_id,
        holder_id: input.holder_id,
        nickname: input.nickname,
        last_digits: lastDigits(input.number),
        credit_limit: input.limit === null ? null : money(input.limit),
        closing_day: input.closing_day,
        due_day: input.due_day,
      })
      .returning();
    return c.json(toCard(row), 201);
  })
  .patch('/:id', async (c) => {
    const id = uuid.parse(c.req.param('id'));
    const userId = c.get('userId');
    const input = await body(c, z.strictObject({ ...cardFields, active: z.boolean() }).partial());
    if (input.bank_id) await ownedBank(db(), userId, input.bank_id);
    if (input.holder_id) await ownedHolder(db(), userId, input.holder_id);
    const [old] = await db()
      .select({ holder_id: creditCards.holder_id })
      .from(creditCards)
      .where(and(eq(creditCards.id, id), eq(creditCards.user_id, userId)));
    if (!old) throw notFound('Cartão');
    if (input.holder_id !== undefined && input.holder_id !== old.holder_id) {
      await db()
        .update(expenses)
        .set({ holder_id: input.holder_id, updated_at: new Date() })
        .where(
          and(eq(expenses.user_id, userId), eq(expenses.credit_card_id, id), holderCondition(expenses.holder_id, old.holder_id)),
        );
    }
    const [row] = await db()
      .update(creditCards)
      .set({
        bank_id: input.bank_id,
        holder_id: input.holder_id,
        nickname: input.nickname,
        last_digits: lastDigits(input.number),
        credit_limit: input.limit === undefined ? undefined : input.limit === null ? null : money(input.limit),
        closing_day: input.closing_day,
        due_day: input.due_day,
        active: input.active,
        updated_at: new Date(),
      })
      .where(and(eq(creditCards.id, id), eq(creditCards.user_id, userId)))
      .returning();
    if (!row) throw notFound('Cartão');
    return c.json(toCard(row));
  });
