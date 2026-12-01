/**
 * Converte linhas do banco (nomes em português, enums em MAIÚSCULAS) para os
 * DTOs que o frontend Angular já usa (src/app/core/models), e vice-versa.
 */
import type * as s from '../db/schema.js';
import type { Periodicidade, TipoLancamento } from './finance.js';

type Row<T extends { $inferSelect: unknown }> = T['$inferSelect'];

const iso = (d: Date | string | null) => (d === null ? null : new Date(d).toISOString());
const num = (v: string | null) => (v === null ? null : Number(v));

// ─── enums ──────────────────────────────────────────────────────────────────
export const TIPO_LANC = { one_time: 'UNICA', installment: 'PARCELADA', fixed: 'FIXA' } as const;
export const TIPO_LANC_REV: Record<TipoLancamento, keyof typeof TIPO_LANC> = {
  UNICA: 'one_time',
  PARCELADA: 'installment',
  FIXA: 'fixed',
};
export const PERIOD = {
  monthly: 'MENSAL',
  bimonthly: 'BIMESTRAL',
  quarterly: 'TRIMESTRAL',
  semiannually: 'SEMESTRAL',
  annually: 'ANUAL',
} as const;
export const PERIOD_REV: Record<Periodicidade, keyof typeof PERIOD> = {
  MENSAL: 'monthly',
  BIMESTRAL: 'bimonthly',
  TRIMESTRAL: 'quarterly',
  SEMESTRAL: 'semiannually',
  ANUAL: 'annually',
};
export const CAT_TIPO = { expense: 'DESPESA', income: 'RECEITA' } as const;
export const DESP_STATUS = { pending: 'PENDENTE', paid: 'PAGA', canceled: 'CANCELADA' } as const;
export const REC_STATUS = { pending: 'PENDENTE', received: 'RECEBIDA', canceled: 'CANCELADA' } as const;
const rev = <T extends Record<string, string>>(o: T) =>
  Object.fromEntries(Object.entries(o).map(([k, v]) => [v, k])) as { [K in keyof T as T[K]]: K };

// ─── entidades ──────────────────────────────────────────────────────────────
export const toUser = (u: Row<typeof s.usuario>) => ({
  id: u.id,
  created_at: iso(u.created_at)!,
  updated_at: iso(u.updated_at)!,
  deleted_at: iso(u.excluido_em),
  name: u.nome,
  email: u.email,
  status: u.excluido_em ? 'deleted' : u.ativo ? 'active' : 'inactive',
});

export const toBank = (b: Row<typeof s.banco>) => ({
  id: b.id,
  user_id: b.usuario_id,
  created_at: iso(b.created_at)!,
  updated_at: iso(b.updated_at)!,
  name: b.nome,
  initial_balance: Number(b.saldo_inicial),
  current_balance: Number(b.saldo_atual),
  active: b.ativo,
  pluggy_account_id: b.pluggy_account_id,
});

export const toCategory = (c: Row<typeof s.categoria>) => ({
  id: c.id,
  user_id: c.usuario_id,
  created_at: iso(c.created_at)!,
  updated_at: iso(c.updated_at)!,
  name: c.nome,
  type: rev(CAT_TIPO)[c.tipo],
  active: c.ativo,
});

export const toCard = (c: Row<typeof s.cartao>) => ({
  id: c.id,
  user_id: c.usuario_id,
  bank_id: c.banco_id,
  created_at: iso(c.created_at)!,
  updated_at: iso(c.updated_at)!,
  active: c.ativo,
  number: c.final === null ? null : Number(c.final),
  nickname: c.nome,
  limit: num(c.limite),
  closing_day: c.dia_fechamento,
  due_day: c.dia_vencimento,
  pluggy_account_id: c.pluggy_account_id,
});

export const toExpense = (d: Row<typeof s.despesa>) => ({
  id: d.id,
  user_id: d.usuario_id,
  category_id: d.categoria_id,
  credit_card_id: d.cartao_id,
  created_at: iso(d.created_at)!,
  updated_at: iso(d.updated_at)!,
  name: d.nome,
  type: TIPO_LANC_REV[d.tipo],
  total_amount: Number(d.valor_total),
  installment_count: d.qtd_parcelas,
  frequency: d.periodicidade ? PERIOD_REV[d.periodicidade] : null,
  notes: d.observacoes,
  active: d.ativa,
  imported: d.id_externo !== null,
});

export const toIncome = (r: Row<typeof s.receita>) => ({
  id: r.id,
  user_id: r.usuario_id,
  category_id: r.categoria_id,
  created_at: iso(r.created_at)!,
  updated_at: iso(r.updated_at)!,
  name: r.nome,
  type: TIPO_LANC_REV[r.tipo],
  total_amount: Number(r.valor_total),
  installment_count: r.qtd_parcelas,
  frequency: r.periodicidade ? PERIOD_REV[r.periodicidade] : null,
  notes: r.observacoes,
  active: r.ativa,
});

export const toExpenseInstallment = (p: Row<typeof s.despesaParcela>) => ({
  id: p.id,
  expense_id: p.despesa_id,
  bank_id: p.banco_id,
  created_at: iso(p.created_at)!,
  updated_at: iso(p.updated_at)!,
  installment_number: p.numero_parcela,
  amount: Number(p.valor),
  due_date: p.data_vencimento,
  payment_date: p.data_pagamento,
  status: rev(DESP_STATUS)[p.status],
});

export const toIncomeInstallment = (p: Row<typeof s.receitaParcela>) => ({
  id: p.id,
  income_id: p.receita_id,
  bank_id: p.banco_id,
  created_at: iso(p.created_at)!,
  updated_at: iso(p.updated_at)!,
  installment_number: p.numero_parcela,
  amount: Number(p.valor),
  due_date: p.data_vencimento,
  payment_date: p.data_pagamento,
  status: rev(REC_STATUS)[p.status],
});

export const toTransaction = (m: Row<typeof s.movimentacaoBancaria>) => ({
  id: m.id,
  bank_id: m.banco_id,
  expense_installment_id: m.despesa_parcela_id,
  income_installment_id: m.receita_parcela_id,
  created_at: iso(m.created_at)!,
  updated_at: iso(m.updated_at)!,
  type: m.tipo === 'ENTRADA' ? 'income' : 'expense',
  amount: Number(m.valor),
  transaction_date: iso(m.data_movimentacao)!,
  description: m.descricao,
  source: m.origem === 'PLUGGY' ? 'pluggy' : 'manual',
});
