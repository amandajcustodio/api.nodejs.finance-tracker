/**
 * Modelagem do banco — FinanceFlow.
 *
 * Segue a modelagem definida para o projeto (Usuario, Banco, Categoria, Cartao,
 * Despesa, Despesa_Parcela, Receita, Receita_Parcela, Movimentacao_Bancaria) e
 * acrescenta tabelas de apoio para segurança e integrações:
 *   - sessao                 → refresh tokens (rotacionados, guardados só como hash)
 *   - integracao_pluggy      → credenciais do Meu Pluggy (segredo cifrado AES-256-GCM)
 *   - dispositivo_push       → inscrições Web Push / tokens FCM para notificações
 *   - notificacao_enviada    → evita notificar o mesmo vencimento duas vezes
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
export const categoriaTipo = pgEnum('categoria_tipo', ['RECEITA', 'DESPESA']);
export const lancamentoTipo = pgEnum('lancamento_tipo', ['UNICA', 'PARCELADA', 'FIXA']);
export const periodicidade = pgEnum('periodicidade', [
  'MENSAL',
  'BIMESTRAL',
  'TRIMESTRAL',
  'SEMESTRAL',
  'ANUAL',
]);
export const despesaParcelaStatus = pgEnum('despesa_parcela_status', ['PENDENTE', 'PAGA', 'CANCELADA']);
export const receitaParcelaStatus = pgEnum('receita_parcela_status', ['PENDENTE', 'RECEBIDA', 'CANCELADA']);
export const movimentacaoTipo = pgEnum('movimentacao_tipo', ['ENTRADA', 'SAIDA']);
export const movimentacaoOrigem = pgEnum('movimentacao_origem', ['MANUAL', 'PLUGGY']);
export const pushPlataforma = pgEnum('push_plataforma', ['WEB', 'ANDROID']);

const money = (name: string) => numeric(name, { precision: 14, scale: 2 });
const timestamps = {
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
};

// ─── Usuario ────────────────────────────────────────────────────────────────
export const usuario = pgTable(
  'usuario',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    nome: varchar('nome', { length: 120 }).notNull(),
    email: varchar('email', { length: 254 }).notNull(),
    senha: text('senha').notNull(), // hash Argon2id — nunca a senha em texto
    ativo: boolean('ativo').notNull().default(true),
    excluido_em: timestamp('excluido_em', { withTimezone: true }),
    tentativas_falhas: integer('tentativas_falhas').notNull().default(0),
    bloqueado_ate: timestamp('bloqueado_ate', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [uniqueIndex('usuario_email_uq').on(sql`lower(${t.email})`)],
);

export const sessao = pgTable(
  'sessao',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    usuario_id: uuid('usuario_id')
      .notNull()
      .references(() => usuario.id, { onDelete: 'cascade' }),
    token_hash: varchar('token_hash', { length: 64 }).notNull(),
    expira_em: timestamp('expira_em', { withTimezone: true }).notNull(),
    revogada_em: timestamp('revogada_em', { withTimezone: true }),
    user_agent: varchar('user_agent', { length: 300 }),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('sessao_token_uq').on(t.token_hash), index('sessao_usuario_idx').on(t.usuario_id)],
);

// ─── Banco ──────────────────────────────────────────────────────────────────
export const banco = pgTable(
  'banco',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    usuario_id: uuid('usuario_id')
      .notNull()
      .references(() => usuario.id, { onDelete: 'cascade' }),
    nome: varchar('nome', { length: 120 }).notNull(),
    saldo_inicial: money('saldo_inicial').notNull().default('0'),
    saldo_atual: money('saldo_atual').notNull().default('0'),
    ativo: boolean('ativo').notNull().default(true),
    pluggy_account_id: varchar('pluggy_account_id', { length: 64 }),
    ...timestamps,
  },
  (t) => [
    index('banco_usuario_idx').on(t.usuario_id),
    uniqueIndex('banco_pluggy_uq').on(t.usuario_id, t.pluggy_account_id),
  ],
);

// ─── Categoria ──────────────────────────────────────────────────────────────
export const categoria = pgTable(
  'categoria',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    usuario_id: uuid('usuario_id')
      .notNull()
      .references(() => usuario.id, { onDelete: 'cascade' }),
    nome: varchar('nome', { length: 80 }).notNull(),
    tipo: categoriaTipo('tipo').notNull(),
    ativo: boolean('ativo').notNull().default(true),
    ...timestamps,
  },
  (t) => [uniqueIndex('categoria_nome_uq').on(t.usuario_id, sql`lower(${t.nome})`, t.tipo)],
);

// ─── Cartao ─────────────────────────────────────────────────────────────────
export const cartao = pgTable(
  'cartao',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    usuario_id: uuid('usuario_id')
      .notNull()
      .references(() => usuario.id, { onDelete: 'cascade' }),
    banco_id: uuid('banco_id').references(() => banco.id, { onDelete: 'set null' }),
    nome: varchar('nome', { length: 80 }).notNull(),
    final: varchar('final', { length: 4 }), // apenas os 4 últimos dígitos
    limite: money('limite'),
    dia_fechamento: smallint('dia_fechamento'),
    dia_vencimento: smallint('dia_vencimento'),
    ativo: boolean('ativo').notNull().default(true),
    pluggy_account_id: varchar('pluggy_account_id', { length: 64 }),
    ...timestamps,
  },
  (t) => [
    index('cartao_usuario_idx').on(t.usuario_id),
    uniqueIndex('cartao_pluggy_uq').on(t.usuario_id, t.pluggy_account_id),
    check('cartao_dia_fechamento_ck', sql`${t.dia_fechamento} between 1 and 31`),
    check('cartao_dia_vencimento_ck', sql`${t.dia_vencimento} between 1 and 31`),
    check('cartao_final_ck', sql`${t.final} ~ '^[0-9]{4}$'`),
  ],
);

// ─── Despesa / Despesa_Parcela ──────────────────────────────────────────────
export const despesa = pgTable(
  'despesa',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    usuario_id: uuid('usuario_id')
      .notNull()
      .references(() => usuario.id, { onDelete: 'cascade' }),
    categoria_id: uuid('categoria_id')
      .notNull()
      .references(() => categoria.id, { onDelete: 'restrict' }),
    cartao_id: uuid('cartao_id').references(() => cartao.id, { onDelete: 'set null' }),
    nome: varchar('nome', { length: 140 }).notNull(),
    tipo: lancamentoTipo('tipo').notNull(),
    valor_total: money('valor_total').notNull(),
    qtd_parcelas: integer('qtd_parcelas').notNull().default(1),
    periodicidade: periodicidade('periodicidade'),
    observacoes: text('observacoes'),
    ativa: boolean('ativa').notNull().default(true),
    id_externo: varchar('id_externo', { length: 64 }), // transação importada (Pluggy)
    ...timestamps,
  },
  (t) => [
    index('despesa_usuario_idx').on(t.usuario_id),
    uniqueIndex('despesa_externo_uq').on(t.usuario_id, t.id_externo),
    check('despesa_valor_ck', sql`${t.valor_total} > 0`),
    check('despesa_qtd_ck', sql`${t.qtd_parcelas} between 1 and 480`),
  ],
);

export const despesaParcela = pgTable(
  'despesa_parcela',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    despesa_id: uuid('despesa_id')
      .notNull()
      .references(() => despesa.id, { onDelete: 'cascade' }),
    banco_id: uuid('banco_id').references(() => banco.id, { onDelete: 'set null' }),
    numero_parcela: integer('numero_parcela').notNull(),
    valor: money('valor').notNull(),
    data_vencimento: date('data_vencimento').notNull(),
    data_pagamento: date('data_pagamento'),
    status: despesaParcelaStatus('status').notNull().default('PENDENTE'),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('despesa_parcela_numero_uq').on(t.despesa_id, t.numero_parcela),
    index('despesa_parcela_venc_idx').on(t.status, t.data_vencimento),
    check('despesa_parcela_valor_ck', sql`${t.valor} >= 0`),
  ],
);

// ─── Receita / Receita_Parcela ──────────────────────────────────────────────
export const receita = pgTable(
  'receita',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    usuario_id: uuid('usuario_id')
      .notNull()
      .references(() => usuario.id, { onDelete: 'cascade' }),
    categoria_id: uuid('categoria_id')
      .notNull()
      .references(() => categoria.id, { onDelete: 'restrict' }),
    nome: varchar('nome', { length: 140 }).notNull(),
    tipo: lancamentoTipo('tipo').notNull(),
    valor_total: money('valor_total').notNull(),
    qtd_parcelas: integer('qtd_parcelas').notNull().default(1),
    periodicidade: periodicidade('periodicidade'),
    observacoes: text('observacoes'),
    ativa: boolean('ativa').notNull().default(true),
    ...timestamps,
  },
  (t) => [
    index('receita_usuario_idx').on(t.usuario_id),
    check('receita_valor_ck', sql`${t.valor_total} > 0`),
    check('receita_qtd_ck', sql`${t.qtd_parcelas} between 1 and 480`),
  ],
);

export const receitaParcela = pgTable(
  'receita_parcela',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    receita_id: uuid('receita_id')
      .notNull()
      .references(() => receita.id, { onDelete: 'cascade' }),
    banco_id: uuid('banco_id').references(() => banco.id, { onDelete: 'set null' }),
    numero_parcela: integer('numero_parcela').notNull(),
    valor: money('valor').notNull(),
    data_vencimento: date('data_vencimento').notNull(),
    data_pagamento: date('data_pagamento'),
    status: receitaParcelaStatus('status').notNull().default('PENDENTE'),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('receita_parcela_numero_uq').on(t.receita_id, t.numero_parcela),
    index('receita_parcela_venc_idx').on(t.status, t.data_vencimento),
    check('receita_parcela_valor_ck', sql`${t.valor} >= 0`),
  ],
);

// ─── Movimentacao_Bancaria ──────────────────────────────────────────────────
export const movimentacaoBancaria = pgTable(
  'movimentacao_bancaria',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    banco_id: uuid('banco_id')
      .notNull()
      .references(() => banco.id, { onDelete: 'cascade' }),
    despesa_parcela_id: uuid('despesa_parcela_id').references(() => despesaParcela.id, {
      onDelete: 'set null',
    }),
    receita_parcela_id: uuid('receita_parcela_id').references(() => receitaParcela.id, {
      onDelete: 'set null',
    }),
    tipo: movimentacaoTipo('tipo').notNull(),
    valor: money('valor').notNull(),
    data_movimentacao: timestamp('data_movimentacao', { withTimezone: true }).notNull(),
    descricao: varchar('descricao', { length: 300 }),
    origem: movimentacaoOrigem('origem').notNull().default('MANUAL'),
    id_externo: varchar('id_externo', { length: 64 }),
    ...timestamps,
  },
  (t) => [
    index('mov_banco_data_idx').on(t.banco_id, t.data_movimentacao),
    uniqueIndex('mov_externo_uq').on(t.banco_id, t.id_externo),
    check('mov_valor_ck', sql`${t.valor} > 0`),
    check(
      'mov_uma_parcela_ck',
      sql`${t.despesa_parcela_id} is null or ${t.receita_parcela_id} is null`,
    ),
  ],
);

// ─── Integração Meu Pluggy (Open Finance) ───────────────────────────────────
export const integracaoPluggy = pgTable(
  'integracao_pluggy',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    usuario_id: uuid('usuario_id')
      .notNull()
      .references(() => usuario.id, { onDelete: 'cascade' }),
    client_id: varchar('client_id', { length: 100 }).notNull(),
    client_secret_cifrado: text('client_secret_cifrado').notNull(),
    item_ids: jsonb('item_ids').$type<string[]>().notNull().default([]),
    consentimento_expira_em: timestamp('consentimento_expira_em', { withTimezone: true }),
    ultima_sincronizacao: timestamp('ultima_sincronizacao', { withTimezone: true }),
    ultimo_erro: varchar('ultimo_erro', { length: 300 }),
    ...timestamps,
  },
  (t) => [uniqueIndex('integracao_pluggy_usuario_uq').on(t.usuario_id)],
);

// ─── Notificações ───────────────────────────────────────────────────────────
export const dispositivoPush = pgTable(
  'dispositivo_push',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    usuario_id: uuid('usuario_id')
      .notNull()
      .references(() => usuario.id, { onDelete: 'cascade' }),
    plataforma: pushPlataforma('plataforma').notNull(),
    token: text('token').notNull(), // endpoint Web Push ou token FCM
    assinatura: jsonb('assinatura'), // PushSubscription completa (WEB)
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('dispositivo_token_uq').on(t.token), index('dispositivo_usuario_idx').on(t.usuario_id)],
);

export const notificacaoEnviada = pgTable(
  'notificacao_enviada',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    usuario_id: uuid('usuario_id')
      .notNull()
      .references(() => usuario.id, { onDelete: 'cascade' }),
    chave: varchar('chave', { length: 120 }).notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('notificacao_chave_uq').on(t.usuario_id, t.chave)],
);
