/**
 * Cotações automáticas para investimentos com ticker e quantidade:
 *  - Cripto (type 'crypto'): Binance, par <TICKER>BRL (ex.: BTCBRL) ou via USDT — API pública, sem chave.
 *  - Ações, ETFs e FIIs (types 'stocks' | 'reits'): brapi.dev (token opcional em BRAPI_TOKEN) com Yahoo Finance de reserva.
 * Valor atual = preço × quantidade. Falhas de um ticker não interrompem os demais.
 */
import { and, eq, gt, inArray, isNotNull } from 'drizzle-orm';
import { db } from '../db/client.js';
import { investments } from '../db/schema.js';
import { env } from '../env.js';
import { setCurrentValue, type PortfolioChanges } from './portfolio.js';

const TIMEOUT_MS = 10_000;
export const QUOTABLE_TYPES = ['stocks', 'reits', 'crypto'] as const;

export interface QuoteSummary {
  updated: number;
  errors: string[];
  changes: PortfolioChanges;
}

/** Dados públicos de mercado da Binance (mesmos preços, sem bloqueio por região). */
const BINANCE_MARKET = 'https://data-api.binance.vision';

async function binanceTicker(symbol: string): Promise<number | null> {
  const res = await fetch(`${BINANCE_MARKET}/api/v3/ticker/price?symbol=${encodeURIComponent(symbol)}`, {
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const price = Number(((await res.json()) as { price?: string }).price);
  return Number.isFinite(price) && price > 0 ? price : null;
}

/**
 * Preço em reais: par <TICKER>BRL; se não existir, <TICKER>USDT × USDTBRL.
 * `cache` evita repetir a mesma consulta numa sincronização.
 */
export async function cryptoPriceBRL(ticker: string, cache?: Map<string, Promise<number | null>>): Promise<number> {
  const t = ticker.toUpperCase();
  const get = (symbol: string) => {
    if (!cache) return binanceTicker(symbol);
    if (!cache.has(symbol)) cache.set(symbol, binanceTicker(symbol).catch(() => null));
    return cache.get(symbol)!;
  };
  if (t === 'BRL') return 1;
  const direct = await get(`${t}BRL`);
  if (direct) return direct;
  const usdtBrl = await get('USDTBRL');
  if (usdtBrl) {
    if (t === 'USDT') return usdtBrl;
    const inUsdt = await get(`${t}USDT`);
    if (inUsdt) return inUsdt * usdtBrl;
  }
  throw new Error(`sem cotação para ${t} na Binance`);
}

async function brapiPrice(ticker: string, token: string | undefined): Promise<number | null> {
  const url = `https://brapi.dev/api/quote/${encodeURIComponent(ticker)}${token ? `?token=${encodeURIComponent(token)}` : ''}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) return null;
  const data = (await res.json()) as { results?: { regularMarketPrice?: number }[] };
  const price = Number(data.results?.[0]?.regularMarketPrice);
  return Number.isFinite(price) && price > 0 ? price : null;
}

/** Yahoo Finance (sufixo .SA para a B3): não exige token. */
async function yahooPrice(ticker: string): Promise<number | null> {
  const res = await fetch(
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(`${ticker}.SA`)}?interval=1d&range=1d`,
    { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; FinanceTracker/1.0)' }, signal: AbortSignal.timeout(TIMEOUT_MS) },
  );
  if (!res.ok) return null;
  const data = (await res.json()) as { chart?: { result?: { meta?: { regularMarketPrice?: number } }[] } };
  const price = Number(data.chart?.result?.[0]?.meta?.regularMarketPrice);
  return Number.isFinite(price) && price > 0 ? price : null;
}

/**
 * Ações, ETFs e FIIs: brapi.dev (com BRAPI_TOKEN, se houver) e, se não der, Yahoo Finance.
 * Sem token o brapi só cota alguns tickers de teste, então o Yahoo cobre o resto (ex.: MXRF11).
 */
async function b3Price(ticker: string): Promise<number> {
  const t = ticker.toUpperCase();
  const token = env().BRAPI_TOKEN;
  const sources = token ? [() => brapiPrice(t, token), () => yahooPrice(t)] : [() => yahooPrice(t), () => brapiPrice(t, undefined)];
  for (const source of sources) {
    try {
      const price = await source();
      if (price) return price;
    } catch {
      /* tenta a próxima fonte */
    }
  }
  throw new Error(`cotação indisponível para ${t}`);
}

export function priceFor(type: string, ticker: string): Promise<number> {
  return type === 'crypto' ? cryptoPriceBRL(ticker) : b3Price(ticker);
}

/** Atualiza o valor de todos os investimentos com cotação automática do usuário. */
export async function refreshQuotes(userId: string): Promise<QuoteSummary> {
  const rows = await db()
    .select()
    .from(investments)
    .where(
      and(
        eq(investments.user_id, userId),
        eq(investments.active, true),
        eq(investments.auto_quote, true),
        isNotNull(investments.ticker),
        gt(investments.quantity, '0'),
        inArray(investments.type, [...QUOTABLE_TYPES]),
      ),
    );
  const summary: QuoteSummary = { updated: 0, errors: [], changes: { investments: [], investment_valuations: [] } };
  for (const inv of rows) {
    try {
      const price = await priceFor(inv.type, inv.ticker!);
      const value = Math.round(price * Number(inv.quantity) * 100) / 100;
      const c = await setCurrentValue(db(), inv, value, 'quote', { last_quote_at: new Date() });
      summary.changes.investments!.push(...c.investments!);
      summary.changes.investment_valuations!.push(...c.investment_valuations!);
      summary.updated++;
    } catch (err) {
      summary.errors.push(`${inv.name}: ${(err as Error).message}`.slice(0, 200));
    }
  }
  return summary;
}
