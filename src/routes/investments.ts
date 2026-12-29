/**
 * Carteira de investimentos:
 *   /investments                 → aplicações (custo e valor mantidos pelo servidor)
 *   /investments/:id/movements   → aportes, resgates e proventos (banco opcional)
 *   /investments/movements/:id   → excluir movimento (desfaz o efeito, inclusive no banco)
 *   /investments/quotes          → atualiza cotações automáticas (Binance / brapi)
 *   /investment-goals            → metas
 *   /investment-targets          → alocação ideal por tipo
 */
import { and, asc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { db } from '../db/client.js';
import { investmentGoals, investments, investmentTargets } from '../db/schema.js';
import { body, type AppEnv } from '../http/types.js';
import {
  amount,
  investmentIndexer,
  investmentLiquidity,
  investmentMovementType,
  investmentRisk,
  investmentType,
  isoDate,
  name,
  notes,
  quantity,
  uuid,
} from '../http/validation.js';
import { badRequest } from '../lib/errors.js';
import { money, todayBR } from '../lib/finance.js';
import { toGoal, toInvestment, toTarget } from '../lib/mappers.js';
import { ownedBank, ownedGoal, ownedHolder, ownedInvestment } from '../services/ownership.js';
import { addMovement, removeMovement, setCurrentValue, type PortfolioChanges } from '../services/portfolio.js';
import { QUOTABLE_TYPES, refreshQuotes } from '../services/quotes.js';

const currentValue = z.number().finite().min(0).max(999_999_999.99);
const ticker = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9.\-]{1,20}$/, 'ticker inválido');

/** Campos descritivos, editáveis a qualquer momento. */
const detailFields = {
  name: name(140),
  type: investmentType,
  bank_id: uuid.nullable(),
  institution_name: z.string().trim().max(80).nullable(),
  goal_id: uuid.nullable(),
  holder_id: uuid.nullable(),
  start_date: isoDate,
  maturity_date: isoDate.nullable(),
  indexer: investmentIndexer.nullable(),
  rate: z.number().finite().min(0).max(10_000).nullable(),
  liquidity: investmentLiquidity.nullable(),
  liquidity_days: z.number().int().min(0).max(3650).nullable(),
  risk: investmentRisk.nullable(),
  tax_exempt: z.boolean(),
  ticker: ticker.nullable(),
  auto_quote: z.boolean(),
  notes,
};

function normalizeDetails<T extends Partial<{ [K in keyof typeof detailFields]: unknown }>>(input: T) {
  const out = { ...input } as Record<string, unknown>;
  if (out.institution_name === '') out.institution_name = null;
  if (out.notes === '') out.notes = null;
  if (out.rate !== undefined && out.rate !== null) out.rate = Number(out.rate).toFixed(4);
  return out;
}

function assertDates(start: string, maturity: string | null) {
  if (maturity && maturity < start) throw badRequest('O vencimento deve ser depois da data da aplicação.');
}

async function assertRefs(
  userId: string,
  input: { bank_id?: string | null; goal_id?: string | null; holder_id?: string | null },
) {
  if (input.bank_id) await ownedBank(db(), userId, input.bank_id);
  if (input.holder_id) await ownedHolder(db(), userId, input.holder_id);
  if (input.goal_id) await ownedGoal(db(), userId, input.goal_id);
}

function assertQuotable(type: string, autoQuote: boolean | undefined, tickerValue: string | null | undefined) {
  if (!autoQuote) return;
  if (!(QUOTABLE_TYPES as readonly string[]).includes(type)) {
    throw badRequest('Cotação automática só vale para ações, ETFs, FIIs e cripto.');
  }
  if (!tickerValue) throw badRequest('Informe o ticker para usar a cotação automática.');
}

export const investmentRoutes = new Hono<AppEnv>()
  .get('/', async (c) => {
    const rows = await db()
      .select()
      .from(investments)
      .where(eq(investments.user_id, c.get('userId')))
      .orderBy(asc(investments.name));
    return c.json(rows.map(toInvestment));
  })
  /** Cria a aplicação já com o aporte inicial (que pode sair de um banco ou não). */
  .post('/', async (c) => {
    const userId = c.get('userId');
    const input = await body(
      c,
      z.strictObject({
        ...detailFields,
        holder_id: detailFields.holder_id.default(null),
        invested_amount: amount,
        current_value: currentValue.nullable(),
        quantity: quantity.nullable(),
        /** Banco de onde saiu o aporte inicial; null = não mexe em saldo (ex.: cripto). */
        debit_bank_id: uuid.nullable(),
      }),
    );
    assertDates(input.start_date, input.maturity_date);
    assertQuotable(input.type, input.auto_quote, input.ticker);
    await assertRefs(userId, input);
    const { invested_amount, current_value, quantity: qty, debit_bank_id, ...details } = input;

    const changes = await db().transaction(async (tx) => {
      const [created] = await tx
        .insert(investments)
        .values({
          ...(normalizeDetails(details) as typeof details & { rate: string | null }),
          user_id: userId,
          invested_amount: '0',
          current_value: '0',
        })
        .returning();
      const result: PortfolioChanges = await addMovement(tx, userId, created.id, {
        type: 'contribution',
        date: input.start_date,
        amount: invested_amount,
        quantity: qty,
        bank_id: debit_bank_id,
        notes: 'Aporte inicial',
      });
      if (current_value !== null && Math.round(current_value * 100) !== Math.round(invested_amount * 100)) {
        const [fresh] = await tx.select().from(investments).where(eq(investments.id, created.id));
        const v = await setCurrentValue(tx, fresh, current_value, 'manual');
        result.investments = v.investments;
        result.investment_valuations = [...(result.investment_valuations ?? []), ...v.investment_valuations!];
      }
      return result;
    });
    return c.json(changes, 201);
  })
  .post('/quotes', async (c) => {
    const s = await refreshQuotes(c.get('userId'));
    return c.json({ updated: s.updated, errors: s.errors, ...s.changes });
  })
  .delete('/movements/:movementId', async (c) => {
    const id = uuid.parse(c.req.param('movementId'));
    const changes = await db().transaction((tx) => removeMovement(tx, c.get('userId'), id));
    return c.json(changes);
  })
  .post('/:id/movements', async (c) => {
    const id = uuid.parse(c.req.param('id'));
    const input = await body(
      c,
      z.strictObject({
        type: investmentMovementType,
        date: isoDate,
        amount,
        quantity: quantity.nullable(),
        bank_id: uuid.nullable(),
        notes: z.string().trim().max(300).nullable(),
      }),
    );
    if (input.date > todayBR(1)) throw badRequest('A data do movimento não pode estar no futuro.');
    const changes = await db().transaction((tx) => addMovement(tx, c.get('userId'), id, input));
    return c.json(changes, 201);
  })
  /** Edita dados descritivos e/ou o valor atual. Custo só muda por movimentos. */
  .patch('/:id', async (c) => {
    const id = uuid.parse(c.req.param('id'));
    const userId = c.get('userId');
    const input = await body(
      c,
      z.strictObject({ ...detailFields, current_value: currentValue, active: z.boolean() }).partial(),
    );
    const current = await ownedInvestment(db(), userId, id);
    assertDates(
      input.start_date ?? current.start_date,
      input.maturity_date === undefined ? current.maturity_date : input.maturity_date,
    );
    assertQuotable(
      input.type ?? current.type,
      input.auto_quote ?? current.auto_quote,
      input.ticker === undefined ? current.ticker : input.ticker,
    );
    await assertRefs(userId, input);
    const { current_value, ...details } = input;

    const changes = await db().transaction(async (tx) => {
      const [row] = await tx
        .update(investments)
        .set({ ...(normalizeDetails(details) as typeof details & { rate?: string | null }), updated_at: new Date() })
        .where(and(eq(investments.id, id), eq(investments.user_id, userId)))
        .returning();
      if (current_value === undefined || money(current_value) === row.current_value) {
        return { investments: [toInvestment(row)] } as PortfolioChanges;
      }
      return setCurrentValue(tx, row, current_value, 'manual');
    });
    return c.json(changes);
  });

// ─── Metas ──────────────────────────────────────────────────────────────────
const goalFields = {
  name: name(80),
  target_amount: amount,
  target_date: isoDate.nullable(),
  /** Valor já guardado fora dos investimentos vinculados (ex.: dinheiro em conta). */
  saved_amount: z.number().finite().min(0).max(999_999_999.99),
  /** Quanto se pretende guardar por mês — base da previsão de quando a meta será atingida. */
  monthly_contribution: z.number().finite().min(0).max(999_999_999.99).nullable(),
  /** Rentabilidade esperada (% ao ano) usada na projeção. */
  expected_rate: z.number().finite().min(0).max(100).nullable(),
};

const goalValues = (input: Partial<z.infer<z.ZodObject<typeof goalFields>>>) => ({
  ...input,
  target_amount: input.target_amount === undefined ? undefined : money(input.target_amount),
  saved_amount: input.saved_amount === undefined ? undefined : money(input.saved_amount),
  monthly_contribution:
    input.monthly_contribution === undefined || input.monthly_contribution === null
      ? input.monthly_contribution
      : money(input.monthly_contribution),
  expected_rate:
    input.expected_rate === undefined || input.expected_rate === null
      ? input.expected_rate
      : input.expected_rate.toFixed(2),
});

export const investmentGoalRoutes = new Hono<AppEnv>()
  .post('/', async (c) => {
    const input = await body(
      c,
      z.strictObject({
        ...goalFields,
        saved_amount: goalFields.saved_amount.default(0),
        monthly_contribution: goalFields.monthly_contribution.default(null),
        expected_rate: goalFields.expected_rate.default(null),
      }),
    );
    const [row] = await db()
      .insert(investmentGoals)
      .values({ ...goalValues(input), name: input.name, user_id: c.get('userId'), target_amount: money(input.target_amount) })
      .returning();
    return c.json(toGoal(row), 201);
  })
  .patch('/:id', async (c) => {
    const id = uuid.parse(c.req.param('id'));
    const userId = c.get('userId');
    const input = await body(c, z.strictObject({ ...goalFields, active: z.boolean() }).partial());
    await ownedGoal(db(), userId, id);
    const [row] = await db()
      .update(investmentGoals)
      .set({ ...goalValues(input), active: input.active, updated_at: new Date() })
      .where(and(eq(investmentGoals.id, id), eq(investmentGoals.user_id, userId)))
      .returning();
    return c.json(toGoal(row));
  });

// ─── Alocação ideal ─────────────────────────────────────────────────────────
export const investmentTargetRoutes = new Hono<AppEnv>().put('/', async (c) => {
  const userId = c.get('userId');
  const input = await body(
    c,
    z.strictObject({
      targets: z
        .array(z.strictObject({ type: investmentType, percent: z.number().finite().min(0).max(100) }))
        .max(9),
    }),
  );
  const types = input.targets.map((t) => t.type);
  if (new Set(types).size !== types.length) throw badRequest('Cada tipo pode aparecer só uma vez.');
  const total = input.targets.reduce((s, t) => s + t.percent, 0);
  if (total > 100.001) throw badRequest('A soma dos percentuais não pode passar de 100%.');

  const rows = await db().transaction(async (tx) => {
    await tx.delete(investmentTargets).where(eq(investmentTargets.user_id, userId));
    const filled = input.targets.filter((t) => t.percent > 0);
    if (!filled.length) return [];
    return tx
      .insert(investmentTargets)
      .values(filled.map((t) => ({ user_id: userId, type: t.type, percent: t.percent.toFixed(2) })))
      .returning();
  });
  return c.json(rows.map(toTarget));
});
