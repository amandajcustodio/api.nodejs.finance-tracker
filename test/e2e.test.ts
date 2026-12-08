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
const { hashPassword, passwordProblems } = await import('../src/auth/password.js');
const { app } = await import('../src/app.js');
const { invoiceDueDate } = await import('../src/services/pluggy-sync.js');
const { generateInstallments, todayBR } = await import('../src/lib/finance.js');

// A parcela 1 vence 30 dias atrás. Assim o PIX simulado no teste do Pluggy fica longe da
// movimentação manual de hoje (criada ao marcar a parcela 2 como paga) e o teste não depende da data.
const firstDueDate = todayBR(-30);
const daysAfterFirstDue = (n: number) =>
  new Date(Date.parse(`${firstDueDate}T15:00:00Z`) + n * 86_400_000).toISOString();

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

async function createUser(email: string, password = 'SenhaForte123') {
  const [u] = await testDb
    .insert(schema.users)
    .values({ name: email.split('@')[0], email, password_hash: await hashPassword(password) })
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
    const p = generateInstallments({ type: 'installment', totalAmount: 100, installmentCount: 3, firstDueDate: '2026-01-31', frequency: null });
    assert.deepEqual(p.map((x) => x.amount), ['33.33', '33.33', '33.34']);
    assert.deepEqual(p.map((x) => x.due_date), ['2026-01-31', '2026-02-28', '2026-03-31']);
  });
  it('exige senha com 8+ caracteres, maiúscula, minúscula, número e símbolo', () => {
    assert.equal(passwordProblems('Senh@123'), null);
    assert.equal(passwordProblems('Ação#2026'), null);
    assert.match(passwordProblems('Sh@1')!, /8 caracteres/);
    assert.match(passwordProblems('senh@123')!, /maiúscula/);
    assert.match(passwordProblems('SENH@123')!, /minúscula/);
    assert.match(passwordProblems('Senh@abc')!, /número/);
    assert.match(passwordProblems('Senha123')!, /símbolo/);
    assert.match(passwordProblems('Senha 123')!, /símbolo/); // espaço não conta como símbolo
    assert.match(passwordProblems('a')!, /8 caracteres, uma letra maiúscula, um número, um símbolo/);
  });
  it('calcula vencimento da fatura', () => {
    assert.equal(invoiceDueDate('2026-03-05', 10, 17), '2026-03-17'); // antes do fechamento
    assert.equal(invoiceDueDate('2026-03-12', 10, 17), '2026-04-17'); // depois do fechamento
    assert.equal(invoiceDueDate('2026-03-26', 28, 5), '2026-04-05'); // vence no mês seguinte ao fechamento
    assert.equal(invoiceDueDate('2026-03-26', null, null), '2026-03-26');
  });
});

describe('API', () => {
  const a = new Client();
  const b = new Client();
  let bankId = '';
  let expenseCategory = '';
  let incomeCategory = '';
  let expenseId = '';
  let installments: { id: string; amount: number; status: string }[] = [];

  it('rejeita login inválido sem revelar se o e-mail existe', async () => {
    const r1 = await a.post('/auth/login', { email: 'naoexiste@teste.com', password: 'x' });
    const r2 = await a.post('/auth/login', { email: 'amanda@teste.com', password: 'errada' });
    assert.equal(r1.status, 401);
    assert.equal(r2.status, 401);
    assert.equal(r1.body.message, r2.body.message);
  });

  it('exige autenticação', async () => {
    assert.equal((await new Client().get('/banks')).status, 401);
  });

  it('faz login e define cookies httpOnly', async () => {
    const r = await a.post('/auth/login', { email: 'AMANDA@teste.com', password: 'SenhaForte123' });
    assert.equal(r.status, 200);
    assert.equal(r.body.email, 'amanda@teste.com');
    assert.equal(r.body.password_hash, undefined);
    assert.ok(a.jar.has('ff_at') && a.jar.has('ff_rt'));
    assert.equal((await b.post('/auth/login', { email: 'outra@teste.com', password: 'SenhaForte123' })).status, 200);
  });

  it('bloqueia requisição sem header anti-CSRF ou de outra origem', async () => {
    assert.equal((await a.req('POST', '/banks', { name: 'X', initial_balance: 0 }, { 'x-requested-with': '' })).status, 403);
    assert.equal((await a.req('POST', '/banks', { name: 'X', initial_balance: 0 }, { origin: 'https://evil.com' })).status, 403);
  });

  it('valida entrada e rejeita campos desconhecidos', async () => {
    assert.equal((await a.post('/banks', { name: '', initial_balance: 0 })).status, 400);
    assert.equal((await a.post('/banks', { name: 'X', initial_balance: 0, user_id: 'hack' })).status, 400);
  });

  it('cria banco e categorias', async () => {
    const bank = await a.post('/banks', { name: 'Nubank', initial_balance: 1000 });
    assert.equal(bank.status, 201);
    assert.equal(bank.body.current_balance, 1000);
    bankId = bank.body.id;
    expenseCategory = (await a.post('/categories', { name: 'Eletrônicos', type: 'expense' })).body.id;
    incomeCategory = (await a.post('/categories', { name: 'Salário', type: 'income' })).body.id;
    assert.equal((await a.post('/categories', { name: 'eletrônicos', type: 'expense' })).status, 409);
  });

  it('isola dados entre usuários', async () => {
    assert.equal((await b.patch(`/banks/${bankId}`, { name: 'Roubado' })).status, 404);
    assert.equal((await b.get('/banks')).body.length, 0);
    const r = await b.post('/expenses', {
      name: 'X', category_id: expenseCategory, type: 'one_time', total_amount: 10,
      first_due_date: '2026-01-01', installment_count: 1, frequency: null, credit_card_id: null, notes: null,
    });
    assert.equal(r.status, 404);
  });

  it('cria despesa parcelada com parcelas geradas no servidor', async () => {
    const r = await a.post('/expenses', {
      name: 'Notebook', category_id: expenseCategory, type: 'installment', total_amount: 6000,
      first_due_date: firstDueDate, installment_count: 10, frequency: null, credit_card_id: null, notes: null,
    });
    assert.equal(r.status, 201);
    expenseId = r.body.expense.id;
    installments = r.body.installments;
    assert.equal(installments.length, 10);
    assert.ok(installments.every((p) => p.amount === 600 && p.status === 'pending'));
    assert.equal((await a.post('/expenses', { ...r.body.expense, category_id: incomeCategory })).status, 400);
  });

  it('paga parcela: cria saída e debita o saldo; não paga duas vezes', async () => {
    const r = await a.post(`/expenses/installments/${installments[0].id}/pay`, { payment_date: '2026-12-10', bank_id: bankId });
    assert.equal(r.status, 200);
    assert.equal(r.body.expense_installments[0].status, 'paid');
    assert.equal(r.body.bank_transactions[0].type, 'expense');
    assert.equal(r.body.banks[0].current_balance, 400);
    assert.equal((await a.post(`/expenses/installments/${installments[0].id}/pay`, { payment_date: '2026-12-10', bank_id: bankId })).status, 400);
    assert.equal((await b.post(`/expenses/installments/${installments[1].id}/pay`, { payment_date: '2026-12-10', bank_id: bankId })).status, 404);
  });

  it('estorna pagamento: remove movimentação e devolve saldo', async () => {
    const r = await a.post(`/expenses/installments/${installments[0].id}/reverse`);
    assert.equal(r.status, 200);
    assert.equal(r.body.expense_installments[0].status, 'pending');
    assert.equal(r.body.banks[0].current_balance, 1000);
    assert.equal(r.body.removed_transaction_ids.length, 1);
  });

  it('edita parcela com escopo "atual e próximas" sem alterar a despesa mãe', async () => {
    const r = await a.patch(`/expenses/installments/${installments[7].id}`, { amount: 550, due_date: '2027-07-15', scope: 'current_and_next' });
    assert.equal(r.status, 200);
    const changed = r.body.expense_installments as { installment_number: number; amount: number; due_date: string }[];
    assert.deepEqual(changed.map((p) => p.installment_number).sort((x, y) => x - y), [8, 9, 10]);
    assert.ok(changed.every((p) => p.amount === 550 && p.due_date.endsWith('-15')));
    const all = (await a.get('/expenses/installments')).body as { amount: number }[];
    assert.equal(all.filter((p) => p.amount === 600).length, 7);
    const exp = (await a.get('/expenses')).body.find((e: { id: string }) => e.id === expenseId);
    assert.equal(exp.total_amount, 6000);
  });

  it('marca como paga pela edição de status usando o banco informado', async () => {
    const r = await a.patch(`/expenses/installments/${installments[1].id}`, { status: 'paid', bank_id: bankId, scope: 'current' });
    assert.equal(r.status, 200);
    assert.ok(r.body.expense_installments.some((p: { status: string }) => p.status === 'paid'));
    assert.equal(r.body.banks[0].current_balance, 400);
  });

  it('cancela parcela pendente', async () => {
    const r = await a.post(`/expenses/installments/${installments[2].id}/cancel`);
    assert.equal(r.body.expense_installments[0].status, 'canceled');
    assert.equal((await a.post(`/expenses/installments/${installments[2].id}/cancel`)).status, 400);
  });

  it('receita fixa gera 24 ocorrências e recebimento credita o saldo', async () => {
    const r = await a.post('/incomes', {
      name: 'Salário', category_id: incomeCategory, type: 'fixed', total_amount: 5000,
      first_due_date: '2026-12-05', installment_count: 1, frequency: 'monthly', notes: null,
    });
    assert.equal(r.status, 201);
    assert.equal(r.body.installments.length, 24);
    const rec = await a.post(`/incomes/installments/${r.body.installments[0].id}/receive`, { payment_date: '2026-12-05', bank_id: bankId });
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
    assert.equal((await a.post('/credit-cards', { nickname: 'Roxinho', number: 1234, limit: 5000, bank_id: bankId, closing_day: 32, due_day: 5 })).status, 400);
    assert.equal((await b.post('/credit-cards', { nickname: 'X', number: null, limit: null, bank_id: bankId, closing_day: 1, due_day: 5 })).status, 404);
    const ok = await a.post('/credit-cards', { nickname: 'Roxinho', number: 1234, limit: 5000, bank_id: bankId, closing_day: 3, due_day: 10 });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.number, 1234);
  });

  it('sincroniza Open Finance (Pluggy simulado): importa, deduplica e concilia', async () => {
    const realFetch = globalThis.fetch;
    const tx = [
      { id: 'tx-1', accountId: 'acc-bank', description: 'PIX Notebook', date: daysAfterFirstDue(1), amount: -600, type: 'DEBIT', status: 'POSTED' },
      { id: 'tx-2', accountId: 'acc-bank', description: 'Padaria', date: daysAfterFirstDue(2), amount: -15.5, type: 'DEBIT', status: 'POSTED' },
      { id: 'tx-3', accountId: 'acc-bank', description: 'Pendente', date: daysAfterFirstDue(2), amount: -1, type: 'DEBIT', status: 'PENDING' },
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
      assert.equal((await a.put('/integrations/pluggy', { client_id: 'client-123456', client_secret: 'secret-abcdef', item_ids: ['item-123456'] })).status, 204);
      const status = await a.get('/integrations/pluggy');
      assert.equal(status.body.configured, true);
      assert.equal(JSON.stringify(status.body).includes('secret-abcdef'), false);
      const [row] = await testDb.select().from(schema.pluggyIntegrations);
      assert.ok(!row.client_secret_encrypted.includes('secret-abcdef'), 'segredo deve estar cifrado');

      const accounts = await a.get('/integrations/pluggy/accounts');
      assert.equal(accounts.body[0].linked_id, null);
      assert.equal((await a.put('/integrations/pluggy/accounts/acc-bank', { type: 'bank', target_id: bankId })).status, 200);

      const s1 = await a.post('/integrations/pluggy/sync');
      assert.equal(s1.body.imported, 2);
      assert.equal(s1.body.reconciled, 1); // PIX de 600 um dia após o vencimento → parcela 1
      const s2 = await a.post('/integrations/pluggy/sync');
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
    assert.equal((await new Client().get('/cron/daily')).status, 401);
    const ok = await new Client().req('GET', '/cron/daily', undefined, { authorization: `Bearer ${'c'.repeat(40)}` });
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
    assert.equal((await a.get('/banks')).status, 401);
  });

  it('logout invalida a sessão no servidor imediatamente', async () => {
    const c = new Client();
    await c.post('/auth/login', { email: 'outra@teste.com', password: 'SenhaForte123' });
    const stolenAccess = c.jar.get('ff_at')!;
    await c.post('/auth/logout');
    const attacker = new Client();
    attacker.jar.set('ff_at', stolenAccess);
    assert.equal((await attacker.get('/banks')).status, 401);
  });

  it('bloqueia a conta após 5 tentativas erradas', async () => {
    await createUser('alvo@teste.com');
    const c = new Client();
    for (let i = 0; i < 5; i++) await c.post('/auth/login', { email: 'alvo@teste.com', password: 'errada' });
    const r = await c.post('/auth/login', { email: 'alvo@teste.com', password: 'SenhaForte123' });
    assert.equal(r.status, 429);
  });

  it('cadastra novo usuário, já logado e com categorias padrão', async () => {
    const c = new Client();
    const r = await c.post('/auth/register', { name: 'Nova Pessoa', email: ' Nova@Teste.com ', password: 'Nov@Senha1' });
    assert.equal(r.status, 201);
    assert.equal(r.body.email, 'nova@teste.com');
    assert.equal(r.body.password_hash, undefined);
    assert.ok(c.jar.has('ff_at') && c.jar.has('ff_rt'), 'já entra logado');
    const boot = (await c.get('/bootstrap')).body;
    assert.equal(boot.categories.length, 12);
    assert.equal(boot.banks.length, 0, 'não vê dados de outros usuários');
    assert.equal((await new Client().post('/auth/login', { email: 'nova@teste.com', password: 'Nov@Senha1' })).status, 200);
  });

  it('cadastro valida senha, e-mail, campos extras e e-mail repetido', async () => {
    const c = new Client();
    const base = { name: 'Fulana', email: 'fulana@teste.com', password: 'Fulan@123' };
    const weak = await c.post('/auth/register', { ...base, password: 'fraca' });
    assert.equal(weak.status, 400);
    assert.match(weak.body.message, /maiúscula/);
    assert.equal((await c.post('/auth/register', { ...base, email: 'nao-e-email' })).status, 400);
    assert.equal((await c.post('/auth/register', { ...base, name: '  ' })).status, 400);
    assert.equal((await c.post('/auth/register', { ...base, active: true })).status, 400);
    assert.equal((await c.post('/auth/register', { ...base, email: 'AMANDA@teste.com' })).status, 409);
    assert.equal(c.jar.size, 0, 'cadastro recusado não cria sessão');
  });
});
