/**
 * Regras financeiras compartilhadas (mesma lógica do frontend em
 * src/app/core/utils — mantida aqui porque o servidor é a fonte da verdade).
 * Valores monetários são calculados em centavos para evitar erro de ponto flutuante.
 */
export type EntryType = 'one_time' | 'installment' | 'fixed';
export type Frequency = 'monthly' | 'bimonthly' | 'quarterly' | 'semiannually' | 'annually';

export const FIXED_OCCURRENCES = 24;

export const toCents = (v: number) => Math.round(v * 100);
export const fromCents = (c: number) => c / 100;
export const money = (v: number) => fromCents(toCents(v)).toFixed(2);

export function monthsPerFrequency(f: Frequency): number {
  return { monthly: 1, bimonthly: 2, quarterly: 3, semiannually: 6, annually: 12 }[f];
}

const daysInMonth = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();

export function addMonths(date: string, months: number, originalDay?: number): string {
  const [y, m, d] = date.slice(0, 10).split('-').map(Number);
  const day = originalDay ?? d;
  const total = y * 12 + (m - 1) + months;
  const year = Math.floor(total / 12);
  const month = (total % 12) + 1;
  const finalDay = Math.min(day, daysInMonth(year, month));
  return `${year}-${String(month).padStart(2, '0')}-${String(finalDay).padStart(2, '0')}`;
}

export function resolveInstallmentCount(type: EntryType, count: number): number {
  if (type === 'one_time') return 1;
  if (type === 'fixed') return FIXED_OCCURRENCES;
  return Math.max(1, Math.floor(count));
}

export interface GeneratedInstallment {
  installment_number: number;
  amount: string;
  due_date: string;
}

/**
 * one_time    → 1 parcela com o valor total.
 * installment → valor total dividido; diferença de centavos vai para a última parcela.
 * fixed       → 24 ocorrências com o valor cheio, no intervalo da periodicidade.
 */
export function generateInstallments(params: {
  type: EntryType;
  totalAmount: number;
  installmentCount: number;
  firstDueDate: string;
  frequency: Frequency | null;
}): GeneratedInstallment[] {
  const count = resolveInstallmentCount(params.type, params.installmentCount);
  const interval = params.type === 'fixed' ? monthsPerFrequency(params.frequency ?? 'monthly') : 1;
  const originalDay = Number(params.firstDueDate.slice(8, 10));
  const dates = Array.from({ length: count }, (_, i) => addMonths(params.firstDueDate, interval * i, originalDay));

  if (params.type === 'fixed') {
    return dates.map((due_date, i) => ({
      installment_number: i + 1,
      amount: money(params.totalAmount),
      due_date,
    }));
  }

  const totalCents = toCents(params.totalAmount);
  const base = Math.floor(totalCents / count);
  const remainder = totalCents - base * count;
  return dates.map((due_date, i) => ({
    installment_number: i + 1,
    amount: fromCents(base + (i === count - 1 ? remainder : 0)).toFixed(2),
    due_date,
  }));
}

/** Data de hoje no fuso de Brasília (YYYY-MM-DD). */
export function todayBR(offsetDays = 0): string {
  const d = new Date(Date.now() + offsetDays * 86_400_000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(d);
}
