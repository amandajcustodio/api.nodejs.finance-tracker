/**
 * Planejamento da família:
 *   /holders → pessoas (titulares) às quais bancos, cartões e lançamentos pertencem;
 *              registros sem pessoa são considerados "conjuntos".
 *   /events  → eventos futuros (viagem, casamento…); as despesas de um evento são
 *              despesas comuns com event_id, que já entram como pendentes.
 */
import { and, asc, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { db } from '../db/client.js';
import { events, expenses, holders } from '../db/schema.js';
import { body, type AppEnv } from '../http/types.js';
import { amount, isoDate, name, notes, uuid } from '../http/validation.js';
import { conflict } from '../lib/errors.js';
import { money } from '../lib/finance.js';
import { toEvent, toExpense, toHolder } from '../lib/mappers.js';
import { ownedEvent, ownedHolder } from '../services/ownership.js';

async function assertUniqueHolder(userId: string, holderName: string, ignoreId?: string) {
  const rows = await db()
    .select({ id: holders.id })
    .from(holders)
    .where(and(eq(holders.user_id, userId), sql`lower(${holders.name}) = ${holderName.toLowerCase()}`));
  if (rows.some((r) => r.id !== ignoreId)) throw conflict('Já existe uma pessoa com este nome.');
}

const holderFields = {
  name: name(60),
  monthly_salary: amount.nullable(),
  receives_13th: z.boolean(),
};

export const holderRoutes = new Hono<AppEnv>()
  .get('/', async (c) => {
    const rows = await db().select().from(holders).where(eq(holders.user_id, c.get('userId'))).orderBy(asc(holders.name));
    return c.json(rows.map(toHolder));
  })
  .post('/', async (c) => {
    const userId = c.get('userId');
    const input = await body(
      c,
      z.strictObject({ ...holderFields, monthly_salary: holderFields.monthly_salary.default(null), receives_13th: holderFields.receives_13th.default(true) }),
    );
    await assertUniqueHolder(userId, input.name);
    const [row] = await db()
      .insert(holders)
      .values({
        user_id: userId,
        name: input.name,
        monthly_salary: input.monthly_salary === null ? null : money(input.monthly_salary),
        receives_13th: input.receives_13th,
      })
      .returning();
    return c.json(toHolder(row), 201);
  })
  .patch('/:id', async (c) => {
    const userId = c.get('userId');
    const id = uuid.parse(c.req.param('id'));
    const input = await body(c, z.strictObject(holderFields).partial());
    await ownedHolder(db(), userId, id);
    if (input.name !== undefined) await assertUniqueHolder(userId, input.name, id);
    const [row] = await db()
      .update(holders)
      .set({
        name: input.name,
        monthly_salary:
          input.monthly_salary === undefined ? undefined : input.monthly_salary === null ? null : money(input.monthly_salary),
        receives_13th: input.receives_13th,
        updated_at: new Date(),
      })
      .where(and(eq(holders.id, id), eq(holders.user_id, userId)))
      .returning();
    return c.json(toHolder(row));
  })
  /** Os registros da pessoa não são apagados: passam a ser conjuntos (FK on delete set null). */
  .delete('/:id', async (c) => {
    const userId = c.get('userId');
    const id = uuid.parse(c.req.param('id'));
    await ownedHolder(db(), userId, id);
    await db().delete(holders).where(and(eq(holders.id, id), eq(holders.user_id, userId)));
    return c.body(null, 204);
  });

const eventFields = {
  name: name(120),
  date: isoDate,
  budget: amount.nullable(),
  notes,
};

const blankToNull = (v: string | null | undefined) => (v === '' ? null : v);

export const eventRoutes = new Hono<AppEnv>()
  .get('/', async (c) => {
    const rows = await db().select().from(events).where(eq(events.user_id, c.get('userId'))).orderBy(asc(events.date));
    return c.json(rows.map(toEvent));
  })
  .post('/', async (c) => {
    const input = await body(c, z.strictObject({ ...eventFields, notes: notes.default(null), budget: eventFields.budget.default(null) }));
    const [row] = await db()
      .insert(events)
      .values({
        user_id: c.get('userId'),
        name: input.name,
        date: input.date,
        budget: input.budget === null ? null : money(input.budget),
        notes: blankToNull(input.notes),
      })
      .returning();
    return c.json(toEvent(row), 201);
  })
  .patch('/:id', async (c) => {
    const userId = c.get('userId');
    const id = uuid.parse(c.req.param('id'));
    const input = await body(c, z.strictObject({ ...eventFields, active: z.boolean() }).partial());
    await ownedEvent(db(), userId, id);
    const [row] = await db()
      .update(events)
      .set({
        name: input.name,
        date: input.date,
        budget: input.budget === undefined ? undefined : input.budget === null ? null : money(input.budget),
        notes: blankToNull(input.notes),
        active: input.active,
        updated_at: new Date(),
      })
      .where(and(eq(events.id, id), eq(events.user_id, userId)))
      .returning();
    return c.json(toEvent(row));
  })
  /** Remove o evento; as despesas continuam existindo, só deixam de estar ligadas a ele. */
  .delete('/:id', async (c) => {
    const userId = c.get('userId');
    const id = uuid.parse(c.req.param('id'));
    const result = await db().transaction(async (tx) => {
      await ownedEvent(tx, userId, id);
      const detached = await tx
        .update(expenses)
        .set({ event_id: null, updated_at: new Date() })
        .where(and(eq(expenses.event_id, id), eq(expenses.user_id, userId)))
        .returning();
      await tx.delete(events).where(eq(events.id, id));
      return { removed_event_ids: [id], expenses: detached.map(toExpense) };
    });
    return c.json(result);
  });
