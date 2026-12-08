/**
 * Cotações automáticas para investimentos com ticker e quantidade:
 *  - Cripto (type 'crypto'): Binance, par <TICKER>BRL (ex.: BTCBRL) — API pública, sem chave.
 *  - Ações, ETFs e FIIs (types 'stocks' | 'reits'): brapi.dev (token opcional em BRAPI_TOKEN).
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

async function cryptoPriceBRL(ticker: string): Promise<number> {
  const symbol = `${ticker.toUpperCase()}BRL`;
  const res = await fetch(`https://api.binance.com/api/v3/ticker/price?symbol=${encodeURIComponent(symbol)}`, {
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`par ${symbol} não encontrado na Binance`);
  const price = Number(((await res.json()) as { price?: string }).price);
  if (!Number.isFinite(price) || price <= 0) throw new Error(`cotação inválida para ${symbol}`);
  return price;
}

async function b3Price(ticker: string): Promise<number> {
  const token = env().BRAPI_TOKEN;
  const url = `https://brapi.dev/api/quote/${encodeURIComponent(ticker.toUpperCase())}${token ? `?token=${encodeURIComponent(token)}` : ''}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (res.status === 401 || res.status === 403) throw new Error('configure BRAPI_TOKEN para cotar este ticker');
  if (!res.ok) throw new Error(`ticker ${ticker} não encontrado`);
  const data = (await res.json()) as { results?: { regularMarketPrice?: number }[] };
  const price = Number(data.results?.[0]?.regularMarketPrice);
  if (!Number.isFinite(price) || price <= 0) throw new Error(`cotação indisponível para ${ticker}`);
  return price;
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
