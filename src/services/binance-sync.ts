/**
 * Sincronização da Binance: cada moeda da conta (Spot + Funding + Simple Earn) vira um
 * investimento do tipo cripto com quantidade e cotação automática.
 *  - Moeda nova: entra com um aporte igual ao valor de mercado do dia (o custo de compra
 *    não vem da API de saldos).
 *  - Quantidade maior: aporte da diferença ao preço do dia. Menor: resgate da diferença.
 *  - Moeda zerada (ou abaixo de R$ 1): resgate total e o investimento é encerrado.
 */
import { and, asc, eq, like } from 'drizzle-orm';
import { db } from '../db/client.js';
import { binanceIntegrations, investments } from '../db/schema.js';
import { decrypt } from '../lib/crypto.js';
import { todayBR } from '../lib/finance.js';
import { BinanceClient, type BinanceBalance } from './binance-client.js';
import { addMovement, setCurrentValue } from './portfolio.js';
import { cryptoPriceBRL } from './quotes.js';

/** Abaixo disso a moeda é considerada “poeira” e não vira investimento. */
const DUST_BRL = 1;
const QTY_EPSILON = 1e-8;

export interface BinanceSyncSummary {
  integrations: number;
  created: number;
  updated: number;
  closed: number;
  errors: string[];
}

type Integration = typeof binanceIntegrations.$inferSelect;
type InvestmentRow = typeof investments.$inferSelect;

export const binanceExternalId = (integrationId: string, asset: string) => `binance:${integrationId}:${asset.slice(0, 19)}`;

const round2 = (v: number) => Math.round(v * 100) / 100;
const qtyOf = (row: InvestmentRow) => Number(row.quantity ?? 0);

/**
 * Soma os saldos por moeda. Ativos “LDxxx” do Spot são cotas do Simple Earn flexível:
 * se as posições do Earn vieram, eles são ignorados (já contados); senão, contam como a moeda base.
 * Real (BRL) é saldo em dinheiro, não investimento.
 */
export function aggregateBalances(spot: BinanceBalance[], extra: BinanceBalance[], earnLoaded: boolean): Map<string, number> {
  const totals = new Map<string, number>();
  const add = (asset: string, amount: number) => {
    const a = asset.toUpperCase();
    if (!Number.isFinite(amount) || amount <= 0 || a === 'BRL') return;
    totals.set(a, (totals.get(a) ?? 0) + amount);
  };
  for (const b of spot) {
    const ld = /^LD([A-Z0-9]{2,})$/.exec(b.asset.toUpperCase());
    if (ld) {
      if (!earnLoaded) add(ld[1], b.amount);
      continue;
    }
    add(b.asset, b.amount);
  }
  for (const b of extra) add(b.asset, b.amount);
  return totals;
}

async function fetchBalances(client: BinanceClient, errors: string[], label: string) {
  const spot = await client.spot(); // obrigatório: se falhar, a integração toda falha
  const extra: BinanceBalance[] = [];
  let earnLoaded = false;
  try {
    extra.push(...(await client.earn()));
    earnLoaded = true;
  } catch (err) {
    errors.push(`${label} — Earn: ${(err as Error).message}`.slice(0, 200));
  }
  try {
    extra.push(...(await client.funding()));
  } catch (err) {
    errors.push(`${label} — Funding: ${(err as Error).message}`.slice(0, 200));
  }
  return aggregateBalances(spot, extra, earnLoaded);
}

async function closePosition(row: InvestmentRow, price: number | null, userId: string, summary: BinanceSyncSummary) {
  await db().transaction(async (tx) => {
    let fresh = row;
    if (price !== null && qtyOf(row) > 0) {
      await setCurrentValue(tx, row, round2(price * qtyOf(row)), 'quote', { last_quote_at: new Date() });
      [fresh] = await tx.select().from(investments).where(eq(investments.id, row.id));
    }
    const value = Number(fresh.current_value);
    if (value >= 0.01) {
      await addMovement(tx, userId, row.id, {
        type: 'withdrawal',
        date: todayBR(),
        amount: value,
        quantity: qtyOf(fresh) > 0 ? qtyOf(fresh) : null,
        notes: 'Saldo zerado na Binance',
      });
    }
    await tx.update(investments).set({ active: false, quantity: '0', updated_at: new Date() }).where(eq(investments.id, row.id));
  });
  summary.closed++;
}

async function upsertAsset(
  cfg: Integration,
  asset: string,
  quantity: number,
  price: number,
  existing: InvestmentRow | undefined,
  summary: BinanceSyncSummary,
) {
  const userId = cfg.user_id;
  const value = round2(price * quantity);

  if (!existing) {
    if (value < DUST_BRL) return;
    const today = todayBR();
    await db().transaction(async (tx) => {
      const [created] = await tx
        .insert(investments)
        .values({
          user_id: userId,
          holder_id: cfg.holder_id,
          name: `${asset} · ${cfg.name}`.slice(0, 140),
          type: 'crypto',
          institution_name: 'Binance',
          invested_amount: '0',
          current_value: '0',
          start_date: today,
          liquidity: 'daily',
          risk: 'high',
          ticker: /^[A-Z0-9]{1,20}$/.test(asset) ? asset : null,
          auto_quote: true,
          last_quote_at: new Date(),
          notes:
            'Importado automaticamente da Binance. O valor aplicado inicial é o valor de mercado no dia da importação — ajuste se quiser registrar o preço de compra.',
          external_id: binanceExternalId(cfg.id, asset),
        })
        .onConflictDoNothing()
        .returning();
      if (!created) return;
      await addMovement(tx, userId, created.id, {
        type: 'contribution',
        date: today,
        amount: value,
        quantity,
        notes: 'Saldo na Binance na importação',
      });
      summary.created++;
    });
    return;
  }

  if (value < DUST_BRL) {
    if (existing.active) await closePosition(existing, price, userId, summary);
    return;
  }

  await db().transaction(async (tx) => {
    let row = existing;
    if (!row.active) {
      [row] = await tx.update(investments).set({ active: true, updated_at: new Date() }).where(eq(investments.id, row.id)).returning();
    }
    const oldQty = qtyOf(row);
    // 1) reprecifica a posição antiga
    if (oldQty > 0) {
      await setCurrentValue(tx, row, round2(price * oldQty), 'quote', { last_quote_at: new Date() });
      [row] = await tx.select().from(investments).where(eq(investments.id, row.id));
    }
    // 2) registra a diferença de quantidade como aporte ou resgate
    const delta = quantity - oldQty;
    const deltaValue = round2(Math.abs(delta) * price);
    if (Math.abs(delta) > QTY_EPSILON) {
      if (deltaValue >= 0.01) {
        await addMovement(tx, userId, row.id, {
          type: delta > 0 ? 'contribution' : 'withdrawal',
          date: todayBR(),
          amount: delta > 0 ? deltaValue : Math.min(deltaValue, Number(row.current_value)),
          quantity: Math.min(Math.abs(delta), delta > 0 ? Infinity : oldQty),
          notes: delta > 0 ? 'Aumento de saldo na Binance' : 'Redução de saldo na Binance',
        });
      } else {
        await tx.update(investments).set({ quantity: quantity.toFixed(8), updated_at: new Date() }).where(eq(investments.id, row.id));
      }
    }
    summary.updated++;
  });
}

async function syncIntegration(cfg: Integration, summary: BinanceSyncSummary) {
  const label = cfg.name;
  const client = new BinanceClient(decrypt(cfg.api_key_encrypted), decrypt(cfg.api_secret_encrypted));
  const errors: string[] = [];
  let fatal: string | null = null;
  try {
    const totals = await fetchBalances(client, errors, label);
    const rows = await db()
      .select()
      .from(investments)
      .where(and(eq(investments.user_id, cfg.user_id), like(investments.external_id, `binance:${cfg.id}:%`)));
    const byExternal = new Map(rows.map((r) => [r.external_id!, r]));
    const cache = new Map<string, Promise<number | null>>();

    for (const [asset, quantity] of totals) {
      try {
        const price = await cryptoPriceBRL(asset, cache);
        await upsertAsset(cfg, asset, quantity, price, byExternal.get(binanceExternalId(cfg.id, asset)), summary);
      } catch (err) {
        errors.push(`${label} — ${asset}: ${(err as Error).message}`.slice(0, 200));
      }
      byExternal.delete(binanceExternalId(cfg.id, asset));
    }
    // Moedas que sumiram da conta: resgate total.
    for (const row of byExternal.values()) {
      if (!row.active) continue;
      try {
        const price = row.ticker ? await cryptoPriceBRL(row.ticker, cache).catch(() => null) : null;
        await closePosition(row, price, cfg.user_id, summary);
      } catch (err) {
        errors.push(`${label} — ${row.ticker ?? row.name}: ${(err as Error).message}`.slice(0, 200));
      }
    }
  } catch (err) {
    fatal = `${label} — ${(err as Error).message}`.slice(0, 200);
  }
  summary.errors.push(...(fatal ? [fatal] : []), ...errors);
  await db()
    .update(binanceIntegrations)
    .set({
      last_sync_at: fatal ? undefined : new Date(),
      last_error: fatal ? fatal.slice(0, 300) : errors.length ? errors.join(' | ').slice(0, 300) : null,
      updated_at: new Date(),
    })
    .where(eq(binanceIntegrations.id, cfg.id));
}

/** Sincroniza todas as contas Binance do usuário (uma falha não interrompe as outras). */
export async function syncBinance(userId: string, onlyId?: string): Promise<BinanceSyncSummary> {
  const rows = await db()
    .select()
    .from(binanceIntegrations)
    .where(and(eq(binanceIntegrations.user_id, userId), onlyId ? eq(binanceIntegrations.id, onlyId) : undefined))
    .orderBy(asc(binanceIntegrations.created_at));
  const summary: BinanceSyncSummary = { integrations: rows.length, created: 0, updated: 0, closed: 0, errors: [] };
  for (const cfg of rows) await syncIntegration(cfg, summary);
  return summary;
}
