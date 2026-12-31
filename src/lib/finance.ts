/**
 * Regras financeiras compartilhadas (mesma lógica do frontend em
 * src/app/core/utils — mantida aqui porque o servidor é a fonte da verdade).
 * Valores monetários são calculados em centavos para evitar erro de ponto flutuante.
 */
export type EntryType = 'one_time' | 'installment' | 'fixed';
export type Frequency = 'monthly' | 'bimonthly' | 'quarterly' | 'semiannually' | 'annually';

export const FIXED_OCCURRENCES = 24;
export const MAX_OCCURRENCES = 480;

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

/** Ocorrências de uma fixa do primeiro vencimento até `endDate` (inclusive); sem fim → 24. */
export function fixedOccurrences(firstDueDate: string, frequency: Frequency | null, endDate?: string | null): number {
  if (!endDate) return FIXED_OCCURRENCES;
  const interval = monthsPerFrequency(frequency ?? 'monthly');
  const originalDay = Number(firstDueDate.slice(8, 10));
  let count = 0;
  while (count < MAX_OCCURRENCES && addMonths(firstDueDate, interval * count, originalDay) <= endDate) count++;
  return Math.max(1, count);
}

export function resolveInstallmentCount(
  type: EntryType,
  count: number,
  fixed?: { firstDueDate: string; frequency: Frequency | null; endDate?: string | null },
): number {
  if (type === 'one_time') return 1;
  if (type === 'fixed') return fixed ? fixedOccurrences(fixed.firstDueDate, fixed.frequency, fixed.endDate) : FIXED_OCCURRENCES;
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
 * fixed       → valor cheio no intervalo da periodicidade, até `endDate` (ou 24 ocorrências sem fim).
 */
export function generateInstallments(params: {
  type: EntryType;
  totalAmount: number;
  installmentCount: number;
  firstDueDate: string;
  frequency: Frequency | null;
  endDate?: string | null;
}): GeneratedInstallment[] {
  const count = resolveInstallmentCount(params.type, params.installmentCount, params);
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

export interface FixedOccurrence {
  id: string;
  installment_number: number;
  amount: string | number;
  due_date: string;
  status: string;
}

/**
 * Nova data final de uma fixa: remove as ocorrências pendentes depois dela e acrescenta as que
 * faltam até ela (mesmo valor da última e mesmo dia do primeiro vencimento). Pagas e canceladas
 * nunca mudam.
 */
export function planFixedEnd(existing: FixedOccurrence[], frequency: Frequency | null, endDate: string) {
  const sorted = [...existing].sort((a, b) => a.installment_number - b.installment_number);
  const first = sorted[0];
  if (!first || endDate < first.due_date) return null;
  const remove = sorted.filter((p) => p.status === 'pending' && p.due_date > endDate).map((p) => p.id);
  const kept = sorted.filter((p) => !remove.includes(p.id));
  const interval = monthsPerFrequency(frequency ?? 'monthly');
  const originalDay = Number(first.due_date.slice(8, 10));
  const last = kept.reduce((a, b) => (b.due_date >= a.due_date ? b : a), kept[0]);
  const add: GeneratedInstallment[] = [];
  let number = Math.max(...kept.map((p) => p.installment_number));
  // Próximo vencimento depois do último mantido, no ritmo da periodicidade.
  let step = 1;
  while (addMonths(first.due_date, interval * (step - 1), originalDay) <= last.due_date) step++;
  while (number < MAX_OCCURRENCES) {
    const due = addMonths(first.due_date, interval * (step - 1), originalDay);
    if (due > endDate) break;
    number++;
    step++;
    add.push({ installment_number: number, amount: money(Number(last.amount)), due_date: due });
  }
  return { remove, add, count: number };
}
