/**
 * Teste de ponta a ponta da API com um Postgres em memória (PGlite) — não precisa do Neon.
 *   npm test
 */
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = 'postgres://test@localhost/test';
process.env.JWT_SECRET = randomBytes(32).toString('base64');
process.env.ENCRYPTION_KEY = randomBytes(32).toString('base64');
process.env.APP_ORIGINS = 'http://localhost:4200';
process.env.CRON_SECRET = 'c'.repeat(40);

const { setDbForTests } = await import('../src/db/client.js');
const schema = await import('../src/db/schema.js');
const { hashPassword } = await import('../src/auth/password.js');
const { app } = await import('../src/app.js');
const { vencimentoFatura } = await import('../src/services/pluggy-sync.js');
const { gerarParcelas } = await import('../src/lib/finance.js');

const pg = new PGlite();
const testDb = drizzle(pg, { schema });

class Client {
  jar = new Map<string, string>();
  async req(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await app.request(`/api${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        origin: 'http://localhost:4200',
        'x-requested-with': 'FinanceFlow',
        cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join('; '),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const [k, ...v] = pair.split('=');
      const value = v.join('=');
      if (!value || /max-age=0/i.test(line)) this.jar.delete(k);
      else this.jar.set(k, value);
    }
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }
  get = (p: string) => this.req('GET', p);
  post = (p: string, b?: unknown) => this.req('POST', p, b ?? {});
  patch = (p: string, b: unknown) => this.req('PATCH', p, b);
  put = (p: string, b: unknown) => this.req('PUT', p, b);
  del = (p: string, b?: unknown) => this.req('DELETE', p, b);
}

async function createUser(email: string, senha = 'SenhaForte123') {
  const [u] = await testDb
    .insert(schema.usuario)
    .values({ nome: email.split('@')[0], email, senha: await hashPassword(senha) })
    .returning();
  return u;
}

before(async () => {
  const dir = new URL('../drizzle/', import.meta.url);
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    for (const stmt of readFileSync(new URL(file, dir), 'utf8').split('--> statement-breakpoint')) {
      if (stmt.trim()) await pg.exec(stmt);
    }
  }
  setDbForTests(testDb);
  await createUser('amanda@teste.com');
  await createUser('outra@teste.com');
});
after(() => pg.close());

describe('regras financeiras', () => {
  it('divide parcelas em centavos sem perder valor', () => {
    const p = gerarParcelas({ tipo: 'PARCELADA', valorTotal: 100, qtdParcelas: 3, primeiroVencimento: '2026-01-31', periodicidade: null });
    assert.deepEqual(p.map((x) => x.valor), ['33.33', '33.33', '33.34']);
    assert.deepEqual(p.map((x) => x.data_vencimento), ['2026-01-31', '2026-02-28', '2026-03-31']);
  });
  it('calcula vencimento da fatura', () => {
    assert.equal(vencimentoFatura('2026-03-05', 10, 17), '2026-03-17'); // antes do fechamento
    assert.equal(vencimentoFatura('2026-03-12', 10, 17), '2026-04-17'); // depois do fechamento
    assert.equal(vencimentoFatura('2026-03-26', 28, 5), '2026-04-05'); // vence no mês seguinte ao fechamento
    assert.equal(vencimentoFatura('2026-03-26', null, null), '2026-03-26');
  });
});

describe('API', () => {
  const a = new Client();
  const b = new Client();
  let bankId = '';
  let catDespesa = '';
  let catReceita = '';
  let expenseId = '';
  let parcelas: { id: string; amount: number; status: string }[] = [];

  it('rejeita login inválido sem revelar se o e-mail existe', async () => {
    const r1 = await a.post('/auth/login', { email: 'naoexiste@teste.com', password: 'x' });
    const r2 = await a.post('/auth/login', { email: 'amanda@teste.com', password: 'errada' });
    assert.equal(r1.status, 401);
    assert.equal(r2.status, 401);
    assert.equal(r1.body.message, r2.body.message);
  });

  it('exige autenticação', async () => {
    assert.equal((await new Client().get('/bancos')).status, 401);
  });

  it('faz login e define cookies httpOnly', async () => {
    const r = await a.post('/auth/login', { email: 'AMANDA@teste.com', password: 'SenhaForte123' });
    assert.equal(r.status, 200);
    assert.equal(r.body.email, 'amanda@teste.com');
    assert.equal(r.body.senha, undefined);
    assert.ok(a.jar.has('ff_at') && a.jar.has('ff_rt'));
    assert.equal((await b.post('/auth/login', { email: 'outra@teste.com', password: 'SenhaForte123' })).status, 200);
  });

  it('bloqueia requisição sem header anti-CSRF ou de outra origem', async () => {
    assert.equal((await a.req('POST', '/bancos', { name: 'X', initial_balance: 0 }, { 'x-requested-with': '' })).status, 403);
    assert.equal((await a.req('POST', '/bancos', { name: 'X', initial_balance: 0 }, { origin: 'https://evil.com' })).status, 403);
  });

  it('valida entrada e rejeita campos desconhecidos', async () => {
    assert.equal((await a.post('/bancos', { name: '', initial_balance: 0 })).status, 400);
    assert.equal((await a.post('/bancos', { name: 'X', initial_balance: 0, usuario_id: 'hack' })).status, 400);
  });

  it('cria banco e categorias', async () => {
    const bank = await a.post('/bancos', { name: 'Nubank', initial_balance: 1000 });
    assert.equal(bank.status, 201);
    assert.equal(bank.body.current_balance, 1000);
    bankId = bank.body.id;
    catDespesa = (await a.post('/categorias', { name: 'Eletrônicos', type: 'expense' })).body.id;
    catReceita = (await a.post('/categorias', { name: 'Salário', type: 'income' })).body.id;
    assert.equal((await a.post('/categorias', { name: 'eletrônicos', type: 'expense' })).status, 409);
  });

  it('isola dados entre usuários', async () => {
    assert.equal((await b.patch(`/bancos/${bankId}`, { name: 'Roubado' })).status, 404);
    assert.equal((await b.get('/bancos')).body.length, 0);
    const r = await b.post('/despesas', {
      name: 'X', category_id: catDespesa, type: 'one_time', total_amount: 10,
      first_due_date: '2026-01-01', installment_count: 1, frequency: null, credit_card_id: null, notes: null,
    });
    assert.equal(r.status, 404);
  });

  it('cria despesa parcelada com parcelas geradas no servidor', async () => {
    const r = await a.post('/despesas', {
      name: 'Notebook', category_id: catDespesa, type: 'installment', total_amount: 6000,
      first_due_date: '2026-12-10', installment_count: 10, frequency: null, credit_card_id: null, notes: null,
    });
    assert.equal(r.status, 201);
    expenseId = r.body.expense.id;
    parcelas = r.body.installments;
    assert.equal(parcelas.length, 10);
    assert.ok(parcelas.every((p) => p.amount === 600 && p.status === 'pending'));
    assert.equal((await a.post('/despesas', { ...r.body.expense, category_id: catReceita })).status, 400);
  });

  it('paga parcela: cria SAIDA e debita o saldo; não paga duas vezes', async () => {
    const r = await a.post(`/despesas/parcelas/${parcelas[0].id}/pagar`, { payment_date: '2026-12-10', bank_id: bankId });
    assert.equal(r.status, 200);
    assert.equal(r.body.expense_installments[0].status, 'paid');
    assert.equal(r.body.bank_transactions[0].type, 'expense');
    assert.equal(r.body.banks[0].current_balance, 400);
    assert.equal((await a.post(`/despesas/parcelas/${parcelas[0].id}/pagar`, { payment_date: '2026-12-10', bank_id: bankId })).status, 400);
    assert.equal((await b.post(`/despesas/parcelas/${parcelas[1].id}/pagar`, { payment_date: '2026-12-10', bank_id: bankId })).status, 404);
  });

  it('estorna pagamento: remove movimentação e devolve saldo', async () => {
    const r = await a.post(`/despesas/parcelas/${parcelas[0].id}/estornar`);
    assert.equal(r.status, 200);
    assert.equal(r.body.expense_installments[0].status, 'pending');
    assert.equal(r.body.banks[0].current_balance, 1000);
    assert.equal(r.body.removed_transaction_ids.length, 1);
  });

  it('edita parcela com escopo "atual e próximas" sem alterar a despesa mãe', async () => {
    const r = await a.patch(`/despesas/parcelas/${parcelas[7].id}`, { amount: 550, due_date: '2027-07-15', scope: 'current_and_next' });
    assert.equal(r.status, 200);
    const changed = r.body.expense_installments as { installment_number: number; amount: number; due_date: string }[];
    assert.deepEqual(changed.map((p) => p.installment_number).sort((x, y) => x - y), [8, 9, 10]);
    assert.ok(changed.every((p) => p.amount === 550 && p.due_date.endsWith('-15')));
    const all = (await a.get('/despesas/parcelas')).body as { amount: number }[];
    assert.equal(all.filter((p) => p.amount === 600).length, 7);
    const exp = (await a.get('/despesas')).body.find((e: { id: string }) => e.id === expenseId);
    assert.equal(exp.total_amount, 6000);
  });

  it('marca como paga pela edição de status usando o banco informado', async () => {
    const r = await a.patch(`/despesas/parcelas/${parcelas[1].id}`, { status: 'paid', bank_id: bankId, scope: 'current' });
    assert.equal(r.status, 200);
    assert.ok(r.body.expense_installments.some((p: { status: string }) => p.status === 'paid'));
    assert.equal(r.body.banks[0].current_balance, 400);
  });

  it('cancela parcela pendente', async () => {
    const r = await a.post(`/despesas/parcelas/${parcelas[2].id}/cancelar`);
    assert.equal(r.body.expense_installments[0].status, 'canceled');
    assert.equal((await a.post(`/despesas/parcelas/${parcelas[2].id}/cancelar`)).status, 400);
  });

  it('receita fixa gera 24 ocorrências e recebimento credita o saldo', async () => {
    const r = await a.post('/receitas', {
      name: 'Salário', category_id: catReceita, type: 'fixed', total_amount: 5000,
      first_due_date: '2026-12-05', installment_count: 1, frequency: 'monthly', notes: null,
    });
    assert.equal(r.status, 201);
    assert.equal(r.body.installments.length, 24);
    const rec = await a.post(`/receitas/parcelas/${r.body.installments[0].id}/receber`, { payment_date: '2026-12-05', bank_id: bankId });
    assert.equal(rec.body.banks[0].current_balance, 5400);
    assert.equal(rec.body.bank_transactions[0].type, 'income');
  });

  it('bootstrap devolve todos os dados do usuário no formato do frontend', async () => {
    const r = await a.get('/bootstrap');
    assert.equal(r.status, 200);
    for (const k of ['banks', 'categories', 'credit_cards', 'expenses', 'expense_installments', 'incomes', 'income_installments', 'bank_transactions']) {
      assert.ok(Array.isArray(r.body[k]), k);
    }
    assert.equal(r.body.bank_transactions.length, 2);
    assert.equal((await b.get('/bootstrap')).body.expenses.length, 0);
  });

  it('cartão valida dias e isola banco de outro usuário', async () => {
    assert.equal((await a.post('/cartoes', { nickname: 'Roxinho', number: 1234, limit: 5000, bank_id: bankId, closing_day: 32, due_day: 5 })).status, 400);
    assert.equal((await b.post('/cartoes', { nickname: 'X', number: null, limit: null, bank_id: bankId, closing_day: 1, due_day: 5 })).status, 404);
    const ok = await a.post('/cartoes', { nickname: 'Roxinho', number: 1234, limit: 5000, bank_id: bankId, closing_day: 3, due_day: 10 });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.number, 1234);
  });

  it('sincroniza Open Finance (Pluggy simulado): importa, deduplica e concilia', async () => {
    const realFetch = globalThis.fetch;
    const tx = [
      { id: 'tx-1', accountId: 'acc-bank', description: 'PIX Notebook', date: '2026-12-11T15:00:00Z', amount: -600, type: 'DEBIT', status: 'POSTED' },
      { id: 'tx-2', accountId: 'acc-bank', description: 'Padaria', date: '2026-12-12T15:00:00Z', amount: -15.5, type: 'DEBIT', status: 'POSTED' },
      { id: 'tx-3', accountId: 'acc-bank', description: 'Pendente', date: '2026-12-12T15:00:00Z', amount: -1, type: 'DEBIT', status: 'PENDING' },
    ];
    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input);
      const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });
      if (url.endsWith('/auth')) return json({ apiKey: 'k' });
      if (url.includes('/items/')) return json({ id: 'item-123456', status: 'UPDATED', consentExpiresAt: '2027-12-01T00:00:00Z' });
      if (url.includes('/accounts')) return json({ results: [{ id: 'acc-bank', itemId: 'item-123456', type: 'BANK', subtype: 'CHECKING_ACCOUNT', name: 'Conta', balance: 4784.5 }] });
      if (url.includes('/v2/transactions')) return json({ results: tx, next: null });
      return new Response('{}', { status: 404 });
    }) as typeof fetch;
    try {
      assert.equal((await a.put('/integracoes/pluggy', { client_id: 'client-123456', client_secret: 'secret-abcdef', item_ids: ['item-123456'] })).status, 204);
      const status = await a.get('/integracoes/pluggy');
      assert.equal(status.body.configured, true);
      assert.equal(JSON.stringify(status.body).includes('secret-abcdef'), false);
      const [row] = await testDb.select().from(schema.integracaoPluggy);
      assert.ok(!row.client_secret_cifrado.includes('secret-abcdef'), 'segredo deve estar cifrado');

      const contas = await a.get('/integracoes/pluggy/contas');
      assert.equal(contas.body[0].linked_id, null);
      assert.equal((await a.put('/integracoes/pluggy/contas/acc-bank', { type: 'bank', target_id: bankId })).status, 200);

      const s1 = await a.post('/integracoes/pluggy/sincronizar');
      assert.equal(s1.body.imported, 2);
      assert.equal(s1.body.reconciled, 1); // PIX de 600 em 11/12 → parcela 1 (vence 10/12)
      const s2 = await a.post('/integracoes/pluggy/sincronizar');
      assert.equal(s2.body.imported, 0, 'não duplica');

      const boot = (await a.get('/bootstrap')).body;
      assert.equal(boot.banks[0].current_balance, 4784.5, 'saldo vem do banco');
      const pix = boot.bank_transactions.find((t: { description: string }) => t.description === 'PIX Notebook');
      assert.equal(pix.source, 'pluggy');
      assert.ok(pix.expense_installment_id, 'conciliada com a parcela pendente');
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('cron exige segredo', async () => {
    assert.equal((await new Client().get('/cron/diario')).status, 401);
    const ok = await new Client().req('GET', '/cron/diario', undefined, { authorization: `Bearer ${'c'.repeat(40)}` });
    assert.equal(ok.status, 200);
  });

  it('rotaciona refresh token e detecta reutilização', async () => {
    const old = a.jar.get('ff_rt')!;
    assert.equal((await a.post('/auth/refresh')).status, 204);
    assert.notEqual(a.jar.get('ff_rt'), old);
    const thief = new Client();
    thief.jar.set('ff_rt', old);
    assert.equal((await thief.post('/auth/refresh')).status, 401);
    // reutilização derrubou todas as sessões, inclusive a legítima
    assert.equal((await a.get('/bancos')).status, 401);
  });

  it('logout invalida a sessão no servidor imediatamente', async () => {
    const c = new Client();
    await c.post('/auth/login', { email: 'outra@teste.com', password: 'SenhaForte123' });
    const stolenAccess = c.jar.get('ff_at')!;
    await c.post('/auth/logout');
    const attacker = new Client();
    attacker.jar.set('ff_at', stolenAccess);
    assert.equal((await attacker.get('/bancos')).status, 401);
  });

  it('bloqueia a conta após 5 tentativas erradas', async () => {
    await createUser('alvo@teste.com');
    const c = new Client();
    for (let i = 0; i < 5; i++) await c.post('/auth/login', { email: 'alvo@teste.com', password: 'errada' });
    const r = await c.post('/auth/login', { email: 'alvo@teste.com', password: 'SenhaForte123' });
    assert.equal(r.status, 429);
  });
});
