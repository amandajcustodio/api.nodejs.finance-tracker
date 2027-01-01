/**
 * Modelagem do banco — Finance Tracker.
 *
 * Tabelas principais: users, banks, categories, credit_cards, expenses,
 * expense_installments, incomes, income_installments, bank_transactions, investments.
 * Planejamento: holders (titulares: quem é dono de cada conta), events (gastos futuros
 * agrupados) e investment_goals (metas, com ou sem investimentos vinculados).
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
export const investmentType = pgEnum('investment_type', [
  'fixed_income', // CDB, LCI, LCA, debêntures
  'treasury', // Tesouro Direto
  'stocks', // ações e ETFs
  'reits', // fundos imobiliários (FIIs)
  'funds', // fundos de investimento
  'crypto',
  'pension', // previdência privada
  'savings', // poupança
  'other',
]);
export const investmentIndexer = pgEnum('investment_indexer', ['cdi', 'selic', 'ipca', 'prefixed']);
export const investmentLiquidity = pgEnum('investment_liquidity', ['daily', 'd_plus', 'at_maturity']);
export const investmentRisk = pgEnum('investment_risk', ['low', 'medium', 'high']);
export const investmentMovementType = pgEnum('investment_movement_type', ['contribution', 'withdrawal', 'income']);
export const valuationSource = pgEnum('valuation_source', ['manual', 'movement', 'quote', 'pluggy']);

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

// ─── Holders (titulares) ────────────────────────────────────────────────────
/** Pessoas que dividem o app (ex.: o casal). holder_id nulo nos registros = conjunto. */
export const holders = pgTable(
  'holders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    user_id: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 60 }).notNull(),
    /** Salário mensal esperado (substitui a estimativa pelo histórico). Nulo = estimar. */
    monthly_salary: money('monthly_salary'),
    /** Recebe 13º: a previsão soma meio salário em novembro e em dezembro. */
    receives_13th: boolean('receives_13th').notNull().default(true),
    ...timestamps,
  },
  (t) => [uniqueIndex('holders_name_uq').on(t.user_id, sql`lower(${t.name})`)],
);

const holderId = () => uuid('holder_id').references(() => holders.id, { onDelete: 'set null' });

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
    holder_id: holderId(),
    pluggy_account_id: varchar('pluggy_account_id', { length: 64 }),
    pluggy_integration_id: uuid('pluggy_integration_id').references(() => pluggyIntegrations.id, {
      onDelete: 'set null',
    }),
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
    holder_id: holderId(),
    pluggy_account_id: varchar('pluggy_account_id', { length: 64 }),
    pluggy_integration_id: uuid('pluggy_integration_id').references(() => pluggyIntegrations.id, {
      onDelete: 'set null',
    }),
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
    holder_id: holderId(),
    event_id: uuid('event_id').references(() => events.id, { onDelete: 'set null' }),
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
    index('expenses_event_idx').on(t.event_id),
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
    holder_id: holderId(),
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
    index('incomes_user_idx').on(t.user_id),
    uniqueIndex('incomes_external_uq').on(t.user_id, t.external_id),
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
    investment_movement_id: uuid('investment_movement_id').references(() => investmentMovements.id, {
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

// ─── Investments ────────────────────────────────────────────────────────────
/**
 * Metas (ex.: reserva de emergência, casamento). O progresso soma o valor atual dos
 * investimentos vinculados e o `saved_amount` (dinheiro guardado fora de investimentos).
 * `monthly_contribution` e `expected_rate` alimentam a previsão de quando a meta é atingida.
 */
export const investmentGoals = pgTable(
  'investment_goals',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    user_id: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 80 }).notNull(),
    target_amount: money('target_amount').notNull(),
    target_date: date('target_date'),
    saved_amount: money('saved_amount').notNull().default('0'),
    monthly_contribution: money('monthly_contribution'),
    expected_rate: numeric('expected_rate', { precision: 6, scale: 2 }), // % ao ano
    active: boolean('active').notNull().default(true),
    ...timestamps,
  },
  (t) => [
    index('investment_goals_user_idx').on(t.user_id),
    check('investment_goals_amount_ck', sql`${t.target_amount} > 0`),
    check('investment_goals_saved_ck', sql`${t.saved_amount} >= 0`),
    check('investment_goals_monthly_ck', sql`${t.monthly_contribution} is null or ${t.monthly_contribution} >= 0`),
    check('investment_goals_rate_ck', sql`${t.expected_rate} is null or ${t.expected_rate} between 0 and 100`),
  ],
);

/** Eventos com gastos futuros (viagem, festa…). Os gastos são despesas com event_id. */
export const events = pgTable(
  'events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    user_id: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 120 }).notNull(),
    date: date('date').notNull(),
    budget: money('budget'), // orçamento total planejado (opcional)
    notes: text('notes'),
    active: boolean('active').notNull().default(true),
    ...timestamps,
  },
  (t) => [index('events_user_idx').on(t.user_id), check('events_budget_ck', sql`${t.budget} is null or ${t.budget} > 0`)],
);

/**
 * Aplicações. `invested_amount` (custo) e `current_value` são mantidos pelo servidor a partir
 * dos movimentos e das atualizações de valor — nunca calculados pelo cliente.
 * O vínculo com banco é opcional: `bank_id` aponta um banco cadastrado e `institution_name`
 * guarda onde está quando não é um banco (corretora, exchange, carteira própria).
 */
export const investments = pgTable(
  'investments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    user_id: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    bank_id: uuid('bank_id').references(() => banks.id, { onDelete: 'set null' }),
    institution_name: varchar('institution_name', { length: 80 }),
    holder_id: holderId(),
    goal_id: uuid('goal_id').references(() => investmentGoals.id, { onDelete: 'set null' }),
    name: varchar('name', { length: 140 }).notNull(),
    type: investmentType('type').notNull(),
    invested_amount: money('invested_amount').notNull(),
    current_value: money('current_value').notNull(),
    total_income: money('total_income').notNull().default('0'), // proventos recebidos
    start_date: date('start_date').notNull(),
    maturity_date: date('maturity_date'),
    indexer: investmentIndexer('indexer'),
    rate: numeric('rate', { precision: 8, scale: 4 }), // 110 (% do CDI), 6.5 (IPCA + 6,5%), 12 (prefixado)
    liquidity: investmentLiquidity('liquidity'),
    liquidity_days: smallint('liquidity_days'), // D+N quando liquidity = 'd_plus'
    risk: investmentRisk('risk'),
    tax_exempt: boolean('tax_exempt').notNull().default(false), // LCI, LCA, CRI, CRA…
    ticker: varchar('ticker', { length: 20 }),
    quantity: numeric('quantity', { precision: 24, scale: 8 }),
    auto_quote: boolean('auto_quote').notNull().default(false),
    last_quote_at: timestamp('last_quote_at', { withTimezone: true }),
    notes: text('notes'),
    active: boolean('active').notNull().default(true),
    external_id: varchar('external_id', { length: 64 }), // investimento importado (Pluggy)
    ...timestamps,
  },
  (t) => [
    index('investments_user_idx').on(t.user_id),
    uniqueIndex('investments_external_uq').on(t.user_id, t.external_id),
    check('investments_invested_ck', sql`${t.invested_amount} >= 0`),
    check('investments_current_ck', sql`${t.current_value} >= 0`),
    check('investments_maturity_ck', sql`${t.maturity_date} is null or ${t.maturity_date} >= ${t.start_date}`),
    check('investments_quantity_ck', sql`${t.quantity} is null or ${t.quantity} >= 0`),
    check('investments_liquidity_days_ck', sql`${t.liquidity_days} is null or ${t.liquidity_days} between 0 and 3650`),
  ],
);

/**
 * Aportes, resgates e proventos. `cost_delta` e `value_delta` guardam exatamente o que o
 * movimento alterou no investimento, para que excluí-lo desfaça a mesma quantia.
 */
export const investmentMovements = pgTable(
  'investment_movements',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    investment_id: uuid('investment_id')
      .notNull()
      .references(() => investments.id, { onDelete: 'cascade' }),
    bank_id: uuid('bank_id').references(() => banks.id, { onDelete: 'set null' }),
    type: investmentMovementType('type').notNull(),
    date: date('date').notNull(),
    amount: money('amount').notNull(),
    quantity: numeric('quantity', { precision: 24, scale: 8 }),
    cost_delta: money('cost_delta').notNull().default('0'),
    value_delta: money('value_delta').notNull().default('0'),
    notes: varchar('notes', { length: 300 }),
    ...timestamps,
  },
  (t) => [
    index('investment_movements_inv_idx').on(t.investment_id, t.date),
    check('investment_movements_amount_ck', sql`${t.amount} > 0`),
  ],
);

/** Histórico do valor (um ponto por dia) para o gráfico de evolução. */
export const investmentValuations = pgTable(
  'investment_valuations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    investment_id: uuid('investment_id')
      .notNull()
      .references(() => investments.id, { onDelete: 'cascade' }),
    date: date('date').notNull(),
    value: money('value').notNull(),
    invested: money('invested').notNull(),
    source: valuationSource('source').notNull().default('manual'),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('investment_valuations_day_uq').on(t.investment_id, t.date)],
);

/** Alocação ideal da carteira: percentual desejado por tipo. */
export const investmentTargets = pgTable(
  'investment_targets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    user_id: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    type: investmentType('type').notNull(),
    percent: numeric('percent', { precision: 5, scale: 2 }).notNull(),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('investment_targets_type_uq').on(t.user_id, t.type),
    check('investment_targets_percent_ck', sql`${t.percent} between 0 and 100`),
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
    name: varchar('name', { length: 60 }).notNull().default('Principal'),
    holder_id: holderId(),
    client_id: varchar('client_id', { length: 100 }).notNull(),
    client_secret_encrypted: text('client_secret_encrypted').notNull(),
    item_ids: jsonb('item_ids').$type<string[]>().notNull().default([]),
    consent_expires_at: timestamp('consent_expires_at', { withTimezone: true }),
    last_sync_at: timestamp('last_sync_at', { withTimezone: true }),
    last_error: varchar('last_error', { length: 300 }),
    ...timestamps,
  },
  (t) => [
    index('pluggy_integrations_user_idx').on(t.user_id),
    uniqueIndex('pluggy_integrations_client_uq').on(t.user_id, t.client_id),
  ],
);

/** Corretora Binance (chave de API somente leitura). Os saldos viram investimentos do tipo cripto. */
export const binanceIntegrations = pgTable(
  'binance_integrations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    user_id: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 60 }).notNull().default('Binance'),
    holder_id: holderId(),
    api_key_last4: varchar('api_key_last4', { length: 4 }).notNull(),
    api_key_hash: varchar('api_key_hash', { length: 64 }).notNull(),
    api_key_encrypted: text('api_key_encrypted').notNull(),
    api_secret_encrypted: text('api_secret_encrypted').notNull(),
    last_sync_at: timestamp('last_sync_at', { withTimezone: true }),
    last_error: varchar('last_error', { length: 300 }),
    ...timestamps,
  },
  (t) => [
    index('binance_integrations_user_idx').on(t.user_id),
    uniqueIndex('binance_integrations_key_uq').on(t.user_id, t.api_key_hash),
  ],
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
