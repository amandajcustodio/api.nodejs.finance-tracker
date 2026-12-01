/**
 * Regras financeiras compartilhadas (mesma lógica do frontend em
 * src/app/core/utils — mantida aqui porque o servidor é a fonte da verdade).
 * Valores monetários são calculados em centavos para evitar erro de ponto flutuante.
 */
export type TipoLancamento = 'UNICA' | 'PARCELADA' | 'FIXA';
export type Periodicidade = 'MENSAL' | 'BIMESTRAL' | 'TRIMESTRAL' | 'SEMESTRAL' | 'ANUAL';

export const OCORRENCIAS_FIXA = 24;

export const toCents = (v: number) => Math.round(v * 100);
export const fromCents = (c: number) => c / 100;
export const money = (v: number) => fromCents(toCents(v)).toFixed(2);

export function mesesDaPeriodicidade(p: Periodicidade): number {
  return { MENSAL: 1, BIMESTRAL: 2, TRIMESTRAL: 3, SEMESTRAL: 6, ANUAL: 12 }[p];
}

const diasNoMes = (ano: number, mes: number) => new Date(Date.UTC(ano, mes, 0)).getUTCDate();

export function somarMeses(data: string, meses: number, diaOriginal?: number): string {
  const [y, m, d] = data.slice(0, 10).split('-').map(Number);
  const dia = diaOriginal ?? d;
  const total = y * 12 + (m - 1) + meses;
  const ano = Math.floor(total / 12);
  const mes = (total % 12) + 1;
  const diaFinal = Math.min(dia, diasNoMes(ano, mes));
  return `${ano}-${String(mes).padStart(2, '0')}-${String(diaFinal).padStart(2, '0')}`;
}

export function resolverQtdParcelas(tipo: TipoLancamento, qtd: number): number {
  if (tipo === 'UNICA') return 1;
  if (tipo === 'FIXA') return OCORRENCIAS_FIXA;
  return Math.max(1, Math.floor(qtd));
}

export interface ParcelaGerada {
  numero_parcela: number;
  valor: string;
  data_vencimento: string;
}

/**
 * UNICA     → 1 parcela com o valor total.
 * PARCELADA → valor total dividido; diferença de centavos vai para a última parcela.
 * FIXA      → 24 ocorrências com o valor cheio, no intervalo da periodicidade.
 */
export function gerarParcelas(params: {
  tipo: TipoLancamento;
  valorTotal: number;
  qtdParcelas: number;
  primeiroVencimento: string;
  periodicidade: Periodicidade | null;
}): ParcelaGerada[] {
  const qtd = resolverQtdParcelas(params.tipo, params.qtdParcelas);
  const intervalo = params.tipo === 'FIXA' ? mesesDaPeriodicidade(params.periodicidade ?? 'MENSAL') : 1;
  const diaOriginal = Number(params.primeiroVencimento.slice(8, 10));
  const datas = Array.from({ length: qtd }, (_, i) =>
    somarMeses(params.primeiroVencimento, intervalo * i, diaOriginal),
  );

  if (params.tipo === 'FIXA') {
    return datas.map((data_vencimento, i) => ({
      numero_parcela: i + 1,
      valor: money(params.valorTotal),
      data_vencimento,
    }));
  }

  const totalCents = toCents(params.valorTotal);
  const base = Math.floor(totalCents / qtd);
  const resto = totalCents - base * qtd;
  return datas.map((data_vencimento, i) => ({
    numero_parcela: i + 1,
    valor: fromCents(base + (i === qtd - 1 ? resto : 0)).toFixed(2),
    data_vencimento,
  }));
}

/** Data de hoje no fuso de Brasília (YYYY-MM-DD). */
export function hojeBR(offsetDias = 0): string {
  const d = new Date(Date.now() + offsetDias * 86_400_000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(d);
}
