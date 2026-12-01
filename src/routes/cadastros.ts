import { and, asc, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { db } from '../db/client.js';
import { banco, cartao, categoria } from '../db/schema.js';
import { body, type AppEnv } from '../http/types.js';
import { amount, day, name, signedAmount, uuid } from '../http/validation.js';
import { conflict, notFound } from '../lib/errors.js';
import { money } from '../lib/finance.js';
import { CAT_TIPO, toBank, toCard, toCategory } from '../lib/mappers.js';
import { ownedBank } from '../services/ownership.js';

// ─── Bancos ─────────────────────────────────────────────────────────────────
export const bancoRoutes = new Hono<AppEnv>()
  .get('/', async (c) => {
    const rows = await db()
      .select()
      .from(banco)
      .where(eq(banco.usuario_id, c.get('userId')))
      .orderBy(asc(banco.nome));
    return c.json(rows.map(toBank));
  })
  .post('/', async (c) => {
    const input = await body(c, z.strictObject({ name: name(120), initial_balance: signedAmount }));
    const [row] = await db()
      .insert(banco)
      .values({
        usuario_id: c.get('userId'),
        nome: input.name,
        saldo_inicial: money(input.initial_balance),
        saldo_atual: money(input.initial_balance),
      })
      .returning();
    return c.json(toBank(row), 201);
  })
  .patch('/:id', async (c) => {
    const id = uuid.parse(c.req.param('id'));
    const input = await body(c, z.strictObject({ name: name(120).optional(), active: z.boolean().optional() }));
    await ownedBank(db(), c.get('userId'), id);
    const [row] = await db()
      .update(banco)
      .set({ nome: input.name, ativo: input.active, updated_at: new Date() })
      .where(and(eq(banco.id, id), eq(banco.usuario_id, c.get('userId'))))
      .returning();
    return c.json(toBank(row));
  });

// ─── Categorias ─────────────────────────────────────────────────────────────
const catType = z.enum(['expense', 'income']);

async function assertUniqueCategory(userId: string, nome: string, tipo: 'RECEITA' | 'DESPESA', ignoreId?: string) {
  const rows = await db()
    .select({ id: categoria.id })
    .from(categoria)
    .where(
      and(
        eq(categoria.usuario_id, userId),
        eq(categoria.tipo, tipo),
        sql`lower(${categoria.nome}) = ${nome.toLowerCase()}`,
      ),
    );
  if (rows.some((r) => r.id !== ignoreId)) throw conflict('Já existe uma categoria com este nome e tipo.');
}

export const categoriaRoutes = new Hono<AppEnv>()
  .get('/', async (c) => {
    const rows = await db()
      .select()
      .from(categoria)
      .where(eq(categoria.usuario_id, c.get('userId')))
      .orderBy(asc(categoria.nome));
    return c.json(rows.map(toCategory));
  })
  .post('/', async (c) => {
    const input = await body(c, z.strictObject({ name: name(80), type: catType }));
    const tipo = CAT_TIPO[input.type];
    await assertUniqueCategory(c.get('userId'), input.name, tipo);
    const [row] = await db()
      .insert(categoria)
      .values({ usuario_id: c.get('userId'), nome: input.name, tipo })
      .returning();
    return c.json(toCategory(row), 201);
  })
  .patch('/:id', async (c) => {
    const id = uuid.parse(c.req.param('id'));
    const userId = c.get('userId');
    const input = await body(
      c,
      z.strictObject({ name: name(80).optional(), type: catType.optional(), active: z.boolean().optional() }),
    );
    const [current] = await db()
      .select()
      .from(categoria)
      .where(and(eq(categoria.id, id), eq(categoria.usuario_id, userId)));
    if (!current) throw notFound('Categoria');
    const nome = input.name ?? current.nome;
    const tipo = input.type ? CAT_TIPO[input.type] : current.tipo;
    await assertUniqueCategory(userId, nome, tipo, id);
    const [row] = await db()
      .update(categoria)
      .set({ nome, tipo, ativo: input.active, updated_at: new Date() })
      .where(and(eq(categoria.id, id), eq(categoria.usuario_id, userId)))
      .returning();
    return c.json(toCategory(row));
  });

// ─── Cartões ────────────────────────────────────────────────────────────────
const cardFields = {
  nickname: name(80),
  number: z.number().int().min(0).max(9999).nullable(),
  limit: amount.nullable(),
  bank_id: uuid.nullable(),
  closing_day: day.nullable(),
  due_day: day.nullable(),
};

export const cartaoRoutes = new Hono<AppEnv>()
  .get('/', async (c) => {
    const rows = await db()
      .select()
      .from(cartao)
      .where(eq(cartao.usuario_id, c.get('userId')))
      .orderBy(asc(cartao.nome));
    return c.json(rows.map(toCard));
  })
  .post('/', async (c) => {
    const userId = c.get('userId');
    const input = await body(c, z.strictObject(cardFields));
    if (input.bank_id) await ownedBank(db(), userId, input.bank_id);
    const [row] = await db()
      .insert(cartao)
      .values({
        usuario_id: userId,
        banco_id: input.bank_id,
        nome: input.nickname,
        final: input.number === null ? null : String(input.number).padStart(4, '0'),
        limite: input.limit === null ? null : money(input.limit),
        dia_fechamento: input.closing_day,
        dia_vencimento: input.due_day,
      })
      .returning();
    return c.json(toCard(row), 201);
  })
  .patch('/:id', async (c) => {
    const id = uuid.parse(c.req.param('id'));
    const userId = c.get('userId');
    const input = await body(c, z.strictObject({ ...cardFields, active: z.boolean() }).partial());
    if (input.bank_id) await ownedBank(db(), userId, input.bank_id);
    const [row] = await db()
      .update(cartao)
      .set({
        banco_id: input.bank_id,
        nome: input.nickname,
        final:
          input.number === undefined ? undefined : input.number === null ? null : String(input.number).padStart(4, '0'),
        limite: input.limit === undefined ? undefined : input.limit === null ? null : money(input.limit),
        dia_fechamento: input.closing_day,
        dia_vencimento: input.due_day,
        ativo: input.active,
        updated_at: new Date(),
      })
      .where(and(eq(cartao.id, id), eq(cartao.usuario_id, userId)))
      .returning();
    if (!row) throw notFound('Cartão');
    return c.json(toCard(row));
  });
