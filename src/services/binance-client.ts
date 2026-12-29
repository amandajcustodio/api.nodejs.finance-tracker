/**
 * Cliente mínimo da API da Binance (somente leitura).
 * As rotas privadas são assinadas com HMAC-SHA256 sobre a query string (timestamp + recvWindow)
 * e a chave vai no cabeçalho X-MBX-APIKEY. Só aceitamos chaves sem permissão de saque,
 * transferência ou negociação.
 */
import { createHmac } from 'node:crypto';
import { badRequest } from '../lib/errors.js';

const BASE = 'https://api.binance.com';
const TIMEOUT_MS = 15_000;
const RECV_WINDOW = 10_000;

export interface BinanceBalance {
  asset: string;
  amount: number;
}

export interface BinanceRestrictions {
  enableReading?: boolean;
  enableWithdrawals?: boolean;
  enableInternalTransfer?: boolean;
  permitsUniversalTransfer?: boolean;
  enableSpotAndMarginTrading?: boolean;
  enableMargin?: boolean;
  enableFutures?: boolean;
  enableVanillaOptions?: boolean;
  enablePortfolioMarginTrading?: boolean;
}

export class BinanceError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** Traduz as respostas de erro mais comuns da Binance. */
function describeError(status: number, code: number | undefined, msg: string | undefined): string {
  if (status === 451 || status === 403) {
    return 'A Binance recusou o acesso a partir da região do servidor. Hospede a API numa região permitida (ex.: São Paulo).';
  }
  if (code === -2014 || code === -2015 || code === -2008) {
    return 'Chave de API inválida, sem permissão de leitura ou com restrição de IP.';
  }
  if (code === -1021) return 'O relógio do servidor está fora de sincronia com a Binance. Tente de novo.';
  if (code === -1022) return 'Secret Key inválida.';
  if (status === 429 || status === 418) return 'Limite de requisições da Binance atingido. Tente mais tarde.';
  return `Binance respondeu ${status}${msg ? `: ${msg}` : ''}`.slice(0, 200);
}

export class BinanceClient {
  constructor(
    private readonly apiKey: string,
    private readonly apiSecret: string,
  ) {}

  private async signed<T>(method: 'GET' | 'POST', path: string, params: Record<string, string | number> = {}): Promise<T> {
    const query = new URLSearchParams({
      ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])),
      recvWindow: String(RECV_WINDOW),
      timestamp: String(Date.now()),
    }).toString();
    const signature = createHmac('sha256', this.apiSecret).update(query).digest('hex');
    let res: Response;
    try {
      res = await fetch(`${BASE}${path}?${query}&signature=${signature}`, {
        method,
        headers: { 'X-MBX-APIKEY': this.apiKey },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new BinanceError('Não foi possível conectar à Binance.', 0);
    }
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      /* resposta não-JSON (ex.: página de bloqueio) */
    }
    if (!res.ok) {
      const err = (data ?? {}) as { code?: number; msg?: string };
      throw new BinanceError(describeError(res.status, err.code, err.msg), res.status);
    }
    return data as T;
  }

  restrictions(): Promise<BinanceRestrictions> {
    return this.signed('GET', '/sapi/v1/account/apiRestrictions');
  }

  /** Valida a chave: precisa ler e não pode sacar, transferir nem negociar. */
  async check(): Promise<void> {
    let r: BinanceRestrictions;
    try {
      r = await this.restrictions();
    } catch (err) {
      throw badRequest((err as Error).message);
    }
    if (r.enableReading === false) throw badRequest('A chave precisa da permissão “Ativar leitura”.');
    const unsafe = [
      r.enableWithdrawals && 'saques',
      (r.enableInternalTransfer || r.permitsUniversalTransfer) && 'transferências',
      (r.enableSpotAndMarginTrading || r.enableMargin || r.enableFutures || r.enableVanillaOptions || r.enablePortfolioMarginTrading) &&
        'negociação',
    ].filter(Boolean);
    if (unsafe.length) {
      throw badRequest(`Por segurança, use uma chave somente leitura. Desative na Binance: ${unsafe.join(', ')}.`);
    }
  }

  /** Carteira Spot (livre + bloqueado). */
  async spot(): Promise<BinanceBalance[]> {
    const data = await this.signed<{ balances?: { asset: string; free: string; locked: string }[] }>('GET', '/api/v3/account', {
      omitZeroBalances: 'true',
    });
    return (data.balances ?? []).map((b) => ({ asset: b.asset, amount: Number(b.free) + Number(b.locked) }));
  }

  /** Carteira de Financiamento (Funding). */
  async funding(): Promise<BinanceBalance[]> {
    const rows = await this.signed<{ asset: string; free: string; locked: string; freeze: string; withdrawing: string }[]>(
      'POST',
      '/sapi/v1/asset/get-funding-asset',
    );
    return (rows ?? []).map((b) => ({
      asset: b.asset,
      amount: Number(b.free) + Number(b.locked) + Number(b.freeze) + Number(b.withdrawing),
    }));
  }

  /** Simple Earn flexível e bloqueado. */
  async earn(): Promise<BinanceBalance[]> {
    const out: BinanceBalance[] = [];
    for (const kind of ['flexible', 'locked'] as const) {
      for (let current = 1; current <= 10; current++) {
        const page = await this.signed<{ rows?: { asset: string; totalAmount?: string; amount?: string }[]; total?: number }>(
          'GET',
          `/sapi/v1/simple-earn/${kind}/position`,
          { current, size: 100 },
        );
        const rows = page.rows ?? [];
        out.push(...rows.map((r) => ({ asset: r.asset, amount: Number(r.totalAmount ?? r.amount ?? 0) })));
        if (rows.length < 100) break;
      }
    }
    return out;
  }
}
