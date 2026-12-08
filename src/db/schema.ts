/**
 * Modelagem do banco — FinanceFlow.
 *
 * Tabelas principais: users, banks, categories, credit_cards, expenses,
 * expense_installments, incomes, income_installments, bank_transactions.
 * Tabelas de apoio para segurança e integrações:
 *   - sessions             → refresh tokens (rotacionados, guardados só como hash)
 *   - pluggy_integrations  → credenciais do Meu Pluggy (segredo cifrado AES-256-GCM)
 *   - push_devices         → inscrições Web Push / tokens FCM para notificações
 *   - sent_notifications   → evita notificar o mesmo vencimento duas vezes
 *
 * Os nomes de colunas e os valores dos enums são os mesmos usados no JSON da API
 * e nos modelos do frontend.
 */
import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';

// ─── Enums ──────────────────────────────────────────────────────────────────
export const categoryType = pgEnum('category_type', ['income', 'expense']);
export const entryType = pgEnum('entry_type', ['one_time', 'installment', 'fixed']);
export const frequency = pgEnum('frequency', ['monthly', 'bimonthly', 'quarterly', 'semiannually', 'annually']);
export const expenseInstallmentStatus = pgEnum('expense_installment_status', ['pending', 'paid', 'canceled']);
export const incomeInstallmentStatus = pgEnum('income_installment_status', ['pending', 'received', 'canceled']);
export const transactionType = pgEnum('transaction_type', ['income', 'expense']);
export const transactionSource = pgEnum('transaction_source', ['manual', 'pluggy']);
export const pushPlatform = pgEnum('push_platform', ['web', 'android']);

const money = (name: string) => numeric(name, { precision: 14, scale: 2 });
const timestamps = {
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
};

// ─── Users ──────────────────────────────────────────────────────────────────
export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: varchar('name', { length: 120 }).notNull(),
    email: varchar('email', { length: 254 }).notNull(),
    password_hash: text('password_hash').notNull(), // hash Argon2id — nunca a senha em texto
    active: boolean('active').notNull().default(true),
    deleted_at: timestamp('deleted_at', { withTimezone: true }),
    failed_attempts: integer('failed_attempts').notNull().default(0),
    locked_until: timestamp('locked_until', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [uniqueIndex('users_email_uq').on(sql`lower(${t.email})`)],
);

export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    user_id: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    token_hash: varchar('token_hash', { length: 64 }).notNull(),
    expires_at: timestamp('expires_at', { withTimezone: true }).notNull(),
    revoked_at: timestamp('revoked_at', { withTimezone: true }),
    user_agent: varchar('user_agent', { length: 300 }),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('sessions_token_uq').on(t.token_hash), index('sessions_user_idx').on(t.user_id)],
);

// ─── Banks ──────────────────────────────────────────────────────────────────
export const banks = pgTable(
  'banks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    user_id: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 120 }).notNull(),
    initial_balance: money('initial_balance').notNull().default('0'),
    current_balance: money('current_balance').notNull().default('0'),
    active: boolean('active').notNull().default(true),
    pluggy_account_id: varchar('pluggy_account_id', { length: 64 }),
    ...timestamps,
  },
  (t) => [
    index('banks_user_idx').on(t.user_id),
    uniqueIndex('banks_pluggy_uq').on(t.user_id, t.pluggy_account_id),
  ],
);

// ─── Categories ─────────────────────────────────────────────────────────────
export const categories = pgTable(
  'categories',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    user_id: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 80 }).notNull(),
    type: categoryType('type').notNull(),
    active: boolean('active').notNull().default(true),
    ...timestamps,
  },
  (t) => [uniqueIndex('categories_name_uq').on(t.user_id, sql`lower(${t.name})`, t.type)],
);

// ─── Credit cards ───────────────────────────────────────────────────────────
export const creditCards = pgTable(
  'credit_cards',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    user_id: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    bank_id: uuid('bank_id').references(() => banks.id, { onDelete: 'set null' }),
    nickname: varchar('nickname', { length: 80 }).notNull(),
    last_digits: varchar('last_digits', { length: 4 }), // apenas os 4 últimos dígitos
    credit_limit: money('credit_limit'),
    closing_day: smallint('closing_day'),
    due_day: smallint('due_day'),
    active: boolean('active').notNull().default(true),
    pluggy_account_id: varchar('pluggy_account_id', { length: 64 }),
    ...timestamps,
  },
  (t) => [
    index('credit_cards_user_idx').on(t.user_id),
    uniqueIndex('credit_cards_pluggy_uq').on(t.user_id, t.pluggy_account_id),
    check('credit_cards_closing_day_ck', sql`${t.closing_day} between 1 and 31`),
    check('credit_cards_due_day_ck', sql`${t.due_day} between 1 and 31`),
    check('credit_cards_last_digits_ck', sql`${t.last_digits} ~ '^[0-9]{4}$'`),
  ],
);

// ─── Expenses / Expense installments ────────────────────────────────────────
export const expenses = pgTable(
  'expenses',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    user_id: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    category_id: uuid('category_id')
      .notNull()
      .references(() => categories.id, { onDelete: 'restrict' }),
    credit_card_id: uuid('credit_card_id').references(() => creditCards.id, { onDelete: 'set null' }),
    name: varchar('name', { length: 140 }).notNull(),
    type: entryType('type').notNull(),
    total_amount: money('total_amount').notNull(),
    installment_count: integer('installment_count').notNull().default(1),
    frequency: frequency('frequency'),
    notes: text('notes'),
    active: boolean('active').notNull().default(true),
    external_id: varchar('external_id', { length: 64 }), // transação importada (Pluggy)
    ...timestamps,
  },
  (t) => [
    index('expenses_user_idx').on(t.user_id),
    uniqueIndex('expenses_external_uq').on(t.user_id, t.external_id),
    check('expenses_amount_ck', sql`${t.total_amount} > 0`),
    check('expenses_count_ck', sql`${t.installment_count} between 1 and 480`),
  ],
);

export const expenseInstallments = pgTable(
  'expense_installments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    expense_id: uuid('expense_id')
      .notNull()
      .references(() => expenses.id, { onDelete: 'cascade' }),
    bank_id: uuid('bank_id').references(() => banks.id, { onDelete: 'set null' }),
    installment_number: integer('installment_number').notNull(),
    amount: money('amount').notNull(),
    due_date: date('due_date').notNull(),
    payment_date: date('payment_date'),
    status: expenseInstallmentStatus('status').notNull().default('pending'),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('expense_installments_number_uq').on(t.expense_id, t.installment_number),
    index('expense_installments_due_idx').on(t.status, t.due_date),
    check('expense_installments_amount_ck', sql`${t.amount} >= 0`),
  ],
);

// ─── Incomes / Income installments ──────────────────────────────────────────
export const incomes = pgTable(
  'incomes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    user_id: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    category_id: uuid('category_id')
      .notNull()
      .references(() => categories.id, { onDelete: 'restrict' }),
    name: varchar('name', { length: 140 }).notNull(),
    type: entryType('type').notNull(),
    total_amount: money('total_amount').notNull(),
    installment_count: integer('installment_count').notNull().default(1),
    frequency: frequency('frequency'),
    notes: text('notes'),
    active: boolean('active').notNull().default(true),
    ...timestamps,
  },
  (t) => [
    index('incomes_user_idx').on(t.user_id),
    check('incomes_amount_ck', sql`${t.total_amount} > 0`),
    check('incomes_count_ck', sql`${t.installment_count} between 1 and 480`),
  ],
);

export const incomeInstallments = pgTable(
  'income_installments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    income_id: uuid('income_id')
      .notNull()
      .references(() => incomes.id, { onDelete: 'cascade' }),
    bank_id: uuid('bank_id').references(() => banks.id, { onDelete: 'set null' }),
    installment_number: integer('installment_number').notNull(),
    amount: money('amount').notNull(),
    due_date: date('due_date').notNull(),
    payment_date: date('payment_date'),
    status: incomeInstallmentStatus('status').notNull().default('pending'),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('income_installments_number_uq').on(t.income_id, t.installment_number),
    index('income_installments_due_idx').on(t.status, t.due_date),
    check('income_installments_amount_ck', sql`${t.amount} >= 0`),
  ],
);

// ─── Bank transactions ──────────────────────────────────────────────────────
export const bankTransactions = pgTable(
  'bank_transactions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    bank_id: uuid('bank_id')
      .notNull()
      .references(() => banks.id, { onDelete: 'cascade' }),
    expense_installment_id: uuid('expense_installment_id').references(() => expenseInstallments.id, {
      onDelete: 'set null',
    }),
    income_installment_id: uuid('income_installment_id').references(() => incomeInstallments.id, {
      onDelete: 'set null',
    }),
    type: transactionType('type').notNull(),
    amount: money('amount').notNull(),
    transaction_date: timestamp('transaction_date', { withTimezone: true }).notNull(),
    description: varchar('description', { length: 300 }),
    source: transactionSource('source').notNull().default('manual'),
    external_id: varchar('external_id', { length: 64 }),
    ...timestamps,
  },
  (t) => [
    index('bank_transactions_bank_date_idx').on(t.bank_id, t.transaction_date),
    uniqueIndex('bank_transactions_external_uq').on(t.bank_id, t.external_id),
    check('bank_transactions_amount_ck', sql`${t.amount} > 0`),
    check(
      'bank_transactions_single_installment_ck',
      sql`${t.expense_installment_id} is null or ${t.income_installment_id} is null`,
    ),
  ],
);

// ─── Integração Meu Pluggy (Open Finance) ───────────────────────────────────
export const pluggyIntegrations = pgTable(
  'pluggy_integrations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    user_id: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    client_id: varchar('client_id', { length: 100 }).notNull(),
    client_secret_encrypted: text('client_secret_encrypted').notNull(),
    item_ids: jsonb('item_ids').$type<string[]>().notNull().default([]),
    consent_expires_at: timestamp('consent_expires_at', { withTimezone: true }),
    last_sync_at: timestamp('last_sync_at', { withTimezone: true }),
    last_error: varchar('last_error', { length: 300 }),
    ...timestamps,
  },
  (t) => [uniqueIndex('pluggy_integrations_user_uq').on(t.user_id)],
);

// ─── Notificações ───────────────────────────────────────────────────────────
export const pushDevices = pgTable(
  'push_devices',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    user_id: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    platform: pushPlatform('platform').notNull(),
    token: text('token').notNull(), // endpoint Web Push ou token FCM
    subscription: jsonb('subscription'), // PushSubscription completa (web)
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('push_devices_token_uq').on(t.token), index('push_devices_user_idx').on(t.user_id)],
);

export const sentNotifications = pgTable(
  'sent_notifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    user_id: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    key: varchar('key', { length: 120 }).notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('sent_notifications_key_uq').on(t.user_id, t.key)],
);
