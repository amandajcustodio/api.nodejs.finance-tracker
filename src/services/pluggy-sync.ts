/**
 * Sincronização Open Finance (Meu Pluggy) → FinanceFlow.
 *
 * Contas BANK vinculadas a um Banco:
 *   - cada transação POSTED vira uma Movimentacao_Bancaria (origem PLUGGY), sem duplicar
 *     (único por banco + id_externo);
 *   - se já existir uma movimentação MANUAL equivalente (mesmo tipo e valor, ±5 dias),
 *     ela é "adotada" em vez de criar outra;
 *   - se houver exatamente UMA parcela pendente com o mesmo valor e vencimento em ±5 dias,
 *     ela é marcada como paga/recebida automaticamente (conciliação);
 *   - o saldo_atual do banco passa a ser o saldo informado pelo banco.
 * Contas CREDIT vinculadas a um Cartão:
 *   - cada compra vira uma Despesa ÚNICA no cartão, categoria "Importado", com vencimento
 *     na data da fatura (calculada pelos dias de fechamento/vencimento do cartão).
 */
import { and, between, eq, isNull, sql } from 'drizzle-orm';
import { db, type Tx } from '../db/client.js';
import {
  banco,
  cartao,
  categoria,
  despesa,
  despesaParcela,
  integracaoPluggy,
  movimentacaoBancaria,
  receita,
  receitaParcela,
} from '../db/schema.js';
import { decrypt } from '../lib/crypto.js';
import { hojeBR, money, somarMeses } from '../lib/finance.js';
import { pagarDespesaParcela, receberReceitaParcela } from './liquidacao.js';
import { PluggyClient, type PluggyAccount, type PluggyTransaction } from './pluggy-client.js';

export interface SyncSummary {
  accounts: number;
  imported: number;
  reconciled: number;
  card_expenses: number;
  errors: string[];
}

const JANELA_DIAS = 5;
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const dataBR = (iso: string) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date(iso));

export async function pluggyClientFor(userId: string) {
  const [cfg] = await db().select().from(integracaoPluggy).where(eq(integracaoPluggy.usuario_id, userId));
  if (!cfg) return null;
  return { cfg, client: new PluggyClient(cfg.client_id, decrypt(cfg.client_secret_cifrado)) };
}

export async function syncUser(userId: string): Promise<SyncSummary> {
  const summary: SyncSummary = { accounts: 0, imported: 0, reconciled: 0, card_expenses: 0, errors: [] };
  const found = await pluggyClientFor(userId);
  if (!found) return summary;
  const { cfg, client } = found;

  const desde = cfg.ultima_sincronizacao
    ? addDays(cfg.ultima_sincronizacao.toISOString().slice(0, 10), -10)
    : addDays(hojeBR(), -90);
  const ate = hojeBR();
  let consent: Date | null = null;

  for (const itemId of cfg.item_ids) {
    try {
      const item = await client.getItem(itemId);
      if (item.consentExpiresAt) {
        const exp = new Date(item.consentExpiresAt);
        if (!consent || exp < consent) consent = exp;
      }
      if (item.status === 'LOGIN_ERROR') {
        summary.errors.push(`Conexão ${item.connector?.name ?? itemId}: autorização expirada — renove no Meu Pluggy.`);
        continue;
      }
      for (const acc of await client.getAccounts(itemId)) {
        summary.accounts++;
        if (acc.type === 'BANK') await syncBankAccount(userId, client, acc, desde, ate, summary);
        else if (acc.type === 'CREDIT') await syncCardAccount(userId, client, acc, desde, ate, summary);
      }
    } catch (err) {
      summary.errors.push(`Conexão ${itemId}: ${(err as Error).message}`.slice(0, 200));
    }
  }

  await db()
    .update(integracaoPluggy)
    .set({
      ultima_sincronizacao: new Date(),
      consentimento_expira_em: consent ?? cfg.consentimento_expira_em,
      ultimo_erro: summary.errors[0]?.slice(0, 300) ?? null,
      updated_at: new Date(),
    })
    .where(eq(integracaoPluggy.id, cfg.id));
  return summary;
}

// ─── Conta corrente / poupança ──────────────────────────────────────────────
async function syncBankAccount(
  userId: string,
  client: PluggyClient,
  acc: PluggyAccount,
  desde: string,
  ate: string,
  summary: SyncSummary,
) {
  const [bank] = await db()
    .select()
    .from(banco)
    .where(and(eq(banco.usuario_id, userId), eq(banco.pluggy_account_id, acc.id)));
  if (!bank) return; // conta ainda não vinculada pelo usuário

  const txs = (await client.getTransactions(acc.id, desde, ate)).filter(
    (t) => t.status !== 'PENDING' && Math.abs(t.amount) >= 0.01,
  );
  for (const t of txs) {
    await db().transaction((tx) => importBankTransaction(tx, userId, bank.id, t, summary));
  }
  await db()
    .update(banco)
    .set({ saldo_atual: money(acc.balance), updated_at: new Date() })
    .where(eq(banco.id, bank.id));
}

async function importBankTransaction(tx: Tx, userId: string, bancoId: string, t: PluggyTransaction, summary: SyncSummary) {
  const [exists] = await tx
    .select({ id: movimentacaoBancaria.id })
    .from(movimentacaoBancaria)
    .where(and(eq(movimentacaoBancaria.banco_id, bancoId), eq(movimentacaoBancaria.id_externo, t.id)));
  if (exists) return;

  const tipo = t.type === 'CREDIT' ? 'ENTRADA' : 'SAIDA';
  const valor = money(Math.abs(t.amount));
  const data = dataBR(t.date);

  // 1) Adota uma movimentação manual equivalente, se houver.
  const [manual] = await tx
    .select()
    .from(movimentacaoBancaria)
    .where(
      and(
        eq(movimentacaoBancaria.banco_id, bancoId),
        eq(movimentacaoBancaria.origem, 'MANUAL'),
        isNull(movimentacaoBancaria.id_externo),
        eq(movimentacaoBancaria.tipo, tipo),
        eq(movimentacaoBancaria.valor, valor),
        sql`${movimentacaoBancaria.data_movimentacao}::date between ${addDays(data, -JANELA_DIAS)}::date and ${addDays(data, JANELA_DIAS)}::date`,
      ),
    )
    .limit(1);
  if (manual) {
    await tx
      .update(movimentacaoBancaria)
      .set({ origem: 'PLUGGY', id_externo: t.id, updated_at: new Date() })
      .where(eq(movimentacaoBancaria.id, manual.id));
    summary.reconciled++;
    return;
  }

  const [mov] = await tx
    .insert(movimentacaoBancaria)
    .values({
      banco_id: bancoId,
      tipo,
      valor,
      data_movimentacao: new Date(t.date),
      descricao: (t.description || 'Transação bancária').slice(0, 300),
      origem: 'PLUGGY',
      id_externo: t.id,
    })
    .returning();
  summary.imported++;

  // 2) Conciliação automática com parcela pendente (somente se o candidato for único).
  if (tipo === 'SAIDA') {
    const candidatos = await tx
      .select({ id: despesaParcela.id })
      .from(despesaParcela)
      .innerJoin(despesa, eq(despesa.id, despesaParcela.despesa_id))
      .where(
        and(
          eq(despesa.usuario_id, userId),
          eq(despesa.ativa, true),
          isNull(despesa.cartao_id), // compras no cartão são pagas pela fatura, não individualmente
          eq(despesaParcela.status, 'PENDENTE'),
          eq(despesaParcela.valor, valor),
          sql`(${despesaParcela.banco_id} is null or ${despesaParcela.banco_id} = ${bancoId})`,
          between(despesaParcela.data_vencimento, addDays(data, -JANELA_DIAS), addDays(data, JANELA_DIAS)),
        ),
      )
      .limit(2);
    if (candidatos.length === 1) {
      await pagarDespesaParcela(tx, userId, candidatos[0].id, data, bancoId, mov.id);
      summary.reconciled++;
    }
  } else {
    const candidatos = await tx
      .select({ id: receitaParcela.id })
      .from(receitaParcela)
      .innerJoin(receita, eq(receita.id, receitaParcela.receita_id))
      .where(
        and(
          eq(receita.usuario_id, userId),
          eq(receita.ativa, true),
          eq(receitaParcela.status, 'PENDENTE'),
          eq(receitaParcela.valor, valor),
          sql`(${receitaParcela.banco_id} is null or ${receitaParcela.banco_id} = ${bancoId})`,
          between(receitaParcela.data_vencimento, addDays(data, -JANELA_DIAS), addDays(data, JANELA_DIAS)),
        ),
      )
      .limit(2);
    if (candidatos.length === 1) {
      await receberReceitaParcela(tx, userId, candidatos[0].id, data, bancoId, mov.id);
      summary.reconciled++;
    }
  }
}

// ─── Cartão de crédito ──────────────────────────────────────────────────────
async function syncCardAccount(
  userId: string,
  client: PluggyClient,
  acc: PluggyAccount,
  desde: string,
  ate: string,
  summary: SyncSummary,
) {
  const [card] = await db()
    .select()
    .from(cartao)
    .where(and(eq(cartao.usuario_id, userId), eq(cartao.pluggy_account_id, acc.id)));
  if (!card) return;

  // Compras (valor positivo). Pagamentos de fatura/estornos (negativos) são ignorados aqui.
  const compras = (await client.getTransactions(acc.id, desde, ate)).filter((t) => t.amount >= 0.01);
  if (!compras.length) return;
  const categoriaId = await categoriaImportado(userId);

  for (const t of compras) {
    const inserted = await db().transaction(async (tx) => {
      const [d] = await tx
        .insert(despesa)
        .values({
          usuario_id: userId,
          categoria_id: categoriaId,
          cartao_id: card.id,
          nome: nomeCompra(t).slice(0, 140),
          tipo: 'UNICA',
          valor_total: money(t.amount),
          qtd_parcelas: 1,
          observacoes: 'Importado automaticamente via Open Finance.',
          id_externo: t.id,
        })
        .onConflictDoNothing()
        .returning();
      if (!d) return false;
      await tx.insert(despesaParcela).values({
        despesa_id: d.id,
        numero_parcela: 1,
        valor: money(t.amount),
        data_vencimento: vencimentoFatura(dataBR(t.date), card.dia_fechamento, card.dia_vencimento),
      });
      return true;
    });
    if (inserted) summary.card_expenses++;
  }
}

function nomeCompra(t: PluggyTransaction): string {
  const m = t.creditCardMetadata;
  const base = t.description || 'Compra no cartão';
  return m?.totalInstallments && m.totalInstallments > 1 ? `${base} (${m.installmentNumber}/${m.totalInstallments})` : base;
}

/** Compra antes do fechamento entra na fatura do mês; depois, na do mês seguinte. */
export function vencimentoFatura(compra: string, fechamento: number | null, vencimento: number | null): string {
  if (!fechamento || !vencimento) return compra;
  const dia = Number(compra.slice(8, 10));
  const mesFechamento = dia < fechamento ? 0 : 1;
  const mesVencimento = mesFechamento + (vencimento <= fechamento ? 1 : 0);
  return somarMeses(compra.slice(0, 8) + '01', mesVencimento, vencimento);
}

async function categoriaImportado(userId: string): Promise<string> {
  const nome = 'Importado';
  const [found] = await db()
    .select({ id: categoria.id })
    .from(categoria)
    .where(and(eq(categoria.usuario_id, userId), eq(categoria.tipo, 'DESPESA'), sql`lower(${categoria.nome}) = 'importado'`));
  if (found) return found.id;
  const [created] = await db()
    .insert(categoria)
    .values({ usuario_id: userId, nome, tipo: 'DESPESA' })
    .onConflictDoNothing()
    .returning({ id: categoria.id });
  return created?.id ?? categoriaImportado(userId);
}
