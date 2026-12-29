/**
 * Sincronização Open Finance (Meu Pluggy) → Finance Tracker.
 *
 * Contas BANK vinculadas a um banco:
 *   - cada transação POSTED vira uma bank_transaction (source 'pluggy'), sem duplicar
 *     (única por banco + external_id);
 *   - se já existir uma transação manual equivalente (mesmo tipo e valor, ±5 dias),
 *     ela é "adotada" em vez de criar outra;
 *   - se houver exatamente UMA parcela pendente com o mesmo valor e vencimento em ±5 dias,
 *     ela é marcada como paga/recebida automaticamente (conciliação);
 *   - o current_balance do banco passa a ser o saldo informado pelo banco.
 * Investimentos (GET /investments):
 *   - cada aplicação vira um investimento (sem banco vinculado — o dinheiro já está aplicado),
 *     identificado pelo id do Pluggy; nas próximas sincronizações só o valor atual é atualizado;
 *   - aplicações resgatadas por completo no banco são encerradas aqui.
 * Contas CREDIT vinculadas a um cartão:
 *   - cada compra vira uma despesa one_time no cartão, categoria "Importado", com vencimento
 *     na data da fatura (calculada pelos dias de fechamento/vencimento do cartão).
 */
import { and, asc, between, eq, isNull, sql } from 'drizzle-orm';
import { db, type Tx } from '../db/client.js';
import {
  bankTransactions,
  banks,
  categories,
  creditCards,
  expenseInstallments,
  expenses,
  incomeInstallments,
  incomes,
  investments,
  pluggyIntegrations,
} from '../db/schema.js';
import { decrypt } from '../lib/crypto.js';
import { addMonths, money, todayBR } from '../lib/finance.js';
import { payExpenseInstallment, receiveIncomeInstallment } from './settlement.js';
import { PluggyClient, type PluggyAccount, type PluggyInvestment, type PluggyTransaction } from './pluggy-client.js';
import { addMovement, setCurrentValue } from './portfolio.js';

export interface SyncSummary {
  accounts: number;
  imported: number;
  reconciled: number;
  card_expenses: number;
  investments: number;
  errors: string[];
}

const MATCH_WINDOW_DAYS = 5;
const IMPORTED_CATEGORY = 'Importado'; // nome exibido ao usuário
const addDays = (d: string, n: number) =>
  new Date(Date.parse(`${d}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const toBrazilDate = (iso: string) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date(iso));

export async function pluggyClientsFor(userId: string) {
  const rows = await db()
    .select()
    .from(pluggyIntegrations)
    .where(eq(pluggyIntegrations.user_id, userId))
    .orderBy(asc(pluggyIntegrations.created_at));
  return rows.map((cfg) => ({ cfg, client: new PluggyClient(cfg.client_id, decrypt(cfg.client_secret_encrypted)) }));
}

type Integration = Awaited<ReturnType<typeof pluggyClientsFor>>[number];

/** Sincroniza todas as integrações do usuário; o erro de uma não interrompe as outras. */
export async function syncUser(userId: string): Promise<SyncSummary> {
  const summary: SyncSummary = { accounts: 0, imported: 0, reconciled: 0, card_expenses: 0, investments: 0, errors: [] };
  for (const integration of await pluggyClientsFor(userId)) {
    await syncIntegration(userId, integration, summary);
  }
  return summary;
}

async function syncIntegration(userId: string, { cfg, client }: Integration, summary: SyncSummary) {
  const errors: string[] = [];
  const from = cfg.last_sync_at
    ? addDays(cfg.last_sync_at.toISOString().slice(0, 10), -10)
    : addDays(todayBR(), -90);
  const to = todayBR();
  let consent: Date | null = null;

  for (const itemId of cfg.item_ids) {
    try {
      const item = await client.getItem(itemId);
      if (item.consentExpiresAt) {
        const exp = new Date(item.consentExpiresAt);
        if (!consent || exp < consent) consent = exp;
      }
      if (item.status === 'LOGIN_ERROR') {
        errors.push(`Conexão ${item.connector?.name ?? itemId}: autorização expirada — renove no Meu Pluggy.`);
        continue;
      }
      for (const acc of await client.getAccounts(itemId)) {
        summary.accounts++;
        if (acc.type === 'BANK') await syncBankAccount(userId, client, acc, from, to, summary);
        else if (acc.type === 'CREDIT') await syncCardAccount(userId, client, acc, from, to, summary);
      }
      try {
        for (const inv of await client.getInvestments(itemId)) await syncInvestment(userId, cfg.holder_id, inv, summary);
      } catch (err) {
        errors.push(`Investimentos da conexão ${itemId}: ${(err as Error).message}`.slice(0, 200));
      }
    } catch (err) {
      errors.push(`Conexão ${itemId}: ${(err as Error).message}`.slice(0, 200));
    }
  }

  summary.errors.push(...errors.map((e) => `${cfg.name} — ${e}`.slice(0, 240)));
  await db()
    .update(pluggyIntegrations)
    .set({
      last_sync_at: new Date(),
      consent_expires_at: consent ?? cfg.consent_expires_at,
      last_error: errors[0]?.slice(0, 300) ?? null,
      updated_at: new Date(),
    })
    .where(eq(pluggyIntegrations.id, cfg.id));
}

// ─── Conta corrente / poupança ──────────────────────────────────────────────
async function syncBankAccount(
  userId: string,
  client: PluggyClient,
  acc: PluggyAccount,
  from: string,
  to: string,
  summary: SyncSummary,
) {
  const [bank] = await db()
    .select()
    .from(banks)
    .where(and(eq(banks.user_id, userId), eq(banks.pluggy_account_id, acc.id)));
  if (!bank) return; // conta ainda não vinculada pelo usuário

  const txs = (await client.getTransactions(acc.id, from, to)).filter(
    (t) => t.status !== 'PENDING' && Math.abs(t.amount) >= 0.01,
  );
  for (const t of txs) {
    await db().transaction((tx) => importBankTransaction(tx, userId, bank.id, t, summary));
  }
  await db()
    .update(banks)
    .set({ current_balance: money(acc.balance), updated_at: new Date() })
    .where(eq(banks.id, bank.id));
}

async function importBankTransaction(tx: Tx, userId: string, bankId: string, t: PluggyTransaction, summary: SyncSummary) {
  const [exists] = await tx
    .select({ id: bankTransactions.id })
    .from(bankTransactions)
    .where(and(eq(bankTransactions.bank_id, bankId), eq(bankTransactions.external_id, t.id)));
  if (exists) return;

  const type = t.type === 'CREDIT' ? 'income' : 'expense';
  const amount = money(Math.abs(t.amount));
  const date = toBrazilDate(t.date);

  // 1) Adota uma transação manual equivalente, se houver.
  const [manual] = await tx
    .select()
    .from(bankTransactions)
    .where(
      and(
        eq(bankTransactions.bank_id, bankId),
        eq(bankTransactions.source, 'manual'),
        isNull(bankTransactions.external_id),
        eq(bankTransactions.type, type),
        eq(bankTransactions.amount, amount),
        sql`${bankTransactions.transaction_date}::date between ${addDays(date, -MATCH_WINDOW_DAYS)}::date and ${addDays(date, MATCH_WINDOW_DAYS)}::date`,
      ),
    )
    .limit(1);
  if (manual) {
    await tx
      .update(bankTransactions)
      .set({ source: 'pluggy', external_id: t.id, updated_at: new Date() })
      .where(eq(bankTransactions.id, manual.id));
    summary.reconciled++;
    return;
  }

  const [created] = await tx
    .insert(bankTransactions)
    .values({
      bank_id: bankId,
      type,
      amount,
      transaction_date: new Date(t.date),
      description: (t.description || 'Transação bancária').slice(0, 300),
      source: 'pluggy',
      external_id: t.id,
    })
    .returning();
  summary.imported++;

  // 2) Conciliação automática com parcela pendente (somente se o candidato for único).
  if (type === 'expense') {
    const candidates = await tx
      .select({ id: expenseInstallments.id })
      .from(expenseInstallments)
      .innerJoin(expenses, eq(expenses.id, expenseInstallments.expense_id))
      .where(
        and(
          eq(expenses.user_id, userId),
          eq(expenses.active, true),
          isNull(expenses.credit_card_id), // compras no cartão são pagas pela fatura, não individualmente
          eq(expenseInstallments.status, 'pending'),
          eq(expenseInstallments.amount, amount),
          sql`(${expenseInstallments.bank_id} is null or ${expenseInstallments.bank_id} = ${bankId})`,
          between(expenseInstallments.due_date, addDays(date, -MATCH_WINDOW_DAYS), addDays(date, MATCH_WINDOW_DAYS)),
        ),
      )
      .limit(2);
    if (candidates.length === 1) {
      await payExpenseInstallment(tx, userId, candidates[0].id, date, bankId, created.id);
      summary.reconciled++;
    }
  } else {
    const candidates = await tx
      .select({ id: incomeInstallments.id })
      .from(incomeInstallments)
      .innerJoin(incomes, eq(incomes.id, incomeInstallments.income_id))
      .where(
        and(
          eq(incomes.user_id, userId),
          eq(incomes.active, true),
          eq(incomeInstallments.status, 'pending'),
          eq(incomeInstallments.amount, amount),
          sql`(${incomeInstallments.bank_id} is null or ${incomeInstallments.bank_id} = ${bankId})`,
          between(incomeInstallments.due_date, addDays(date, -MATCH_WINDOW_DAYS), addDays(date, MATCH_WINDOW_DAYS)),
        ),
      )
      .limit(2);
    if (candidates.length === 1) {
      await receiveIncomeInstallment(tx, userId, candidates[0].id, date, bankId, created.id);
      summary.reconciled++;
    }
  }
}

// ─── Cartão de crédito ──────────────────────────────────────────────────────
async function syncCardAccount(
  userId: string,
  client: PluggyClient,
  acc: PluggyAccount,
  from: string,
  to: string,
  summary: SyncSummary,
) {
  const [card] = await db()
    .select()
    .from(creditCards)
    .where(and(eq(creditCards.user_id, userId), eq(creditCards.pluggy_account_id, acc.id)));
  if (!card) return;

  // Compras (valor positivo). Pagamentos de fatura/estornos (negativos) são ignorados aqui.
  const purchases = (await client.getTransactions(acc.id, from, to)).filter((t) => t.amount >= 0.01);
  if (!purchases.length) return;
  const categoryId = await importedCategoryId(userId);

  for (const t of purchases) {
    const inserted = await db().transaction(async (tx) => {
      const [e] = await tx
        .insert(expenses)
        .values({
          user_id: userId,
          category_id: categoryId,
          credit_card_id: card.id,
          holder_id: card.holder_id,
          name: purchaseName(t).slice(0, 140),
          type: 'one_time',
          total_amount: money(t.amount),
          installment_count: 1,
          notes: 'Importado automaticamente via Open Finance.',
          external_id: t.id,
        })
        .onConflictDoNothing()
        .returning();
      if (!e) return false;
      await tx.insert(expenseInstallments).values({
        expense_id: e.id,
        installment_number: 1,
        amount: money(t.amount),
        due_date: invoiceDueDate(toBrazilDate(t.date), card.closing_day, card.due_day),
      });
      return true;
    });
    if (inserted) summary.card_expenses++;
  }
}

function purchaseName(t: PluggyTransaction): string {
  const m = t.creditCardMetadata;
  const base = t.description || 'Compra no cartão';
  return m?.totalInstallments && m.totalInstallments > 1 ? `${base} (${m.installmentNumber}/${m.totalInstallments})` : base;
}

/** Compra antes do fechamento entra na fatura do mês; depois, na do mês seguinte. */
export function invoiceDueDate(purchase: string, closingDay: number | null, dueDay: number | null): string {
  if (!closingDay || !dueDay) return purchase;
  const day = Number(purchase.slice(8, 10));
  const closingMonth = day < closingDay ? 0 : 1;
  const dueMonth = closingMonth + (dueDay <= closingDay ? 1 : 0);
  return addMonths(purchase.slice(0, 8) + '01', dueMonth, dueDay);
}

async function importedCategoryId(userId: string): Promise<string> {
  const [found] = await db()
    .select({ id: categories.id })
    .from(categories)
    .where(
      and(
        eq(categories.user_id, userId),
        eq(categories.type, 'expense'),
        sql`lower(${categories.name}) = ${IMPORTED_CATEGORY.toLowerCase()}`,
      ),
    );
  if (found) return found.id;
  const [created] = await db()
    .insert(categories)
    .values({ user_id: userId, name: IMPORTED_CATEGORY, type: 'expense' })
    .onConflictDoNothing()
    .returning({ id: categories.id });
  return created?.id ?? importedCategoryId(userId);
}

// ─── Investimentos ──────────────────────────────────────────────────────────
type InvestmentKind = (typeof investments.$inferInsert)['type'];

/** Converte tipo/subtipo do Open Finance para os tipos do app. */
export function mapPluggyInvestment(inv: Pick<PluggyInvestment, 'type' | 'subtype' | 'name'>): {
  type: InvestmentKind;
  taxExempt: boolean;
} {
  const sub = (inv.subtype ?? '').toUpperCase();
  const name = inv.name.toUpperCase();
  const exempt = /^(LCI|LCA|CRI|CRA)$/.test(sub) || /\b(LCI|LCA|CRI|CRA)\b/.test(name);
  if (sub.includes('TREASURY') || /TESOURO/.test(name)) return { type: 'treasury', taxExempt: false };
  if (sub.includes('PENSION') || /\b(PGBL|VGBL)\b/.test(name) || /PREVID/.test(name)) return { type: 'pension', taxExempt: false };
  if (sub.includes('REAL_ESTATE') || /\bFII\b/.test(name)) return { type: 'reits', taxExempt: true };
  switch (inv.type) {
    case 'FIXED_INCOME':
    case 'SECURITY':
      return { type: 'fixed_income', taxExempt: exempt };
    case 'MUTUAL_FUND':
      return { type: 'funds', taxExempt: false };
    case 'EQUITY':
    case 'ETF':
      return { type: 'stocks', taxExempt: false };
    default:
      return { type: 'other', taxExempt: false };
  }
}

function mapIndexer(rateType?: string | null): 'cdi' | 'selic' | 'ipca' | 'prefixed' | null {
  const t = (rateType ?? '').toUpperCase();
  if (t.includes('CDI') || t.includes('DI')) return 'cdi';
  if (t.includes('SELIC')) return 'selic';
  if (t.includes('IPCA')) return 'ipca';
  if (t.includes('PRE')) return 'prefixed';
  return null;
}

async function syncInvestment(userId: string, holderId: string | null, p: PluggyInvestment, summary: SyncSummary) {
  const current = Math.max(0, Number(p.balance ?? p.amount ?? 0));
  const invested = Math.max(0, Number(p.amountOriginal ?? p.amount ?? p.balance ?? 0));
  const [existing] = await db()
    .select()
    .from(investments)
    .where(and(eq(investments.user_id, userId), eq(investments.external_id, p.id)));

  if (existing) {
    if (p.status === 'TOTAL_WITHDRAWAL' || current === 0) {
      if (existing.active) {
        await db().update(investments).set({ active: false, updated_at: new Date() }).where(eq(investments.id, existing.id));
      }
      return;
    }
    if (money(current) !== existing.current_value) {
      await setCurrentValue(db(), existing, current, 'pluggy');
      summary.investments++;
    }
    return;
  }

  if (p.status === 'TOTAL_WITHDRAWAL' || invested < 0.01) return;
  const { type, taxExempt } = mapPluggyInvestment(p);
  const start = p.date ? toBrazilDate(p.date) : todayBR();
  const maturity = p.dueDate ? toBrazilDate(p.dueDate) : null;
  await db().transaction(async (tx) => {
    const [created] = await tx
      .insert(investments)
      .values({
        user_id: userId,
        holder_id: holderId,
        name: p.name.slice(0, 140),
        type,
        institution_name: p.issuer?.slice(0, 80) ?? null,
        invested_amount: '0',
        current_value: '0',
        start_date: start,
        maturity_date: maturity && maturity >= start ? maturity : null,
        indexer: mapIndexer(p.rateType),
        rate: p.rate !== null && p.rate !== undefined && Number.isFinite(p.rate) ? Number(p.rate).toFixed(4) : null,
        tax_exempt: taxExempt,
        ticker: p.code && /^[A-Za-z0-9.\-]{1,20}$/.test(p.code) ? p.code.toUpperCase() : null,
        notes: 'Importado automaticamente via Open Finance.',
        external_id: p.id,
      })
      .onConflictDoNothing()
      .returning();
    if (!created) return;
    await addMovement(tx, userId, created.id, {
      type: 'contribution',
      date: start,
      amount: invested,
      quantity: p.quantity && p.quantity > 0 ? p.quantity : null,
      notes: 'Saldo aplicado na importação',
    });
    if (Math.round(current * 100) !== Math.round(invested * 100)) {
      const [fresh] = await tx.select().from(investments).where(eq(investments.id, created.id));
      await setCurrentValue(tx, fresh, current, 'pluggy');
    }
    summary.investments++;
  });
}
