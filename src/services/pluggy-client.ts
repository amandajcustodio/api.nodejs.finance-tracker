/**
 * Cliente mínimo da API Pluggy (https://api.pluggy.ai) para o plano gratuito
 * "Meu Pluggy" (uso pessoal, até 5 conexões por titular).
 * Observações do plano pessoal:
 *  - GET /items (listagem) não existe → o itemId é informado pelo usuário.
 *  - Itens não podem ser atualizados manualmente; o Pluggy sincroniza a cada ~24h.
 *  - Transações via GET /v2/transactions (paginação por cursor em `next`).
 */
import { HttpError } from '../lib/errors.js';

const BASE = 'https://api.pluggy.ai';
const TIMEOUT_MS = 15_000;

export interface PluggyItem {
  id: string;
  status: string;
  executionStatus?: string;
  consentExpiresAt?: string | null;
  connector?: { name?: string };
  error?: { code?: string; message?: string } | null;
}

export interface PluggyAccount {
  id: string;
  itemId: string;
  type: 'BANK' | 'CREDIT';
  subtype: string;
  name: string;
  marketingName?: string | null;
  number?: string | null;
  balance: number;
  currencyCode?: string;
  creditData?: { creditLimit?: number | null; balanceCloseDate?: string | null; balanceDueDate?: string | null } | null;
}

export interface PluggyTransaction {
  id: string;
  accountId: string;
  description: string;
  date: string;
  amount: number;
  type: 'DEBIT' | 'CREDIT';
  status?: 'PENDING' | 'POSTED';
  /** Categoria do Open Finance (em inglês), ex.: "Credit card payment". */
  category?: string | null;
  creditCardMetadata?: {
    installmentNumber?: number;
    totalInstallments?: number;
    purchaseDate?: string;
    /** Mês da fatura em que a transação entra (YYYY-MM), quando o banco informa. */
    billForecastDate?: string;
  } | null;
}

/** Investimento no Open Finance (GET /investments?itemId=). Campos ausentes variam por instituição. */
export interface PluggyInvestment {
  id: string;
  itemId?: string;
  type: 'MUTUAL_FUND' | 'EQUITY' | 'SECURITY' | 'FIXED_INCOME' | 'ETF' | 'COE' | 'OTHER' | string;
  subtype?: string | null;
  name: string;
  code?: string | null; // ticker, quando houver
  balance?: number | null; // valor bruto atual
  amount?: number | null;
  amountOriginal?: number | null; // valor aplicado
  quantity?: number | null;
  date?: string | null;
  /** Data da aplicação (quando a instituição informa). */
  purchaseDate?: string | null;
  dueDate?: string | null;
  rate?: number | null;
  rateType?: string | null; // ex.: CDI, IPCA, SELIC, PRE_FIXADO
  issuer?: string | null;
  issuerCNPJ?: string | null;
  status?: 'ACTIVE' | 'PENDING' | 'TOTAL_WITHDRAWAL' | string | null;
}

// Cache do apiKey (válido por 2h) por clientId, durante a vida da instância serverless.
const keyCache = new Map<string, { key: string; expires: number }>();

export class PluggyClient {
  constructor(
    private readonly clientId: string,
    private readonly clientSecret: string,
  ) {}

  private async apiKey(): Promise<string> {
    const cached = keyCache.get(this.clientId);
    if (cached && cached.expires > Date.now()) return cached.key;
    const res = await fetch(`${BASE}/auth`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clientId: this.clientId, clientSecret: this.clientSecret }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new HttpError(
        res.status === 401 || res.status === 403 ? 400 : 502,
        res.status === 401 ? 'Credenciais do Pluggy inválidas ou expiradas.' : 'Falha ao autenticar no Pluggy.',
        'PLUGGY_AUTH',
      );
    }
    const { apiKey } = (await res.json()) as { apiKey: string };
    keyCache.set(this.clientId, { key: apiKey, expires: Date.now() + 100 * 60 * 1000 });
    return apiKey;
  }

  private async get<T>(pathOrUrl: string): Promise<T> {
    const url = pathOrUrl.startsWith('http') ? pathOrUrl : `${BASE}${pathOrUrl}`;
    const res = await fetch(url, {
      headers: { 'X-API-KEY': await this.apiKey(), accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 429) throw new HttpError(429, 'Limite de requisições do Pluggy atingido. Tente em 1 minuto.');
    if (!res.ok) throw new HttpError(502, `Pluggy respondeu ${res.status} em ${new URL(url).pathname}.`, 'PLUGGY');
    return (await res.json()) as T;
  }

  /** Valida as credenciais (lança erro se inválidas). */
  async check(): Promise<void> {
    keyCache.delete(this.clientId);
    await this.apiKey();
  }

  getItem(itemId: string) {
    return this.get<PluggyItem>(`/items/${encodeURIComponent(itemId)}`);
  }

  async getAccounts(itemId: string): Promise<PluggyAccount[]> {
    const data = await this.get<{ results?: PluggyAccount[] } | PluggyAccount[]>(
      `/accounts?itemId=${encodeURIComponent(itemId)}`,
    );
    return Array.isArray(data) ? data : (data.results ?? []);
  }

  async getInvestments(itemId: string): Promise<PluggyInvestment[]> {
    const data = await this.get<{ results?: PluggyInvestment[] } | PluggyInvestment[]>(
      `/investments?itemId=${encodeURIComponent(itemId)}&pageSize=500`,
    );
    return Array.isArray(data) ? data : (data.results ?? []);
  }

  async getTransactions(accountId: string, dateFrom: string, dateTo: string): Promise<PluggyTransaction[]> {
    const basePath = `/v2/transactions`;
    const baseQuery = `accountId=${encodeURIComponent(accountId)}&dateFrom=${dateFrom}&dateTo=${dateTo}`;
    const all: PluggyTransaction[] = [];
    let next: string | null = `${basePath}?${baseQuery}`;
    for (let page = 0; next && page < 50; page++) {
      const data: { results?: PluggyTransaction[]; next?: string | null } = await this.get(next);
      all.push(...(data.results ?? []));
      next = resolveNext(basePath, baseQuery, data.next ?? null);
    }
    return all;
  }
}

/** `next` pode vir como URL completa, query string ou cursor puro — trata os três. */
function resolveNext(basePath: string, baseQuery: string, next: string | null): string | null {
  if (!next) return null;
  if (next.startsWith('http')) return next;
  if (next.startsWith('/')) return next;
  if (next.startsWith('?')) return `${basePath}${next}`;
  if (next.includes('=')) return `${basePath}?${next}`;
  return `${basePath}?${baseQuery}&cursor=${encodeURIComponent(next)}`;
}
