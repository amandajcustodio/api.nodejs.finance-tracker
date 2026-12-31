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
 *   - o que não foi conciliado vira uma despesa/receita única já paga/recebida, categoria
 *     "Importado", ligada à transação — assim aparece em Despesas e Receitas. Ficam só em
 *     Movimentações o pagamento da fatura do cartão (as compras já entram pelo cartão),
 *     aplicações/resgates de investimentos e transferências entre contas próprias;
 *   - o current_balance do banco passa a ser o saldo informado pelo banco.
 * Contas vinculadas depois da primeira sincronização também recebem os últimos 90 dias.
 * Investimentos (GET /investments):
 *   - cada aplicação vira um investimento (sem banco vinculado — o dinheiro já está aplicado),
 *     identificado pelo id do Pluggy; nas próximas sincronizações só o valor atual é atualizado;
 *   - aplicações resgatadas por completo no banco são encerradas aqui.
 * Contas CREDIT vinculadas a um cartão:
 *   - cada compra vira uma despesa one_time no cartão, categoria "Importado", com vencimento
 *     na data da fatura (calculada pelos dias de fechamento/vencimento do cartão).
 */
import { and, asc, between, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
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
  investmentMovements,
  investments,
  pluggyIntegrations,
} from '../db/schema.js';
import { decrypt, sha256 } from '../lib/crypto.js';
import { addMonths, money, todayBR } from '../lib/finance.js';
import { payExpenseInstallment, receiveIncomeInstallment } from './settlement.js';
import { PluggyClient, type PluggyAccount, type PluggyInvestment, type PluggyTransaction } from './pluggy-client.js';
import { addMovement, setCurrentValue } from './portfolio.js';
import { applyAllLearned, descriptionKey, learnedCategories } from './category-rules.js';

export interface SyncSummary {
  accounts: number;
  imported: number;
  reconciled: number;
  card_expenses: number;
  /** Despesas/receitas criadas a partir de transações da conta. */
  bank_entries: number;
  investments: number;
  /** Cópias de compras parceladas removidas (importadas em duplicidade por versões antigas). */
  card_duplicates_removed: number;
  /** Compras canceladas por estorno no cartão. */
  card_refunds: number;
  /** Compras à vista movidas para a fatura que o banco informa. */
  card_redated: number;
  errors: string[];
  /** true quando o tempo da chamada acabou antes de importar tudo: chame de novo para continuar. */
  partial: boolean;
}

const MATCH_WINDOW_DAYS = 5;
/**
 * Histórico buscado em toda sincronização (o Open Finance guarda ~12 meses). O que já foi
 * importado é pulado em memória, então uma sincronização interrompida continua de onde parou.
 */
const HISTORY_DAYS = 365;
/** Tempo máximo de trabalho por chamada; o resto fica para a próxima (o app chama de novo). */
const TIME_BUDGET_MS = 45_000;
const deadlines = new WeakMap<SyncSummary, number>();
/** Marca a sincronização como parcial quando o tempo acabou. */
function outOfTime(summary: SyncSummary): boolean {
  if (Date.now() < (deadlines.get(summary) ?? Infinity)) return false;
  summary.partial = true;
  return true;
}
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
  const summary: SyncSummary = {
    accounts: 0,
    imported: 0,
    reconciled: 0,
    card_expenses: 0,
    bank_entries: 0,
    investments: 0,
    card_duplicates_removed: 0,
    card_refunds: 0,
    card_redated: 0,
    errors: [],
    partial: false,
  };
  deadlines.set(summary, Date.now() + TIME_BUDGET_MS);
  const integrations = await pluggyClientsFor(userId);
  for (const integration of integrations) {
    if (outOfTime(summary)) break;
    await syncIntegration(userId, integration, summary);
  }
  // Categorias já escolhidas pelo usuário valem também para o que entrou antes delas.
  if (integrations.length) {
    for (const kind of ['expense', 'income'] as const) {
      await applyAllLearned(db(), userId, kind, await importedCategoryId(userId, kind));
    }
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
      const accounts = await client.getAccounts(itemId);
      for (const acc of accounts) {
        summary.accounts++;
        if (acc.type === 'BANK') await syncBankAccount(userId, client, acc, from, to, summary);
        else if (acc.type === 'CREDIT') await syncCardAccount(userId, client, acc, from, to, summary);
      }
      // Investimentos ficam no banco da mesma conexão (a conta corrente vinculada no app).
      const bankAccountIds = accounts.filter((a) => a.type === 'BANK').map((a) => a.id);
      const [bank] = bankAccountIds.length
        ? await db()
            .select({ id: banks.id, holder_id: banks.holder_id })
            .from(banks)
            .where(and(eq(banks.user_id, userId), inArray(banks.pluggy_account_id, bankAccountIds)))
            .limit(1)
        : [];
      const owner = {
        bankId: bank?.id ?? null,
        holderId: bank?.holder_id ?? cfg.holder_id,
        institution: item.connector?.name?.slice(0, 80) ?? null,
      };
      try {
        const list = await groupInvestments(userId, itemId, await client.getInvestments(itemId));
        for (const inv of list) await syncInvestment(userId, owner, inv, summary);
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

  void from;
  const txs = (await client.getTransactions(acc.id, addDays(to, -HISTORY_DAYS), to)).filter(
    (t) => t.status !== 'PENDING' && Math.abs(t.amount) >= 0.01,
  );
  const known = new Set(
    (
      await db()
        .select({ external_id: bankTransactions.external_id })
        .from(bankTransactions)
        .where(and(eq(bankTransactions.bank_id, bank.id), isNotNull(bankTransactions.external_id)))
    ).map((r) => r.external_id),
  );
  const expenseCat = await importedCategoryId(userId, 'expense');
  const incomeCat = await importedCategoryId(userId, 'income');
  const categoryIds: CategoryIds = {
    expense: expenseCat,
    income: incomeCat,
    learned: {
      expense: await learnedCategories(db(), userId, 'expense', expenseCat),
      income: await learnedCategories(db(), userId, 'income', incomeCat),
    },
  };
  // Das mais antigas para as mais recentes, para o histórico ficar contínuo se o tempo acabar.
  for (const t of [...txs].sort((a, b) => a.date.localeCompare(b.date))) {
    if (known.has(t.id)) continue;
    if (outOfTime(summary)) break;
    await db().transaction((tx) => importBankTransaction(tx, userId, bank, t, categoryIds, summary));
  }
  // Transações já salvas que ainda não viraram lançamento (sincronização interrompida ou
  // importadas por uma versão antiga). As internas (fatura, aplicação, transferência) ficam de fora.
  const byId = new Map(txs.map((t) => [t.id, t]));
  const orphans = await db()
    .select()
    .from(bankTransactions)
    .where(
      and(
        eq(bankTransactions.bank_id, bank.id),
        eq(bankTransactions.source, 'pluggy'),
        isNull(bankTransactions.expense_installment_id),
        isNull(bankTransactions.income_installment_id),
        isNull(bankTransactions.investment_movement_id),
      ),
    );
  for (const row of orphans) {
    if (!row.external_id || isInternalTransfer(byId.get(row.external_id) ?? { description: row.description })) continue;
    if (outOfTime(summary)) break;
    await db().transaction((tx) =>
      createImportedEntry(tx, userId, bank, row, categoryIds, summary),
    );
  }
  await db()
    .update(banks)
    .set({ current_balance: money(acc.balance), updated_at: new Date() })
    .where(eq(banks.id, bank.id));
}

/**
 * Movimentações que não são gasto nem ganho: pagamento da fatura do cartão (as compras já
 * entram pelo cartão), aplicações e resgates (já são investimentos) e transferências entre
 * contas da mesma pessoa. Usa a categoria do Open Finance quando houver e a descrição do banco.
 */
export function isInternalTransfer(t: { description?: string | null; category?: string | null }): boolean {
  if (t.category && /credit card payment|same (ownership|person)|investment|proceeds/i.test(t.category)) return true;
  const d = (t.description ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
  return (
    /\bPAG(AMENTO|TO)?\.?\s+(DE\s+)?(FAT(URA)?|CARTAO(\s+DE)?\s+CREDITO)\b/.test(d) ||
    /\bFATURA\s+CARTAO\b/.test(d) ||
    /\b(APLICACAO|APLIC\.?|RESGATE)\b/.test(d) ||
    /\bTRANSF(ERENCIA)?\.?\s+(ENTRE\s+CONTAS|MESMA\s+TITULARIDADE)\b/.test(d)
  );
}

type CategoryIds = {
  expense: string;
  income: string;
  /** Categoria que o usuário já escolheu para a mesma descrição (ver category-rules). */
  learned: { expense: Map<string, string>; income: Map<string, string> };
};
const categoryFor = (ids: CategoryIds, kind: 'expense' | 'income', name: string) =>
  ids.learned[kind].get(descriptionKey(name) ?? '') ?? ids[kind];
type BankRow = typeof banks.$inferSelect;
type BankTransactionRow = typeof bankTransactions.$inferSelect;

/** Cria a despesa/receita única, já liquidada, que corresponde a uma transação importada. */
async function createImportedEntry(
  tx: Tx,
  userId: string,
  bank: BankRow,
  row: BankTransactionRow,
  categoryIds: CategoryIds,
  summary: SyncSummary,
) {
  const date = toBrazilDate(row.transaction_date.toISOString());
  const name = (row.description || 'Transação bancária').slice(0, 140);
  const common = {
    user_id: userId,
    holder_id: bank.holder_id,
    name,
    type: 'one_time' as const,
    total_amount: row.amount,
    installment_count: 1,
    notes: IMPORT_NOTE,
    external_id: row.external_id,
  };
  if (row.type === 'expense') {
    const [e] = await tx
      .insert(expenses)
      .values({ ...common, category_id: categoryFor(categoryIds, 'expense', name) })
      .onConflictDoNothing()
      .returning();
    if (!e) return;
    const [p] = await tx
      .insert(expenseInstallments)
      .values({
        expense_id: e.id,
        installment_number: 1,
        amount: row.amount,
        due_date: date,
        payment_date: date,
        status: 'paid',
        bank_id: bank.id,
      })
      .returning();
    await tx.update(bankTransactions).set({ expense_installment_id: p.id }).where(eq(bankTransactions.id, row.id));
  } else {
    const [i] = await tx
      .insert(incomes)
      .values({ ...common, category_id: categoryFor(categoryIds, 'income', name) })
      .onConflictDoNothing()
      .returning();
    if (!i) return;
    const [p] = await tx
      .insert(incomeInstallments)
      .values({
        income_id: i.id,
        installment_number: 1,
        amount: row.amount,
        due_date: date,
        payment_date: date,
        status: 'received',
        bank_id: bank.id,
      })
      .returning();
    await tx.update(bankTransactions).set({ income_installment_id: p.id }).where(eq(bankTransactions.id, row.id));
  }
  summary.bank_entries++;
}

async function importBankTransaction(
  tx: Tx,
  userId: string,
  bank: BankRow,
  t: PluggyTransaction,
  categoryIds: CategoryIds,
  summary: SyncSummary,
) {
  const bankId = bank.id;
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
      return;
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
      return;
    }
  }

  // 3) Sem parcela correspondente: vira um lançamento próprio (exceto transferências internas).
  if (!isInternalTransfer(t)) await createImportedEntry(tx, userId, bank, created, categoryIds, summary);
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

  void from;
  // Compras (valor positivo). Pagamentos de fatura/estornos (negativos) são ignorados aqui.
  const cardTxs = (await client.getTransactions(acc.id, addDays(to, -HISTORY_DAYS), to)).sort((a, b) =>
    a.date.localeCompare(b.date),
  );
  const purchases = cardTxs.filter((t) => t.amount >= 0.01);
  if (purchases.length) {
    const categoryId = await importedCategoryId(userId, 'expense');
    const learned = await learnedCategories(db(), userId, 'expense', categoryId);
    const known = new Set(
      (
        await db()
          .select({ external_id: expenses.external_id })
          .from(expenses)
          .where(and(eq(expenses.user_id, userId), isNotNull(expenses.external_id)))
      ).map((r) => r.external_id),
    );
    // Compras parceladas já importadas neste cartão: reconhece as que entraram com a chave
    // antiga (que incluía o valor) e as cópias criadas por ela.
    const parcels = (
      await db()
        .select({
          id: expenses.id,
          external_id: expenses.external_id,
          name: expenses.name,
          count: expenses.installment_count,
          category_id: expenses.category_id,
          notes: expenses.notes,
          first_due: sql<string>`(select min(ei.due_date)::text from expense_installments ei where ei.expense_id = "expenses"."id")`,
        })
        .from(expenses)
        .where(and(eq(expenses.credit_card_id, card.id), sql`${expenses.external_id} like 'parc:%'`))
    ).map((r) => ({ ...r, first_due: String(r.first_due ?? '').slice(0, 10) }));
    const byKey = new Map(parcels.map((r) => [r.external_id, r]));
    // Compras à vista já importadas: as que entraram com a fatura calculada pelo dia de
    // fechamento são realinhadas à fatura informada pelo banco (se ninguém mexeu nelas).
    const singles = new Map(
      (
        await db()
          .select({
            external_id: expenses.external_id,
            notes: expenses.notes,
            installment_id: expenseInstallments.id,
            due_date: expenseInstallments.due_date,
            status: expenseInstallments.status,
            payment_date: expenseInstallments.payment_date,
          })
          .from(expenses)
          .innerJoin(expenseInstallments, eq(expenseInstallments.expense_id, expenses.id))
          .where(
            and(
              eq(expenses.credit_card_id, card.id),
              eq(expenses.installment_count, 1),
              isNotNull(expenses.external_id),
              sql`${expenses.external_id} not like 'parc:%'`,
            ),
          )
      ).map((r) => [r.external_id, r]),
    );
    const parcelInstallments = new Map<string, (typeof expenseInstallments.$inferSelect)[]>();
    if (parcels.length) {
      const rows = await db()
        .select()
        .from(expenseInstallments)
        .where(inArray(expenseInstallments.expense_id, parcels.map((r) => r.id)));
      for (const r of rows) parcelInstallments.set(r.expense_id, [...(parcelInstallments.get(r.expense_id) ?? []), r]);
    }
    const isAuto = (p: { status: string; due_date: string; payment_date: string | null }) =>
      p.status === 'pending' || (p.status === 'paid' && p.payment_date === p.due_date);
    /** Parcelada importada sem edição: alinha os vencimentos à fatura que o banco informa. */
    const realignParcel = async (row: (typeof parcels)[number], plan: CardPurchasePlan) => {
      if (!plan.fromBank || row.notes !== IMPORT_NOTE) return;
      const current = parcelInstallments.get(row.id) ?? [];
      let moved = false;
      for (const target of plan.installments) {
        const inst = current.find((p) => p.installment_number === target.installment_number);
        if (!inst || !isAuto(inst) || String(inst.due_date).slice(0, 10) === target.due_date) continue;
        await db()
          .update(expenseInstallments)
          .set({ due_date: target.due_date, status: target.status, payment_date: target.payment_date, updated_at: new Date() })
          .where(eq(expenseInstallments.id, inst.id));
        inst.due_date = target.due_date;
        moved = true;
      }
      if (moved) {
        row.first_due = plan.installments[0]!.due_date;
        summary.card_redated++;
      }
    };
    const claimed = new Set<string>();
    const pending: CardPurchasePlan[] = [];
    const near = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) <= 31 * 86_400_000;
    const sameParcel = (r: (typeof parcels)[number], name: string, count: number, firstDue: string) =>
      r.name === name && r.count === count && !!r.first_due && near(r.first_due, firstDue);

    for (const t of purchases) {
      const plan = planCardPurchase(t, card.id, card.closing_day, card.due_day);
      if (known.has(plan.externalId)) {
        const row = byKey.get(plan.externalId);
        if (row) {
          claimed.add(row.id);
          if (plan.installments.length > 1) await realignParcel(row, plan);
        }
        const single = plan.installments.length === 1 ? singles.get(plan.externalId) : undefined;
        const target = plan.installments[0]!;
        const autoState =
          single &&
          single.notes === IMPORT_NOTE &&
          (single.status === 'pending' || (single.status === 'paid' && single.payment_date === single.due_date));
        if (single && autoState && plan.fromBank && String(single.due_date).slice(0, 10) !== target.due_date) {
          await db()
            .update(expenseInstallments)
            .set({ due_date: target.due_date, status: target.status, payment_date: target.payment_date, updated_at: new Date() })
            .where(eq(expenseInstallments.id, single.installment_id));
          summary.card_redated++;
        }
        continue;
      }
      if (plan.installments.length > 1) {
        const firstDue = plan.installments[0]!.due_date;
        const legacy = parcels.find((r) => !claimed.has(r.id) && sameParcel(r, plan.name.slice(0, 140), plan.installments.length, firstDue));
        if (legacy) {
          // Mesma compra importada com a chave antiga: passa a usar a nova (não duplica).
          await db().update(expenses).set({ external_id: plan.externalId, updated_at: new Date() }).where(eq(expenses.id, legacy.id));
          claimed.add(legacy.id);
          known.add(plan.externalId);
          legacy.external_id = plan.externalId;
          byKey.set(plan.externalId, legacy);
          await realignParcel(legacy, plan);
          continue;
        }
      }
      known.add(plan.externalId);
      pending.push(plan);
    }

    // Compras novas: gravadas em lote (uma compra por vez estourava o tempo da sincronização).
    for (let i = 0; i < pending.length; i += 200) {
      const chunk = pending.slice(i, i + 200);
      const plans = new Map(chunk.map((p) => [p.externalId, p]));
      await db().transaction(async (tx) => {
        const rows = await tx
          .insert(expenses)
          .values(
            chunk.map((plan) => ({
              user_id: userId,
              category_id: learned.get(descriptionKey(plan.name) ?? '') ?? categoryId,
              credit_card_id: card.id,
              holder_id: card.holder_id,
              name: plan.name.slice(0, 140),
              type: plan.installments.length > 1 ? ('installment' as const) : ('one_time' as const),
              total_amount: money(plan.total),
              installment_count: plan.installments.length,
              notes: IMPORT_NOTE,
              external_id: plan.externalId,
            })),
          )
          .onConflictDoNothing() // compra (ou outra parcela da mesma compra) já importada
          .returning({ id: expenses.id, external_id: expenses.external_id });
        const installments = rows.flatMap((r) =>
          (plans.get(r.external_id!)?.installments ?? []).map((inst) => ({ expense_id: r.id, ...inst })),
        );
        for (let j = 0; j < installments.length; j += 500) {
          await tx.insert(expenseInstallments).values(installments.slice(j, j + 500));
        }
        for (const r of rows) claimed.add(r.id);
        summary.card_expenses += rows.length;
      });
    }

    // Cópias da mesma compra parcelada (criadas pela chave antiga), sem edição do usuário: saem.
    {
      const claimedRows = parcels.filter((r) => claimed.has(r.id));
      const copies = parcels.filter(
        (r) =>
          !claimed.has(r.id) &&
          r.category_id === categoryId &&
          r.notes === IMPORT_NOTE &&
          claimedRows.some((c) => sameParcel(c, r.name, r.count, r.first_due)),
      );
      if (copies.length) {
        await db().delete(expenses).where(inArray(expenses.id, copies.map((r) => r.id)));
        summary.card_duplicates_removed += copies.length;
      }
      // Cópia que a pessoa editou (categoria ou observação) e a reconhecida sem edição: fica a editada.
      const untouched = (r: (typeof parcels)[number]) => r.category_id === categoryId && r.notes === IMPORT_NOTE;
      for (const edited of parcels.filter((r) => !claimed.has(r.id) && !copies.includes(r) && !untouched(r))) {
        const twin = claimedRows.find((c) => untouched(c) && sameParcel(c, edited.name, edited.count, edited.first_due));
        if (!twin) continue;
        await db().transaction(async (tx) => {
          await tx.delete(expenses).where(eq(expenses.id, twin.id));
          await tx.update(expenses).set({ external_id: twin.external_id, updated_at: new Date() }).where(eq(expenses.id, edited.id));
        });
        claimedRows.splice(claimedRows.indexOf(twin), 1);
        claimed.add(edited.id);
        summary.card_duplicates_removed++;
      }
      await applyCardRefunds(card.id, card.closing_day, card.due_day, cardTxs, summary);
    }
  }

  // Faturas já vencidas: o pagamento sai da conta como "pagamento de fatura" (que não vira despesa),
  // então as parcelas importadas daquele vencimento passam a constar como pagas.
  await db()
    .update(expenseInstallments)
    .set({ status: 'paid', payment_date: sql`${expenseInstallments.due_date}`, updated_at: new Date() })
    .where(
      and(
        eq(expenseInstallments.status, 'pending'),
        sql`${expenseInstallments.due_date} < ${todayBR()}`,
        sql`${expenseInstallments.expense_id} in (select ${expenses.id} from ${expenses} where ${expenses.credit_card_id} = ${card.id} and ${expenses.external_id} is not null)`,
      ),
    );
}

/** Tira "PARC 02/10", "02/10", "PARCELA 2 DE 10"… da descrição para identificar a compra. */
export function purchaseBaseName(description: string): string {
  return (
    (description || '')
      .replace(/\b(PARC(ELA)?\.?\s*)?\d{1,2}\s*(\/|DE)\s*\d{1,2}\b/gi, '')
      .replace(/\bPARC(ELA)?\b\.?/gi, '')
      .replace(/\s{2,}/g, ' ')
      .replace(/[\s\-–·]+$/, '')
      .trim() || 'Compra no cartão'
  );
}

export interface CardPurchasePlan {
  externalId: string;
  /** Vencimentos vindos do mês de fatura informado pelo banco (não calculados pelo fechamento). */
  fromBank: boolean;
  name: string;
  total: number;
  installments: {
    installment_number: number;
    amount: string;
    due_date: string;
    status: 'pending' | 'paid';
    payment_date: string | null;
  }[];
}

const REFUND_MARK = 'Estornado no cartão';
/** "Estorno de compra", "Estorno de iFood", "Crédito de \"Loja\"" — mas não o crédito do parcelamento de fatura. */
const isRefund = (t: PluggyTransaction) =>
  t.amount <= -0.01 &&
  !isInternalTransfer(t) &&
  /^(ESTORNO|CR[EÉ]DITO DE)\b/i.test(t.description.trim()) &&
  !/PARCELAMENTO/i.test(t.description);

/**
 * Estornos no cartão cancelam a compra correspondente: mesmo valor, até 90 dias antes.
 * Se o valor é o de uma parcela e a compra foi até 31 dias antes, a compra parcelada inteira
 * foi cancelada. Cada estorno é usado uma vez só (fica anotado na despesa).
 */
async function applyCardRefunds(
  cardId: string,
  closingDay: number | null,
  dueDay: number | null,
  txs: PluggyTransaction[],
  summary: SyncSummary,
) {
  const refunds = txs.filter(isRefund);
  if (!refunds.length) return;
  const rows = await db()
    .select({ id: expenses.id, external_id: expenses.external_id, notes: expenses.notes })
    .from(expenses)
    .where(and(eq(expenses.credit_card_id, cardId), isNotNull(expenses.external_id)));
  const byExternal = new Map(rows.map((r) => [r.external_id, r]));
  const used = new Set(rows.flatMap((r) => [...(r.notes ?? '').matchAll(/\[estorno:([^\]]+)\]/g)].map((m) => m[1])));
  const cancelled = new Set(rows.filter((r) => (r.notes ?? '').includes('[estorno:')).map((r) => r.id));
  const day = (iso: string) => toBrazilDate(iso);
  const candidates = txs
    .filter((t) => t.amount >= 0.01)
    .map((t) => ({ t, plan: planCardPurchase(t, cardId, closingDay, dueDay) }));

  for (const r of refunds) {
    if (used.has(r.id)) continue;
    const amount = Math.round(Math.abs(r.amount) * 100);
    const rDay = day(r.date);
    const match = candidates
      .filter(({ t, plan }) => {
        const row = byExternal.get(plan.externalId);
        if (!row || cancelled.has(row.id)) return false;
        const tDay = day(t.date);
        const age = (Date.parse(rDay) - Date.parse(tDay)) / 86_400_000;
        if (age < 0 || age > 90) return false;
        const whole = Math.round(plan.total * 100) === amount;
        const oneInstallment = plan.installments.length > 1 && Math.round(t.amount * 100) === amount && age <= 31;
        return whole || oneInstallment;
      })
      .pop(); // a mais recente antes do estorno
    if (!match) continue;
    const row = byExternal.get(match.plan.externalId)!;
    await db().transaction(async (tx) => {
      await tx
        .update(expenseInstallments)
        .set({ status: 'canceled', payment_date: null, updated_at: new Date() })
        .where(eq(expenseInstallments.expense_id, row.id));
      await tx
        .update(expenses)
        .set({ notes: `${row.notes ?? ''} ${REFUND_MARK} [estorno:${r.id}]`.trim().slice(0, 500), updated_at: new Date() })
        .where(eq(expenses.id, row.id));
    });
    used.add(r.id);
    cancelled.add(row.id);
    summary.card_refunds++;
  }
}

/**
 * Monta a despesa de uma compra no cartão.
 *  - À vista: uma parcela, na fatura da data da compra.
 *  - Parcelada (n/N): todas as N parcelas, uma por fatura, inclusive as futuras.
 *    Cada parcela que chega nos meses seguintes é a mesma compra (mesma chave) e não duplica.
 * Parcelas com vencimento já passado entram como pagas (a fatura foi paga pela conta).
 */
export function planCardPurchase(
  t: PluggyTransaction,
  cardId: string,
  closingDay: number | null,
  dueDay: number | null,
  today = todayBR(),
): CardPurchasePlan {
  const meta = t.creditCardMetadata;
  const total = meta?.totalInstallments && meta.totalInstallments > 1 ? Math.min(meta.totalInstallments, 480) : 1;
  const posted = toBrazilDate(t.date);
  // Vencimento da fatura em que a transação entra: o banco informa o mês (ex.: Nubank); senão, calcula.
  const forecast = meta?.billForecastDate && /^\d{4}-\d{2}$/.test(meta.billForecastDate) ? meta.billForecastDate : null;
  const billDue = forecast && dueDay ? addMonths(`${forecast}-01`, 0, dueDay) : null;
  const settle = (due: string) =>
    due < today ? { status: 'paid' as const, payment_date: due } : { status: 'pending' as const, payment_date: null };

  if (total === 1) {
    const due = billDue ?? invoiceDueDate(posted, closingDay, dueDay);
    return {
      externalId: t.id,
      fromBank: !!billDue,
      name: t.description || 'Compra no cartão',
      total: t.amount,
      installments: [{ installment_number: 1, amount: money(t.amount), due_date: due, ...settle(due) }],
    };
  }

  const n = Math.min(Math.max(1, meta?.installmentNumber ?? 1), total);
  const purchase = meta?.purchaseDate ? toBrazilDate(meta.purchaseDate) : null;
  // Alguns bancos lançam cada parcela na data da fatura; outros repetem a data da compra.
  const dueN =
    billDue ??
    (purchase && purchase === posted && n > 1
      ? addMonths(invoiceDueDate(purchase, closingDay, dueDay), n - 1, dueDay ?? undefined)
      : invoiceDueDate(posted, closingDay, dueDay));
  const day = dueDay ?? Number(dueN.slice(8, 10));
  const firstDue = addMonths(dueN, -(n - 1), day);
  const name = purchaseBaseName(t.description);
  // A data/hora da compra é a mesma em todas as parcelas; o valor não (o banco arredonda os
  // centavos de um jeito na 1ª parcela e de outro nas demais), então só entra sem a data.
  const key = meta?.purchaseDate
    ? [cardId, name.toUpperCase(), total, meta.purchaseDate.slice(0, 16)].join('|')
    : [cardId, name.toUpperCase(), total, Math.round(t.amount * 100), firstDue.slice(0, 7)].join('|');
  const installments = Array.from({ length: total }, (_, i) => {
    const due = addMonths(firstDue, i, day);
    return { installment_number: i + 1, amount: money(t.amount), due_date: due, ...settle(due) };
  });
  return {
    externalId: `parc:${sha256(key).slice(0, 59)}`,
    fromBank: !!billDue,
    name: `${name} (${total}x)`,
    total: Math.round(t.amount * 100 * total) / 100,
    installments,
  };
}

/** Compra antes do fechamento entra na fatura do mês; depois, na do mês seguinte. */
export function invoiceDueDate(purchase: string, closingDay: number | null, dueDay: number | null): string {
  if (!closingDay || !dueDay) return purchase;
  const day = Number(purchase.slice(8, 10));
  const closingMonth = day < closingDay ? 0 : 1;
  const dueMonth = closingMonth + (dueDay <= closingDay ? 1 : 0);
  return addMonths(purchase.slice(0, 8) + '01', dueMonth, dueDay);
}

export async function importedCategoryId(userId: string, type: 'expense' | 'income'): Promise<string> {
  const [found] = await db()
    .select({ id: categories.id })
    .from(categories)
    .where(
      and(
        eq(categories.user_id, userId),
        eq(categories.type, type),
        sql`lower(${categories.name}) = ${IMPORTED_CATEGORY.toLowerCase()}`,
      ),
    );
  if (found) return found.id;
  const [created] = await db()
    .insert(categories)
    .values({ user_id: userId, name: IMPORTED_CATEGORY, type })
    .onConflictDoNothing()
    .returning({ id: categories.id });
  return created?.id ?? importedCategoryId(userId, type);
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

type InvestmentOwner = { bankId: string | null; holderId: string | null; institution: string | null };

const GROUP_PREFIX = 'grp:';
/** Aplicação do Pluggy, ou grupo delas; `goalId` é a meta herdada das aplicações agrupadas. */
type GroupedInvestment = PluggyInvestment & { goalId?: string | null };
const IMPORT_NOTE = 'Importado automaticamente via Open Finance.';
const groupKey = (p: PluggyInvestment) =>
  [p.type, p.subtype ?? '', p.issuerCNPJ ?? p.issuer ?? p.name, p.rateType ?? '', p.rate ?? ''].join('|').toUpperCase();
const isActive = (p: PluggyInvestment) => p.status !== 'TOTAL_WITHDRAWAL' && Number(p.balance ?? p.amount ?? 0) > 0;

/** "NU FINANCEIRA S.A. - SOCIEDADE DE CRÉDITO..." → "Nu Financeira" */
function shortIssuer(issuer: string): string {
  const base = issuer.split(/\s+-\s+|\s+S\.?\s?A\.?(\s|$)|,/)[0]!.trim();
  return base
    .toLowerCase()
    .replace(/(^|\s)\p{L}/gu, (m) => m.toUpperCase())
    .slice(0, 60);
}

/** Nome legível de um grupo: "CDB Nu Financeira 100% CDI". */
export function groupedInvestmentName(p: PluggyInvestment): string {
  const parts = [p.subtype && !/^OTHER/i.test(p.subtype) ? p.subtype.replace(/_/g, ' ') : null];
  parts.push(p.issuer ? shortIssuer(p.issuer) : p.name.slice(0, 60));
  if (p.rate !== null && p.rate !== undefined && Number.isFinite(p.rate)) {
    const rate = String(Number(p.rate)).replace('.', ',');
    const rt = (p.rateType ?? '').toUpperCase();
    if (rt === 'CDI' || rt === 'SELIC') parts.push(`${rate}% ${rt}`);
    else if (rt.includes('IPCA')) parts.push(`IPCA + ${rate}%`);
    else if (rt.includes('PRE')) parts.push(`${rate}% a.a.`);
  }
  return parts.filter(Boolean).join(' ').slice(0, 140);
}

/**
 * Algumas instituições (ex.: caixinhas do Nubank) mandam cada depósito como uma aplicação
 * separada, todas com o mesmo nome. Aplicações iguais (tipo, emissor, indexador e taxa) viram
 * um único investimento com a soma dos saldos. Aplicações já importadas uma a uma entram no
 * grupo se ninguém mexeu nelas (só o aporte da importação, sem meta e sem notas editadas); as
 * demais continuam como estão. Um grupo já existente continua agrupado mesmo que sobre só uma.
 */
export async function groupInvestments(
  userId: string,
  itemId: string,
  list: PluggyInvestment[],
): Promise<GroupedInvestment[]> {
  const importedRows = list.length
    ? await db()
        .select({
          id: investments.id,
          external_id: investments.external_id,
          notes: investments.notes,
          goal_id: investments.goal_id,
          moves: sql<number>`(select count(*) from investment_movements m where m.investment_id = "investments"."id")::int`,
        })
        .from(investments)
        .where(and(eq(investments.user_id, userId), inArray(investments.external_id, list.map((p) => p.id))))
    : [];
  const untouched = new Map(
    importedRows
      .filter((r) => r.notes === IMPORT_NOTE && Number(r.moves) <= 1)
      .map((r) => [r.external_id, { id: r.id, goal_id: r.goal_id }]),
  );
  const imported = new Set(importedRows.filter((r) => !untouched.has(r.external_id)).map((r) => r.external_id));

  const buckets = new Map<string, PluggyInvestment[]>();
  for (const p of list) {
    if (imported.has(p.id)) continue;
    const id = GROUP_PREFIX + sha256(`${itemId}|${groupKey(p)}`).slice(0, 56);
    buckets.set(id, [...(buckets.get(id) ?? []), p]);
  }
  const groupIds = [...buckets.keys()];
  const existingGroups = groupIds.length
    ? new Set(
        (
          await db()
            .select({ external_id: investments.external_id })
            .from(investments)
            .where(and(eq(investments.user_id, userId), inArray(investments.external_id, groupIds)))
        ).map((r) => r.external_id),
      )
    : new Set<string | null>();

  const out: GroupedInvestment[] = list.filter((p) => imported.has(p.id));
  const merged: string[] = [];
  for (const [id, all] of buckets) {
    // A meta vai junto para o grupo; se as aplicações avulsas estão em metas diferentes,
    // elas continuam avulsas para não perder essa escolha.
    const goals = new Set(all.filter((m) => untouched.has(m.id)).map((m) => untouched.get(m.id)!.goal_id ?? null));
    const members = goals.size > 1 ? all.filter((m) => !untouched.has(m.id)) : all;
    if (goals.size > 1) out.push(...all.filter((m) => untouched.has(m.id)));
    if (!members.length) continue;
    if (members.length === 1 && !existingGroups.has(id)) {
      out.push(members[0]!);
      continue;
    }
    for (const m of members) if (untouched.has(m.id)) merged.push(untouched.get(m.id)!.id);
    const goal = goals.size === 1 ? [...goals][0]! : null;
    if (goal && existingGroups.has(id)) {
      await db()
        .update(investments)
        .set({ goal_id: goal, updated_at: new Date() })
        .where(and(eq(investments.user_id, userId), eq(investments.external_id, id), isNull(investments.goal_id)));
    }
    const active = members.filter(isActive);
    const sum = (f: (p: PluggyInvestment) => number) => Math.round(active.reduce((s, p) => s + f(p), 0) * 100) / 100;
    const first = members[0]!;
    const dates = active.map((p) => p.purchaseDate ?? p.date).filter((d): d is string => !!d).sort();
    out.push({
      ...first,
      id,
      name: groupedInvestmentName(first),
      balance: sum((p) => Math.max(0, Number(p.balance ?? p.amount ?? 0))),
      amount: null,
      amountOriginal: sum((p) => Math.max(0, Number(p.amountOriginal ?? p.amount ?? p.balance ?? 0))),
      quantity: null,
      code: null,
      purchaseDate: dates[0] ?? null,
      date: dates[0] ?? first.date ?? null,
      dueDate: null,
      status: active.length ? 'ACTIVE' : 'TOTAL_WITHDRAWAL',
      goalId: goal,
    });
  }
  // As aplicações avulsas que entraram num grupo saem da carteira (o grupo as substitui).
  if (merged.length) await db().delete(investments).where(inArray(investments.id, merged));
  return out;
}

/**
 * Grupo já importado: a diferença no total aplicado vira aporte (novo depósito) ou resgate;
 * o resto da variação é rendimento.
 */
async function syncGroupedValue(userId: string, row: typeof investments.$inferSelect, current: number, invested: number) {
  const oldInvested = Number(row.invested_amount);
  const delta = Math.round((invested - oldInvested) * 100) / 100;
  if (Math.abs(delta) < 0.01) {
    if (money(current) !== row.current_value) await setCurrentValue(db(), row, current, 'pluggy');
    return money(current) !== row.current_value;
  }
  await db().transaction(async (tx) => {
    if (delta > 0) {
      // valor da posição antiga = total de hoje − o que entrou agora
      await setCurrentValue(tx, row, Math.max(0, current - delta), 'pluggy');
      await addMovement(tx, userId, row.id, {
        type: 'contribution',
        date: todayBR(),
        amount: delta,
        notes: 'Novo depósito identificado via Open Finance',
      });
    } else {
      // resgate proporcional: antes do resgate a posição valia current × aplicado antigo / aplicado novo
      const before = invested > 0 ? Math.round(((current * oldInvested) / invested) * 100) / 100 : Number(row.current_value);
      const withdrawn = Math.round((before - current) * 100) / 100;
      await setCurrentValue(tx, row, before, 'pluggy');
      if (withdrawn >= 0.01) {
        const [fresh] = await tx.select().from(investments).where(eq(investments.id, row.id));
        await addMovement(tx, userId, row.id, {
          type: 'withdrawal',
          date: todayBR(),
          amount: Math.min(withdrawn, Number(fresh!.current_value)),
          notes: 'Resgate identificado via Open Finance',
        });
      }
    }
  });
  return true;
}

async function syncInvestment(userId: string, owner: InvestmentOwner, p: GroupedInvestment, summary: SyncSummary) {
  const current = Math.max(0, Number(p.balance ?? p.amount ?? 0));
  const invested = Math.max(0, Number(p.amountOriginal ?? p.amount ?? p.balance ?? 0));
  const [existing] = await db()
    .select()
    .from(investments)
    .where(and(eq(investments.user_id, userId), eq(investments.external_id, p.id)));

  if (existing) {
    // Importados antes de o banco estar vinculado: passam a apontar para ele.
    if (!existing.bank_id && owner.bankId) {
      await db()
        .update(investments)
        .set({ bank_id: owner.bankId, holder_id: existing.holder_id ?? owner.holderId, updated_at: new Date() })
        .where(eq(investments.id, existing.id));
    }
    if (p.status === 'TOTAL_WITHDRAWAL' || current === 0) {
      if (existing.active) {
        await db().update(investments).set({ active: false, updated_at: new Date() }).where(eq(investments.id, existing.id));
      }
      return;
    }
    if (p.id.startsWith(GROUP_PREFIX)) {
      if (await syncGroupedValue(userId, existing, current, invested)) summary.investments++;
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
  const applied = p.purchaseDate ?? p.date;
  const start = applied ? toBrazilDate(applied) : todayBR();
  const maturity = p.dueDate ? toBrazilDate(p.dueDate) : null;
  await db().transaction(async (tx) => {
    const [created] = await tx
      .insert(investments)
      .values({
        user_id: userId,
        holder_id: owner.holderId,
        bank_id: owner.bankId,
        name: p.name.slice(0, 140),
        type,
        institution_name: owner.bankId ? null : (owner.institution ?? p.issuer?.slice(0, 80) ?? null),
        invested_amount: '0',
        current_value: '0',
        start_date: start,
        maturity_date: maturity && maturity >= start ? maturity : null,
        indexer: mapIndexer(p.rateType),
        rate: p.rate !== null && p.rate !== undefined && Number.isFinite(p.rate) ? Number(p.rate).toFixed(4) : null,
        tax_exempt: taxExempt,
        ticker: p.code && /^[A-Za-z0-9.\-]{1,20}$/.test(p.code) ? p.code.toUpperCase() : null,
        notes: IMPORT_NOTE,
        external_id: p.id,
        goal_id: p.goalId ?? null,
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
