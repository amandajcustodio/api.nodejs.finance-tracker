/**
 * Converte linhas do banco para os DTOs que o frontend Angular usa
 * (src/app/core/models). Os nomes já coincidem; aqui só se ajustam tipos
 * (numeric → number, Date → ISO string) e alguns campos derivados.
 */
import type * as s from '../db/schema.js';

type Row<T extends { $inferSelect: unknown }> = T['$inferSelect'];

const iso = (d: Date | string | null) => (d === null ? null : new Date(d).toISOString());
const num = (v: string | null) => (v === null ? null : Number(v));

export const toUser = (u: Row<typeof s.users>) => ({
  id: u.id,
  created_at: iso(u.created_at)!,
  updated_at: iso(u.updated_at)!,
  deleted_at: iso(u.deleted_at),
  name: u.name,
  email: u.email,
  status: u.deleted_at ? 'deleted' : u.active ? 'active' : 'inactive',
});

export const toBank = (b: Row<typeof s.banks>) => ({
  id: b.id,
  user_id: b.user_id,
  created_at: iso(b.created_at)!,
  updated_at: iso(b.updated_at)!,
  name: b.name,
  initial_balance: Number(b.initial_balance),
  current_balance: Number(b.current_balance),
  active: b.active,
  pluggy_account_id: b.pluggy_account_id,
  pluggy_integration_id: b.pluggy_integration_id,
  holder_id: b.holder_id,
});

export const toCategory = (c: Row<typeof s.categories>) => ({
  id: c.id,
  user_id: c.user_id,
  created_at: iso(c.created_at)!,
  updated_at: iso(c.updated_at)!,
  name: c.name,
  type: c.type,
  active: c.active,
});

export const toCard = (c: Row<typeof s.creditCards>) => ({
  id: c.id,
  user_id: c.user_id,
  bank_id: c.bank_id,
  created_at: iso(c.created_at)!,
  updated_at: iso(c.updated_at)!,
  active: c.active,
  number: c.last_digits === null ? null : Number(c.last_digits),
  nickname: c.nickname,
  limit: num(c.credit_limit),
  closing_day: c.closing_day,
  due_day: c.due_day,
  pluggy_account_id: c.pluggy_account_id,
  pluggy_integration_id: c.pluggy_integration_id,
  holder_id: c.holder_id,
});

export const toExpense = (e: Row<typeof s.expenses>) => ({
  id: e.id,
  user_id: e.user_id,
  category_id: e.category_id,
  credit_card_id: e.credit_card_id,
  holder_id: e.holder_id,
  event_id: e.event_id,
  created_at: iso(e.created_at)!,
  updated_at: iso(e.updated_at)!,
  name: e.name,
  type: e.type,
  total_amount: Number(e.total_amount),
  installment_count: e.installment_count,
  frequency: e.frequency,
  notes: e.notes,
  active: e.active,
  imported: e.external_id !== null,
});

export const toIncome = (i: Row<typeof s.incomes>) => ({
  id: i.id,
  user_id: i.user_id,
  category_id: i.category_id,
  holder_id: i.holder_id,
  created_at: iso(i.created_at)!,
  updated_at: iso(i.updated_at)!,
  name: i.name,
  type: i.type,
  total_amount: Number(i.total_amount),
  installment_count: i.installment_count,
  frequency: i.frequency,
  notes: i.notes,
  active: i.active,
  imported: i.external_id !== null,
});

export const toExpenseInstallment = (p: Row<typeof s.expenseInstallments>) => ({
  id: p.id,
  expense_id: p.expense_id,
  bank_id: p.bank_id,
  created_at: iso(p.created_at)!,
  updated_at: iso(p.updated_at)!,
  installment_number: p.installment_number,
  amount: Number(p.amount),
  due_date: p.due_date,
  payment_date: p.payment_date,
  status: p.status,
});

export const toIncomeInstallment = (p: Row<typeof s.incomeInstallments>) => ({
  id: p.id,
  income_id: p.income_id,
  bank_id: p.bank_id,
  created_at: iso(p.created_at)!,
  updated_at: iso(p.updated_at)!,
  installment_number: p.installment_number,
  amount: Number(p.amount),
  due_date: p.due_date,
  payment_date: p.payment_date,
  status: p.status,
});

export const toInvestment = (i: Row<typeof s.investments>) => ({
  id: i.id,
  user_id: i.user_id,
  bank_id: i.bank_id,
  institution_name: i.institution_name,
  goal_id: i.goal_id,
  holder_id: i.holder_id,
  created_at: iso(i.created_at)!,
  updated_at: iso(i.updated_at)!,
  name: i.name,
  type: i.type,
  invested_amount: Number(i.invested_amount),
  current_value: Number(i.current_value),
  total_income: Number(i.total_income),
  start_date: i.start_date,
  maturity_date: i.maturity_date,
  indexer: i.indexer,
  rate: num(i.rate),
  liquidity: i.liquidity,
  liquidity_days: i.liquidity_days,
  risk: i.risk,
  tax_exempt: i.tax_exempt,
  ticker: i.ticker,
  quantity: num(i.quantity),
  auto_quote: i.auto_quote,
  last_quote_at: iso(i.last_quote_at),
  notes: i.notes,
  active: i.active,
  imported: i.external_id !== null,
});

export const toInvestmentMovement = (m: Row<typeof s.investmentMovements>) => ({
  id: m.id,
  investment_id: m.investment_id,
  bank_id: m.bank_id,
  created_at: iso(m.created_at)!,
  updated_at: iso(m.updated_at)!,
  type: m.type,
  date: m.date,
  amount: Number(m.amount),
  quantity: num(m.quantity),
  notes: m.notes,
});

export const toValuation = (v: Row<typeof s.investmentValuations>) => ({
  id: v.id,
  investment_id: v.investment_id,
  date: v.date,
  value: Number(v.value),
  invested: Number(v.invested),
  source: v.source,
});

export const toGoal = (g: Row<typeof s.investmentGoals>) => ({
  id: g.id,
  user_id: g.user_id,
  created_at: iso(g.created_at)!,
  updated_at: iso(g.updated_at)!,
  name: g.name,
  target_amount: Number(g.target_amount),
  target_date: g.target_date,
  saved_amount: Number(g.saved_amount),
  monthly_contribution: num(g.monthly_contribution),
  expected_rate: num(g.expected_rate),
  active: g.active,
});

export const toTarget = (t: Row<typeof s.investmentTargets>) => ({
  type: t.type,
  percent: Number(t.percent),
});

export const toTransaction = (t: Row<typeof s.bankTransactions>) => ({
  id: t.id,
  bank_id: t.bank_id,
  expense_installment_id: t.expense_installment_id,
  income_installment_id: t.income_installment_id,
  investment_movement_id: t.investment_movement_id,
  created_at: iso(t.created_at)!,
  updated_at: iso(t.updated_at)!,
  type: t.type,
  amount: Number(t.amount),
  transaction_date: iso(t.transaction_date)!,
  description: t.description,
  source: t.source,
});

export const toHolder = (h: Row<typeof s.holders>) => ({
  id: h.id,
  user_id: h.user_id,
  created_at: iso(h.created_at)!,
  updated_at: iso(h.updated_at)!,
  name: h.name,
  monthly_salary: h.monthly_salary === null ? null : Number(h.monthly_salary),
  receives_13th: h.receives_13th,
});

export const toEvent = (e: Row<typeof s.events>) => ({
  id: e.id,
  user_id: e.user_id,
  created_at: iso(e.created_at)!,
  updated_at: iso(e.updated_at)!,
  name: e.name,
  date: e.date,
  budget: num(e.budget),
  notes: e.notes,
  active: e.active,
});

/** Estado de uma integração Pluggy — nunca inclui o client secret. */
export const toPluggyIntegration = (p: Row<typeof s.pluggyIntegrations>) => ({
  id: p.id,
  name: p.name,
  holder_id: p.holder_id,
  client_id: p.client_id,
  item_ids: p.item_ids,
  consent_expires_at: iso(p.consent_expires_at),
  last_sync_at: iso(p.last_sync_at),
  last_error: p.last_error,
});

/** Nunca expõe a chave nem o secret: só os 4 últimos caracteres da chave. */
export const toBinanceIntegration = (b: Row<typeof s.binanceIntegrations>) => ({
  id: b.id,
  name: b.name,
  holder_id: b.holder_id,
  api_key_last4: b.api_key_last4,
  last_sync_at: iso(b.last_sync_at),
  last_error: b.last_error,
});
