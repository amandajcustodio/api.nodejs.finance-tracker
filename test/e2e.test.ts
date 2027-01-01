/**
 * Teste de ponta a ponta da API com um Postgres em memória (PGlite) — não precisa do Neon.
 *   npm test
 */
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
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
const { invoiceDueDate, isInternalTransfer, planCardPurchase, purchaseBaseName } = await import('../src/services/pluggy-sync.js');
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
  it('reconhece transferências internas (não viram despesa/receita)', () => {
    for (const d of ['PAGAMENTO FATURA CARTAO', 'PAG FAT CARTAO 1234', 'Pagamento de cartão de crédito', 'APLICACAO CDB', 'RESGATE POUPANCA', 'TRANSF ENTRE CONTAS']) {
      assert.equal(isInternalTransfer({ description: d }), true, d);
    }
    for (const d of ['COMPRA CARTAO DEB MC 27/12 SUPERFOODS', 'PIX ENVIADO Mercado Pago', 'JUROS SALDO UTILIZ ATE LIMITE', 'PIX RECEBIDO']) {
      assert.equal(isInternalTransfer({ description: d }), false, d);
    }
    assert.equal(isInternalTransfer({ description: 'PIX ENVIADO', category: 'Credit card payment' }), true);
  });

  it('compra parcelada no cartão gera todas as parcelas, inclusive as futuras', () => {
    assert.equal(purchaseBaseName('LOJA X PARC 02/10'), 'LOJA X');
    assert.equal(purchaseBaseName('Loja X - Parcela 3 de 10'), 'Loja X');
    assert.equal(purchaseBaseName('AMAZON 04/12'), 'AMAZON');
    const t = (n: number, date: string, purchaseDate = '2026-03-10T12:00:00Z') => ({
      id: `t${n}`, accountId: 'c', description: `LOJA X PARC ${String(n).padStart(2, '0')}/10`, date, amount: 100,
      type: 'DEBIT' as const, creditCardMetadata: { installmentNumber: n, totalInstallments: 10, purchaseDate },
    });
    // Parcela 2 lançada na fatura seguinte (fecha dia 5, vence dia 12).
    const p2 = planCardPurchase(t(2, '2026-04-10T12:00:00Z'), 'card', 5, 12, '2026-04-20');
    assert.equal(p2.installments.length, 10);
    assert.equal(p2.total, 1000);
    assert.equal(p2.name, 'LOJA X (10x)');
    assert.equal(p2.installments[0].due_date, '2026-04-12');
    assert.equal(p2.installments[1].due_date, '2026-05-12');
    assert.equal(p2.installments[9].due_date, '2027-01-12');
    assert.equal(p2.installments[0].status, 'paid', 'fatura já vencida');
    assert.equal(p2.installments[1].status, 'pending');
    // A parcela 3, no mês seguinte, é a mesma compra.
    const p3 = planCardPurchase(t(3, '2026-05-10T12:00:00Z'), 'card', 5, 12, '2026-05-20');
    assert.equal(p3.externalId, p2.externalId);
    assert.equal(p3.installments[2].due_date, '2026-06-12');
    // Banco que repete a data da compra em todas as parcelas.
    const same = planCardPurchase(t(4, '2026-03-10T12:00:00Z'), 'card', 5, 12, '2026-04-20');
    assert.equal(same.externalId, p2.externalId);
    assert.equal(same.installments[0].due_date, '2026-04-12');
    assert.ok(p2.externalId.length <= 64);
    // À vista continua uma parcela só, com o id da transação.
    const single = planCardPurchase({ ...t(1, '2026-04-10T12:00:00Z'), creditCardMetadata: null, description: 'Mercado' }, 'card', 5, 12, '2026-04-20');
    assert.equal(single.externalId, 't1');
    assert.equal(single.installments.length, 1);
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
  let investmentId = '';
  let husbandId = '';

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

  it('despesa fixa com data final: gera até a data e permite encurtar ou estender', async () => {
    const bad = await a.post('/expenses', {
      name: 'Academia', category_id: expenseCategory, type: 'fixed', total_amount: 120, credit_card_id: null,
      first_due_date: '2027-01-10', end_date: '2026-12-01', installment_count: 1, frequency: 'monthly', notes: null,
    });
    assert.equal(bad.status, 400);
    const r = await a.post('/expenses', {
      name: 'Academia', category_id: expenseCategory, type: 'fixed', total_amount: 120, credit_card_id: null,
      first_due_date: '2027-01-10', end_date: '2027-06-30', installment_count: 1, frequency: 'monthly', notes: null,
    });
    assert.equal(r.status, 201);
    assert.equal(r.body.installments.length, 6);
    assert.equal(r.body.expense.installment_count, 6);
    assert.equal(r.body.installments.at(-1).due_date, '2027-06-10');
    const id = r.body.expense.id;
    await a.post(`/expenses/installments/${r.body.installments[0].id}/pay`, { payment_date: '2027-01-10', bank_id: bankId });

    const shorter = await a.put(`/expenses/${id}/end-date`, { end_date: '2027-03-15' });
    assert.equal(shorter.status, 200);
    assert.equal(shorter.body.removed_expense_installment_ids.length, 3);
    assert.equal(shorter.body.expenses[0].installment_count, 3);

    const longer = await a.put(`/expenses/${id}/end-date`, { end_date: '2027-05-10' });
    assert.deepEqual(longer.body.expense_installments.map((p: { installment_number: number; due_date: string }) => [p.installment_number, p.due_date]), [[4, '2027-04-10'], [5, '2027-05-10']]);
    assert.equal(longer.body.expenses[0].installment_count, 5);

    // A paga nunca some: data final antes do primeiro vencimento é recusada.
    assert.equal((await a.put(`/expenses/${id}/end-date`, { end_date: '2026-12-31' })).status, 400);
    assert.equal((await b.put(`/expenses/${id}/end-date`, { end_date: '2027-05-10' })).status, 404);
    const all = (await a.get('/expenses/installments')).body.filter((p: { expense_id: string }) => p.expense_id === id);
    assert.equal(all.length, 5);
    assert.equal(all.filter((p: { status: string }) => p.status === 'paid').length, 1);
    // Reverte o pagamento para não afetar o saldo esperado nos próximos testes.
    await a.post(`/expenses/installments/${r.body.installments[0].id}/reverse`);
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

  it('investimentos: cria com aporte inicial (com e sem banco), valida e isola', async () => {
    const base = {
      name: 'CDB Banco X', type: 'fixed_income', bank_id: bankId, institution_name: null, goal_id: null,
      invested_amount: 1000, current_value: null, quantity: null, debit_bank_id: bankId,
      start_date: '2026-01-10', maturity_date: '2028-01-10', indexer: 'cdi', rate: 110, liquidity: 'at_maturity',
      liquidity_days: null, risk: 'low', tax_exempt: false, ticker: null, auto_quote: false, notes: null,
    };
    const r = await a.post('/investments', base);
    assert.equal(r.status, 201);
    const inv = r.body.investments[0];
    investmentId = inv.id;
    assert.equal(inv.invested_amount, 1000);
    assert.equal(inv.current_value, 1000);
    assert.equal(inv.rate, 110);
    assert.equal(r.body.investment_movements.length, 1);
    assert.equal(r.body.bank_transactions[0].investment_movement_id, r.body.investment_movements[0].id);
    assert.equal(r.body.banks[0].current_balance, 4400, 'aporte inicial sai do banco');

    assert.equal((await a.post('/investments', { ...base, invested_amount: 0 })).status, 400);
    assert.equal((await a.post('/investments', { ...base, type: 'loteria' })).status, 400);
    assert.equal((await a.post('/investments', { ...base, maturity_date: '2025-01-01' })).status, 400);
    assert.equal((await a.post('/investments', { ...base, user_id: 'hack' })).status, 400);
    assert.equal((await a.post('/investments', { ...base, auto_quote: true, ticker: 'ABC' })).status, 400, 'renda fixa sem cotação');
    assert.equal((await b.post('/investments', base)).status, 404, 'banco de outro usuário');
    assert.equal((await b.patch(`/investments/${investmentId}`, { current_value: 1 })).status, 404);
    assert.equal((await b.get('/investments')).body.length, 0);

    const up = await a.patch(`/investments/${investmentId}`, { current_value: 1100 });
    assert.equal(up.status, 200);
    assert.equal(up.body.investments[0].current_value, 1100);
    assert.equal(up.body.investments[0].invested_amount, 1000);
    assert.equal(up.body.investment_valuations[0].value, 1100);
    assert.equal((await a.patch(`/investments/${investmentId}`, { invested_amount: 5 })).status, 400, 'custo só muda por movimento');
    assert.equal((await a.patch(`/investments/${investmentId}`, { maturity_date: '2025-01-01' })).status, 400);
  });

  it('investimentos: resgate reduz custo na proporção; proventos; excluir desfaz tudo', async () => {
    const mv = (body: object) => a.post(`/investments/${investmentId}/movements`, { quantity: null, notes: null, ...body });
    const w = await mv({ type: 'withdrawal', date: '2026-06-01', amount: 550, bank_id: null });
    assert.equal(w.status, 201);
    assert.equal(w.body.investments[0].current_value, 550);
    assert.equal(w.body.investments[0].invested_amount, 500, 'resgatou 50% → custo cai 50%');
    assert.equal(w.body.banks, undefined, 'sem banco não mexe em saldo');

    const inc = await mv({ type: 'income', date: '2026-06-02', amount: 20, bank_id: bankId });
    assert.equal(inc.body.investments[0].total_income, 20);
    assert.equal(inc.body.banks[0].current_balance, 4420);

    assert.equal((await mv({ type: 'withdrawal', date: '2026-06-01', amount: 9999, bank_id: null })).status, 400);
    assert.equal((await mv({ type: 'contribution', date: '2099-01-01', amount: 10, bank_id: null })).status, 400);
    assert.equal((await b.post(`/investments/${investmentId}/movements`, { type: 'income', date: '2026-06-01', amount: 1, quantity: null, bank_id: null, notes: null })).status, 404);
    assert.equal((await b.req('DELETE', `/investments/movements/${w.body.investment_movements[0].id}`)).status, 404);

    const d1 = await a.req('DELETE', `/investments/movements/${w.body.investment_movements[0].id}`);
    assert.equal(d1.status, 200);
    assert.equal(d1.body.investments[0].current_value, 1100);
    assert.equal(d1.body.investments[0].invested_amount, 1000);
    const d2 = await a.req('DELETE', `/investments/movements/${inc.body.investment_movements[0].id}`);
    assert.equal(d2.body.investments[0].total_income, 0);
    assert.equal(d2.body.removed_transaction_ids.length, 1);
    assert.equal(d2.body.banks[0].current_balance, 4400, 'devolve o saldo');
  });

  it('investimentos: cripto sem banco e cotação automática (Binance simulada)', async () => {
    const realFetch = globalThis.fetch;
    const r = await a.post('/investments', {
      name: 'Bitcoin', type: 'crypto', bank_id: null, institution_name: 'Binance', goal_id: null,
      invested_amount: 500, current_value: null, quantity: 0.01, debit_bank_id: null,
      start_date: '2026-02-01', maturity_date: null, indexer: null, rate: null, liquidity: 'daily',
      liquidity_days: null, risk: 'high', tax_exempt: false, ticker: 'btc', auto_quote: true, notes: null,
    });
    assert.equal(r.status, 201);
    assert.equal(r.body.banks, undefined);
    assert.equal(r.body.investments[0].ticker, 'BTC');
    assert.equal(r.body.investments[0].quantity, 0.01);
    const btcId = r.body.investments[0].id;
    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input);
      if (url.includes('binance') && url.includes('BTCBRL')) return new Response(JSON.stringify({ price: '400000.00' }), { status: 200 });
      return new Response('{}', { status: 404 });
    }) as typeof fetch;
    try {
      const q = await a.post('/investments/quotes');
      assert.equal(q.status, 200);
      assert.equal(q.body.updated, 1);
      assert.deepEqual(q.body.errors, []);
      assert.equal(q.body.investments[0].current_value, 4000);
      assert.ok(q.body.investments[0].last_quote_at);
    } finally {
      globalThis.fetch = realFetch;
    }
    // sem cotação automática daqui em diante (o cron dos testes não deve ir à rede)
    assert.equal((await a.patch(`/investments/${btcId}`, { auto_quote: false })).status, 200);
  });

  it('investimentos: metas e alocação ideal', async () => {
    const g = await a.post('/investment-goals', { name: 'Reserva de emergência', target_amount: 10000, target_date: null });
    assert.equal(g.status, 201);
    assert.equal((await a.post('/investment-goals', { name: 'X', target_amount: 0, target_date: null })).status, 400);
    assert.equal((await b.patch(`/investment-goals/${g.body.id}`, { name: 'Roubada' })).status, 404);
    assert.equal((await b.post('/investments', {
      name: 'X', type: 'other', bank_id: null, institution_name: null, goal_id: g.body.id, invested_amount: 1,
      current_value: null, quantity: null, debit_bank_id: null, start_date: '2026-01-01', maturity_date: null, indexer: null,
      rate: null, liquidity: null, liquidity_days: null, risk: null, tax_exempt: false, ticker: null, auto_quote: false, notes: null,
    })).status, 404, 'meta de outro usuário');
    const linked = await a.patch(`/investments/${investmentId}`, { goal_id: g.body.id });
    assert.equal(linked.body.investments[0].goal_id, g.body.id);

    assert.equal((await a.put('/investment-targets', { targets: [{ type: 'stocks', percent: 60 }, { type: 'fixed_income', percent: 50 }] })).status, 400);
    assert.equal((await a.put('/investment-targets', { targets: [{ type: 'stocks', percent: 10 }, { type: 'stocks', percent: 10 }] })).status, 400);
    const t = await a.put('/investment-targets', { targets: [{ type: 'stocks', percent: 30 }, { type: 'fixed_income', percent: 70 }, { type: 'crypto', percent: 0 }] });
    assert.equal(t.status, 200);
    assert.equal(t.body.length, 2);

    const boot = (await a.get('/bootstrap')).body;
    assert.equal(boot.investments.length, 2);
    assert.equal(boot.investment_goals.length, 1);
    assert.equal(boot.investment_targets.length, 2);
    assert.equal(boot.investment_movements.length, 2, 'aportes iniciais (os excluídos somem)');
    assert.ok(boot.investment_valuations.length >= 2);
    assert.equal((await b.get('/bootstrap')).body.investments.length, 0);
    assert.equal((await a.patch(`/investments/${investmentId}`, { active: false })).body.investments[0].active, false);
  });

  it('investimentos: FII cotado sem BRAPI_TOKEN (Yahoo de reserva)', async () => {
    const realFetch = globalThis.fetch;
    const r = await a.post('/investments', {
      name: 'MXRF11', type: 'reits', bank_id: null, institution_name: 'Corretora', goal_id: null,
      invested_amount: 1000, current_value: null, quantity: 100, debit_bank_id: null,
      start_date: '2026-02-01', maturity_date: null, indexer: null, rate: null, liquidity: 'd_plus',
      liquidity_days: 2, risk: 'medium', tax_exempt: true, ticker: 'mxrf11', auto_quote: true, notes: null,
    });
    assert.equal(r.status, 201);
    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input);
      if (url.includes('brapi.dev')) return new Response('{}', { status: 401 });
      if (url.includes('yahoo.com') && url.includes('MXRF11.SA')) {
        return new Response(JSON.stringify({ chart: { result: [{ meta: { regularMarketPrice: 10.5 } }] } }), { status: 200 });
      }
      if (url.includes('BTCBRL')) return new Response(JSON.stringify({ price: '400000.00' }), { status: 200 });
      return new Response('{}', { status: 404 });
    }) as typeof fetch;
    try {
      const q = await a.post('/investments/quotes');
      assert.deepEqual(q.body.errors, []);
      const fii = q.body.investments.find((i: { id: string }) => i.id === r.body.investments[0].id);
      assert.equal(fii.current_value, 1050);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('pessoas, eventos com despesas pendentes e metas com previsão', async () => {
    const amanda = await a.post('/holders', { name: 'Amanda' });
    assert.equal(amanda.status, 201);
    husbandId = (await a.post('/holders', { name: 'Marido' })).body.id;
    assert.equal((await a.post('/holders', { name: 'marido' })).status, 409, 'nome repetido');
    assert.equal((await b.patch(`/holders/${husbandId}`, { name: 'X' })).status, 404, 'pessoa de outro usuário');
    // Salário esperado e 13º: opcionais; só o que vem no PATCH muda.
    assert.equal(amanda.body.monthly_salary, null);
    assert.equal(amanda.body.receives_13th, true);
    const sal = await a.patch(`/holders/${husbandId}`, { monthly_salary: 4000.5, receives_13th: false });
    assert.equal(sal.status, 200);
    assert.equal(sal.body.monthly_salary, 4000.5);
    assert.equal(sal.body.receives_13th, false);
    assert.equal(sal.body.name, 'Marido');
    assert.equal((await a.patch(`/holders/${husbandId}`, { monthly_salary: -1 })).status, 400);
    const noSalary = await a.patch(`/holders/${husbandId}`, { monthly_salary: null, receives_13th: true });
    assert.equal(noSalary.body.monthly_salary, null);

    const bank = await a.patch(`/banks/${bankId}`, { holder_id: amanda.body.id });
    assert.equal(bank.body.holder_id, amanda.body.id);
    assert.equal((await b.post('/banks', { name: 'X', initial_balance: 0, holder_id: husbandId })).status, 404);
    const income = await a.post('/incomes', {
      name: 'Salário Marido', category_id: incomeCategory, type: 'fixed', total_amount: 5000,
      first_due_date: '2027-01-05', installment_count: 1, frequency: 'monthly', notes: null, holder_id: husbandId,
    });
    assert.equal(income.body.income.holder_id, husbandId);

    const ev = await a.post('/events', { name: 'Casamento da prima', date: '2027-03-20', budget: 2000 });
    assert.equal(ev.status, 201);
    assert.equal(ev.body.budget, 2000);
    assert.equal((await a.post('/events', { name: 'X', date: '2027-03-20', budget: 0 })).status, 400);
    const dress = await a.post('/expenses', {
      name: 'Vestido', category_id: expenseCategory, type: 'one_time', total_amount: 350,
      first_due_date: '2027-03-01', installment_count: 1, frequency: null, notes: null, credit_card_id: null,
      event_id: ev.body.id, holder_id: amanda.body.id,
    });
    assert.equal(dress.status, 201);
    assert.equal(dress.body.expense.event_id, ev.body.id);
    assert.equal(dress.body.installments[0].status, 'pending', 'despesa do evento já entra como pendente');
    assert.equal((await b.post('/expenses', {
      name: 'X', category_id: expenseCategory, type: 'one_time', total_amount: 1,
      first_due_date: '2027-03-01', installment_count: 1, frequency: null, notes: null, credit_card_id: null, event_id: ev.body.id,
    })).status, 404, 'evento de outro usuário');

    const goal = await a.post('/investment-goals', {
      name: 'Viagem', target_amount: 12000, target_date: '2028-01-01', saved_amount: 1500, monthly_contribution: 800, expected_rate: 10.5,
    });
    assert.equal(goal.status, 201);
    assert.equal(goal.body.saved_amount, 1500);
    assert.equal(goal.body.monthly_contribution, 800);
    assert.equal(goal.body.expected_rate, 10.5);
    assert.equal((await a.post('/investment-goals', { name: 'X', target_amount: 1, target_date: null, expected_rate: 101 })).status, 400);
    const cleared = await a.patch(`/investment-goals/${goal.body.id}`, { monthly_contribution: null });
    assert.equal(cleared.body.monthly_contribution, null);
    assert.equal(cleared.body.saved_amount, 1500, 'PATCH parcial mantém o resto');

    let boot = (await a.get('/bootstrap')).body;
    assert.equal(boot.holders.length, 2);
    assert.equal(boot.events.length, 1);
    assert.equal((await b.get('/bootstrap')).body.holders.length, 0);

    // Remover o evento mantém as despesas, só desvinculadas.
    const removed = await a.del(`/events/${ev.body.id}`);
    assert.deepEqual(removed.body.removed_event_ids, [ev.body.id]);
    assert.equal(removed.body.expenses[0].event_id, null);
    // Remover a pessoa torna os registros dela conjuntos.
    const temp = (await a.post('/holders', { name: 'Temporária' })).body.id;
    await a.patch(`/expenses/${dress.body.expense.id}`, { holder_id: temp });
    assert.equal((await a.del(`/holders/${temp}`)).status, 204);
    boot = (await a.get('/bootstrap')).body;
    assert.equal(boot.expenses.find((e: { id: string }) => e.id === dress.body.expense.id).holder_id, null);
    assert.equal(boot.events.length, 0);
  });

  it('sincroniza Open Finance (Pluggy simulado) com várias integrações: importa, deduplica e concilia', async () => {
    const realFetch = globalThis.fetch;
    const tx = [
      { id: 'tx-1', accountId: 'acc-bank', description: 'PIX Notebook', date: daysAfterFirstDue(1), amount: -600, type: 'DEBIT', status: 'POSTED' },
      { id: 'tx-2', accountId: 'acc-bank', description: 'Padaria', date: daysAfterFirstDue(2), amount: -15.5, type: 'DEBIT', status: 'POSTED' },
      { id: 'tx-3', accountId: 'acc-bank', description: 'Pendente', date: daysAfterFirstDue(2), amount: -1, type: 'DEBIT', status: 'PENDING' },
      { id: 'tx-4', accountId: 'acc-bank', description: 'PIX RECEBIDO Cliente', date: daysAfterFirstDue(3), amount: 1234.56, type: 'CREDIT', status: 'POSTED' },
      { id: 'tx-5', accountId: 'acc-bank', description: 'PAGAMENTO FATURA CARTAO', date: daysAfterFirstDue(4), amount: -500, type: 'DEBIT', status: 'POSTED', category: 'Credit card payment' },
      { id: 'tx-6', accountId: 'acc-bank', description: 'APLICACAO CDB', date: daysAfterFirstDue(4), amount: -300, type: 'DEBIT', status: 'POSTED' },
    ];
    const purchaseDate = new Date(Date.parse(daysAfterFirstDue(3)) - 31 * 86_400_000).toISOString();
    const cardTx: Record<string, unknown>[] = [
      { id: 'tx-c1', accountId: 'acc-card', description: 'Mercado', date: daysAfterFirstDue(3), amount: 120, type: 'DEBIT', status: 'POSTED' },
      {
        id: 'tx-c2', accountId: 'acc-card', description: 'LOJA X PARC 02/10', date: daysAfterFirstDue(3), amount: 100, type: 'DEBIT', status: 'POSTED',
        creditCardMetadata: { installmentNumber: 2, totalInstallments: 10, purchaseDate },
      },
    ];
    // Caixinhas do Nubank: cada depósito vem como um CDB separado, com o mesmo nome.
    const nu = { type: 'FIXED_INCOME', subtype: 'CDB', name: 'CDB - NU FINANCEIRA S.A. - SOCIEDADE DE CREDITO', issuer: 'NU FINANCEIRA S.A. - SOCIEDADE DE CREDITO', issuerCNPJ: '30.680.829/0001-43', rate: 100, rateType: 'CDI', date: '2026-12-29T18:00:00Z' };
    const caixinhas: Record<string, unknown>[] = [
      { ...nu, id: 'cx-1', balance: 110, amountOriginal: 100, purchaseDate: '2026-03-01T03:00:00Z', status: 'ACTIVE' },
      { ...nu, id: 'cx-2', balance: 205, amountOriginal: 200, purchaseDate: '2026-05-01T03:00:00Z', status: 'ACTIVE' },
      { ...nu, id: 'cx-0', balance: 0, amountOriginal: 0, status: 'TOTAL_WITHDRAWAL' },
    ];
    let failSecond = false;
    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input);
      const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });
      const second = url.includes('item-654321') || url.includes('acc-card');
      if (second && failSecond) return new Response('{"message":"falhou"}', { status: 500 });
      if (url.endsWith('/auth')) return json({ apiKey: 'k' });
      if (url.includes('/items/')) {
        return json({ id: second ? 'item-654321' : 'item-123456', status: 'UPDATED', consentExpiresAt: '2027-12-01T00:00:00Z' });
      }
      if (url.includes('/accounts')) {
        return json({
          results: second
            ? [{ id: 'acc-card', itemId: 'item-654321', type: 'CREDIT', subtype: 'CREDIT_CARD', name: 'Cartão Marido', number: '5555', balance: 120, creditData: { creditLimit: 8000 } }]
            : [{ id: 'acc-bank', itemId: 'item-123456', type: 'BANK', subtype: 'CHECKING_ACCOUNT', name: 'Conta', balance: 4784.5 }],
        });
      }
      if (url.includes('/v2/transactions')) return json({ results: second ? cardTx : tx, next: null });
      if (url.includes('/investments')) {
        if (second) return json({ results: caixinhas });
        return json({ results: [{ id: 'pinv-1', type: 'FIXED_INCOME', subtype: 'LCI', name: 'LCI Banco Y', balance: 2100, amountOriginal: 2000, date: '2026-01-05T00:00:00Z', dueDate: '2028-01-05T00:00:00Z', rate: 95, rateType: 'CDI', issuer: 'Banco Y', status: 'ACTIVE' }] });
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;
    try {
      const first = await a.post('/integrations/pluggy', { name: 'Amanda', holder_id: null, client_id: 'client-123456', client_secret: 'secret-abcdef', item_ids: ['item-123456'] });
      assert.equal(first.status, 201);
      const second = await a.post('/integrations/pluggy', { name: 'Marido', holder_id: husbandId, client_id: 'client-654321', client_secret: 'secret-fedcba', item_ids: ['item-654321'] });
      assert.equal(second.status, 201);
      assert.equal((await a.post('/integrations/pluggy', { name: 'Dup', holder_id: null, client_id: 'client-123456', client_secret: 'secret-abcdef', item_ids: ['item-123456'] })).status, 409);
      assert.equal((await b.post('/integrations/pluggy', { name: 'X', holder_id: husbandId, client_id: 'client-999999', client_secret: 'secret-abcdef', item_ids: ['item-999999'] })).status, 404, 'pessoa de outro usuário');

      const list = await a.get('/integrations/pluggy');
      assert.equal(list.body.length, 2);
      assert.equal(list.body[1].holder_id, husbandId);
      assert.equal(JSON.stringify(list.body).includes('secret-'), false);
      const rows = await testDb.select().from(schema.pluggyIntegrations);
      assert.ok(rows.every((r) => !r.client_secret_encrypted.includes('secret-')), 'segredos devem estar cifrados');
      assert.equal((await b.get('/integrations/pluggy')).body.length, 0);
      assert.equal((await b.patch(`/integrations/pluggy/${first.body.id}`, { name: 'X' })).status, 404);

      const accounts = await a.get('/integrations/pluggy/accounts');
      assert.equal(accounts.body.accounts.length, 2, 'contas de todas as integrações');
      assert.deepEqual(accounts.body.errors, []);
      const cardAcc = accounts.body.accounts.find((x: { id: string }) => x.id === 'acc-card');
      assert.equal(cardAcc.integration_id, second.body.id);
      assert.equal(cardAcc.integration_name, 'Marido');
      assert.equal((await a.put('/integrations/pluggy/accounts/acc-card', { integration_id: first.body.id, type: 'card', target_id: null, create: true })).status, 404, 'conta não pertence a essa integração');
      const bank = await a.put('/integrations/pluggy/accounts/acc-bank', { integration_id: first.body.id, type: 'bank', target_id: bankId });
      assert.equal(bank.status, 200);
      assert.equal(bank.body.pluggy_integration_id, first.body.id);
      const card = await a.put('/integrations/pluggy/accounts/acc-card', { integration_id: second.body.id, type: 'card', target_id: null, create: true });
      assert.equal(card.body.holder_id, husbandId, 'cartão criado herda a pessoa da integração');
      assert.equal(card.body.pluggy_integration_id, second.body.id);

      const s1 = await a.post('/integrations/pluggy/sync');
      assert.equal(s1.body.imported, 5);
      assert.equal(s1.body.reconciled, 1); // PIX de 600 um dia após o vencimento → parcela 1
      assert.equal(s1.body.bank_entries, 2, 'padaria vira despesa e o PIX recebido vira receita');
      assert.equal(s1.body.card_expenses, 2, 'compra à vista e compra parcelada');
      assert.deepEqual(s1.body.errors, []);
      // No mês seguinte chega a parcela 3 da mesma compra: não pode virar outra despesa.
      cardTx.push({
        id: 'tx-c3', accountId: 'acc-card', description: 'LOJA X PARC 03/10', date: daysAfterFirstDue(4), amount: 100, type: 'DEBIT', status: 'POSTED',
        creditCardMetadata: { installmentNumber: 3, totalInstallments: 10, purchaseDate },
      });
      // O banco arredonda os centavos de forma diferente entre as parcelas: continua sendo a mesma compra.
      cardTx.push({
        id: 'tx-c4', accountId: 'acc-card', description: 'LOJA X PARC 04/10', date: daysAfterFirstDue(5), amount: 99.99, type: 'DEBIT', status: 'POSTED',
        creditCardMetadata: { installmentNumber: 4, totalInstallments: 10, purchaseDate },
      });
      // Estorno no cartão cancela a compra de mesmo valor.
      cardTx.push({ id: 'tx-c5', accountId: 'acc-card', description: 'Estorno de compra', date: daysAfterFirstDue(4), amount: -120, type: 'CREDIT', status: 'POSTED', category: 'Shopping' });
      // Cópia criada por uma versão antiga (chave com o valor): a sincronização remove.
      {
        const [orig] = await testDb.select().from(schema.expenses).where(eq(schema.expenses.name, 'LOJA X (10x)'));
        const origInst = await testDb.select().from(schema.expenseInstallments).where(eq(schema.expenseInstallments.expense_id, orig!.id));
        const { id: _id, created_at: _c, updated_at: _u, ...rest } = orig!;
        void _id; void _c; void _u;
        const [copy] = await testDb.insert(schema.expenses).values({ ...rest, external_id: 'parc:legacy-copy' }).returning();
        await testDb.insert(schema.expenseInstallments).values(
          origInst.map(({ id: _i, created_at: _ci, updated_at: _ui, expense_id: _e, ...i }) => { void _i; void _ci; void _ui; void _e; return { ...i, expense_id: copy!.id }; }),
        );
      }
      const s2 = await a.post('/integrations/pluggy/sync');
      assert.equal(s2.body.imported, 0, 'não duplica');
      assert.equal(s2.body.bank_entries, 0, 'não duplica lançamentos');
      assert.equal(s2.body.card_expenses, 0, 'não duplica compras');
      assert.equal(s2.body.card_duplicates_removed, 1, 'remove a cópia antiga da compra parcelada');
      assert.equal(s2.body.card_refunds, 1, 'estorno cancela a compra');
      {
        const [m] = await testDb.select().from(schema.expenses).where(eq(schema.expenses.name, 'Mercado'));
        const inst = await testDb.select().from(schema.expenseInstallments).where(eq(schema.expenseInstallments.expense_id, m!.id));
        assert.ok(inst.every((i) => i.status === 'canceled'));
      }
      assert.equal((await a.post('/integrations/pluggy/sync')).body.card_refunds, 0, 'o mesmo estorno não cancela outra compra');
      {
        // Compra à vista importada pela regra antiga (dia de fechamento) numa fatura já paga:
        // passa para a fatura que o banco informa e volta a ficar pendente.
        const forecast = (() => {
          const [y, m] = firstDueDate.split('-').map(Number);
          const idx = y * 12 + (m - 1) + 3;
          return `${Math.floor(idx / 12)}-${String((idx % 12) + 1).padStart(2, '0')}`;
        })();
        await testDb.update(schema.creditCards).set({ due_day: 10 }).where(eq(schema.creditCards.pluggy_account_id, 'acc-card'));
        cardTx.push({ id: 'tx-c6', accountId: 'acc-card', description: 'Sorveteria', date: daysAfterFirstDue(5), amount: 42, type: 'DEBIT', status: 'POSTED', creditCardMetadata: { billForecastDate: forecast } });
        await a.post('/integrations/pluggy/sync');
        const [p] = await testDb.select().from(schema.expenses).where(eq(schema.expenses.name, 'Sorveteria'));
        await testDb
          .update(schema.expenseInstallments)
          .set({ due_date: '2020-01-10', status: 'paid', payment_date: '2020-01-10' })
          .where(eq(schema.expenseInstallments.expense_id, p!.id));
        const s3 = await a.post('/integrations/pluggy/sync');
        assert.equal(s3.body.card_redated, 1);
        const [inst] = await testDb.select().from(schema.expenseInstallments).where(eq(schema.expenseInstallments.expense_id, p!.id));
        assert.equal(String(inst!.due_date).slice(0, 7), forecast);
        assert.equal(inst!.status, 'pending');
        assert.equal(inst!.payment_date, null);
        assert.equal((await a.post('/integrations/pluggy/sync')).body.card_redated, 0, 'só uma vez');

        // Parcelada importada sem edição com os vencimentos um mês antes: volta ao plano do banco.
        cardTx.push({
          id: 'tx-c7', accountId: 'acc-card', description: 'CURSO 1/3', date: daysAfterFirstDue(5), amount: 90, type: 'DEBIT', status: 'POSTED',
          creditCardMetadata: { installmentNumber: 1, totalInstallments: 3, purchaseDate: daysAfterFirstDue(5), billForecastDate: forecast },
        });
        await a.post('/integrations/pluggy/sync');
        const [loja] = await testDb.select().from(schema.expenses).where(eq(schema.expenses.name, 'CURSO (3x)'));
        const before = await testDb.select().from(schema.expenseInstallments).where(eq(schema.expenseInstallments.expense_id, loja!.id));
        for (const i of before) {
          const [y, m, d] = String(i.due_date).split('-').map(Number);
          const prev = new Date(Date.UTC(y, m - 2, d)).toISOString().slice(0, 10);
          await testDb.update(schema.expenseInstallments).set({ due_date: prev, status: 'paid', payment_date: prev }).where(eq(schema.expenseInstallments.id, i.id));
        }
        const s4 = await a.post('/integrations/pluggy/sync');
        assert.equal(s4.body.card_redated, 1);
        const after = await testDb.select().from(schema.expenseInstallments).where(eq(schema.expenseInstallments.expense_id, loja!.id));
        const dates = (rows: typeof after) => rows.map((i) => `${i.installment_number}:${String(i.due_date).slice(0, 10)}`).sort().join(',');
        assert.equal(dates(after), dates(before));
        assert.deepEqual(after.map((i) => i.status).sort(), before.map((i) => i.status).sort());

        // Cópia antiga que a pessoa editou: fica a editada (com a chave nova) e sai a sem edição.
        const { id: _id, created_at: _c, updated_at: _u, ...rest } = loja!;
        void _id; void _c; void _u;
        const [edited] = await testDb.insert(schema.expenses).values({ ...rest, external_id: 'parc:legacy-edited', notes: 'Compressor' }).returning();
        await testDb.insert(schema.expenseInstallments).values(
          after.map(({ id: _i, created_at: _ci, updated_at: _ui, expense_id: _e, ...i }) => { void _i; void _ci; void _ui; void _e; return { ...i, expense_id: edited!.id }; }),
        );
        const s5 = await a.post('/integrations/pluggy/sync');
        assert.equal(s5.body.card_duplicates_removed, 1);
        const cursos = await testDb.select().from(schema.expenses).where(eq(schema.expenses.name, 'CURSO (3x)'));
        assert.equal(cursos.length, 1);
        assert.equal(cursos[0]!.id, edited!.id);
        assert.equal(cursos[0]!.external_id, loja!.external_id);
        assert.equal((await a.post('/integrations/pluggy/sync')).body.card_duplicates_removed, 0);
      }
      assert.equal((await testDb.select().from(schema.expenses).where(eq(schema.expenses.name, 'LOJA X (10x)'))).length, 1);
      assert.equal(s1.body.investments, 2, 'importa a aplicação do banco e o grupo de caixinhas');
      assert.equal(s2.body.investments, 0, 'não duplica aplicação');

      const cxGroup = async () =>
        (await a.get('/bootstrap')).body.investments.filter((i: { name: string }) => i.name.startsWith('CDB Nu'));
      const [g1] = await cxGroup();
      assert.equal((await cxGroup()).length, 1, 'depósitos iguais viram um só investimento');
      assert.equal(g1.name, 'CDB Nu Financeira 100% CDI');
      assert.equal(g1.invested_amount, 300);
      assert.equal(g1.current_value, 315);
      assert.equal(g1.start_date, '2026-03-01', 'data da primeira aplicação');
      // Novo depósito → aporte (não rendimento).
      caixinhas.push({ ...nu, id: 'cx-3', balance: 50, amountOriginal: 50, purchaseDate: '2026-12-20T03:00:00Z', status: 'ACTIVE' });
      const sDep = await a.post('/integrations/pluggy/sync');
      assert.equal(sDep.body.investments, 1);
      const [g2] = await cxGroup();
      assert.equal(g2.invested_amount, 350);
      assert.equal(g2.current_value, 365);
      // Uma caixinha resgatada → resgate proporcional.
      Object.assign(caixinhas[0]!, { balance: 0, amount: 0, amountOriginal: 0, status: 'TOTAL_WITHDRAWAL' });
      await a.post('/integrations/pluggy/sync');
      const [g3] = await cxGroup();
      assert.equal(g3.invested_amount, 250);
      assert.equal(g3.current_value, 255);
      assert.equal(g3.active, true);
      // Caixinha importada avulsa por uma versão antiga (sem edições) entra no grupo.
      const [anyInv] = await testDb.select().from(schema.investments).where(eq(schema.investments.id, g1.id));
      const [goalRow] = await testDb.insert(schema.investmentGoals).values({ user_id: anyInv!.user_id, name: 'Reserva', target_amount: '1000' }).returning();
      const [loose] = await testDb
        .insert(schema.investments)
        .values({ user_id: anyInv!.user_id, name: 'CDB - NU FINANCEIRA S.A. - SOCIEDADE DE CREDITO', type: 'fixed_income', invested_amount: '40', current_value: '41', start_date: '2026-06-01', notes: 'Importado automaticamente via Open Finance.', external_id: 'cx-9', goal_id: goalRow!.id })
        .returning();
      await testDb.insert(schema.investmentMovements).values({ investment_id: loose!.id, type: 'contribution', date: '2026-06-01', amount: '40', cost_delta: '40', value_delta: '40' });
      caixinhas.push({ ...nu, id: 'cx-9', balance: 41, amountOriginal: 40, purchaseDate: '2026-06-01T03:00:00Z', status: 'ACTIVE' });
      await a.post('/integrations/pluggy/sync');
      const gs = await cxGroup();
      assert.equal(gs.length, 1, 'a avulsa some e o grupo a absorve');
      assert.equal(gs[0].invested_amount, 290);
      assert.equal(gs[0].current_value, 296);
      assert.equal(gs[0].goal_id, goalRow!.id, 'a meta da avulsa vai para o grupo');
      const cxMoves = (await a.get('/bootstrap')).body.investment_movements?.filter((m: { investment_id: string }) => m.investment_id === g1.id);
      if (cxMoves) assert.deepEqual(cxMoves.map((m: { type: string }) => m.type).sort(), ['contribution', 'contribution', 'contribution', 'withdrawal']);

      // Uma integração com erro não impede a outra.
      failSecond = true;
      const s3 = await a.post('/integrations/pluggy/sync');
      assert.equal(s3.body.errors.length, 1);
      assert.match(s3.body.errors[0], /^Marido/);
      const after3 = (await a.get('/integrations/pluggy')).body;
      assert.equal(after3[0].last_error, null);
      assert.ok(after3[1].last_error);
      failSecond = false;

      const boot = (await a.get('/bootstrap')).body;
      assert.equal(boot.banks[0].current_balance, 4784.5, 'saldo vem do banco');
      const pix = boot.bank_transactions.find((t: { description: string }) => t.description === 'PIX Notebook');
      assert.equal(pix.source, 'pluggy');
      assert.ok(pix.expense_installment_id, 'conciliada com a parcela pendente');
      const bakery = boot.expenses.find((e: { name: string }) => e.name === 'Padaria');
      assert.ok(bakery?.imported, 'transação sem parcela vira despesa');
      const bakeryInst = boot.expense_installments.find((p: { expense_id: string }) => p.expense_id === bakery.id);
      assert.equal(bakeryInst.status, 'paid');
      assert.equal(bakeryInst.bank_id, bankId);
      const pixIn = boot.incomes.find((i: { name: string }) => i.name === 'PIX RECEBIDO Cliente');
      assert.ok(pixIn, 'crédito sem parcela vira receita');
      assert.equal(boot.income_installments.find((p: { income_id: string }) => p.income_id === pixIn.id).status, 'received');
      assert.equal(boot.expenses.some((e: { name: string }) => /FATURA|APLICACAO/.test(e.name)), false, 'fatura e aplicação ficam só em movimentações');
      assert.equal(boot.bank_transactions.filter((t: { source: string }) => t.source === 'pluggy').length, 5);
      const market = boot.expenses.find((e: { name: string }) => e.name === 'Mercado');
      assert.equal(market.holder_id, husbandId, 'compra importada herda a pessoa do cartão');
      const lci = boot.investments.find((i: { name: string }) => i.name === 'LCI Banco Y');
      assert.equal(lci.type, 'fixed_income');
      assert.equal(lci.tax_exempt, true);
      assert.equal(lci.indexer, 'cdi');
      assert.equal(lci.invested_amount, 2000);
      assert.equal(lci.current_value, 2100);
      assert.equal(lci.bank_id, bankId, 'investimento fica no banco da conexão');
      const parcel = boot.expenses.find((e: { name: string }) => e.name === 'LOJA X (10x)');
      assert.equal(parcel.type, 'installment');
      assert.equal(parcel.total_amount, 1000);
      assert.equal(parcel.holder_id, husbandId);
      const parcelInst = boot.expense_installments.filter((p: { expense_id: string }) => p.expense_id === parcel.id);
      assert.equal(parcelInst.length, 10, 'parcelas atuais e futuras lançadas');
      assert.ok(parcelInst.some((p: { status: string }) => p.status === 'pending'));
      assert.equal(boot.expenses.filter((e: { name: string }) => e.name.startsWith('LOJA X')).length, 1);

      // Salário: marcado uma vez como "Salário", os iguais seguem — os já importados e os próximos.
      tx.push(
        { id: 'tx-s1', accountId: 'acc-bank', description: 'CREDITO DE SALARIO   CNPJ 0457 0001', date: daysAfterFirstDue(5), amount: 1428.87, type: 'CREDIT', status: 'POSTED', category: 'Salary' },
        { id: 'tx-s2', accountId: 'acc-bank', description: 'CREDITO DE SALARIO   CNPJ 0457 0002', date: daysAfterFirstDue(5), amount: 874.93, type: 'CREDIT', status: 'POSTED', category: 'Salary' },
      );
      await a.post('/integrations/pluggy/sync');
      const salaries = () => a.get('/bootstrap').then((r) => r.body.incomes.filter((i: { name: string }) => i.name.startsWith('CREDITO DE SALARIO')));
      const [sal1, sal2] = await salaries();
      assert.ok(sal1 && sal2);
      assert.ok(sal1.imported && sal2.imported, 'o app precisa saber que veio do banco (previsão do salário)');
      assert.equal(sal1.category_id, sal2.category_id, 'os dois entram em Importado');
      const edit = await a.patch(`/incomes/${sal1.id}`, { category_id: incomeCategory });
      assert.equal(edit.status, 200);
      assert.ok((await salaries()).every((i: { category_id: string }) => i.category_id === incomeCategory), 'o outro salário segue');
      tx.push({ id: 'tx-s3', accountId: 'acc-bank', description: 'CREDITO DE SALARIO   CNPJ 0457 0003', date: daysAfterFirstDue(6), amount: 1995.38, type: 'CREDIT', status: 'POSTED', category: 'Salary' });
      await a.post('/integrations/pluggy/sync');
      const all = await salaries();
      assert.equal(all.length, 3);
      assert.ok(all.every((i: { category_id: string }) => i.category_id === incomeCategory), 'o próximo salário já entra como Salário');

      // Mudar a pessoa do cartão leva junto as compras que seguiam a pessoa antiga.
      assert.equal((await a.patch(`/credit-cards/${card.body.id}`, { holder_id: null })).status, 200);
      let bootH = (await a.get('/bootstrap')).body;
      assert.equal(bootH.expenses.find((e: { name: string }) => e.name === 'Mercado').holder_id, null);
      assert.equal((await a.patch(`/credit-cards/${card.body.id}`, { holder_id: husbandId })).status, 200);
      bootH = (await a.get('/bootstrap')).body;
      assert.equal(bootH.expenses.find((e: { name: string }) => e.name === 'Mercado').holder_id, husbandId);
      assert.ok(bootH.expenses.filter((e: { credit_card_id: string }) => e.credit_card_id === card.body.id).every((e: { holder_id: string }) => e.holder_id === husbandId));
      // Idem para o banco e seus investimentos.
      const lciBefore = bootH.investments.find((i: { name: string }) => i.name === 'LCI Banco Y');
      assert.equal((await a.patch(`/banks/${bankId}`, { holder_id: husbandId })).status, 200);
      const lciAfter = (await a.get('/bootstrap')).body.investments.find((i: { name: string }) => i.name === 'LCI Banco Y');
      assert.equal(lciAfter.holder_id, husbandId, `antes: ${lciBefore.holder_id}`);

      // Remover uma integração desvincula só as contas dela.
      assert.equal((await a.del(`/integrations/pluggy/${second.body.id}`)).status, 204);
      const boot2 = (await a.get('/bootstrap')).body;
      assert.equal(boot2.credit_cards.find((c: { id: string }) => c.id === card.body.id).pluggy_account_id, null);
      assert.equal(boot2.banks.find((x: { id: string }) => x.id === bankId).pluggy_account_id, 'acc-bank');
      assert.equal((await a.get('/integrations/pluggy')).body.length, 1);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('Binance (simulada): exige chave somente leitura e transforma saldos em investimentos cripto', async () => {
    const realFetch = globalThis.fetch;
    const KEY_RW = 'RW'.repeat(16);
    const KEY_OK = 'OK'.repeat(16);
    const KEY_BAD = 'XX'.repeat(16);
    let spot: { asset: string; free: string; locked: string }[] = [
      { asset: 'BTC', free: '0.01', locked: '0' },
      { asset: 'LDBTC', free: '0.005', locked: '0' }, // cota do Earn: não pode contar duas vezes
      { asset: 'ETH', free: '0.4', locked: '0.1' },
      { asset: 'BRL', free: '100', locked: '0' },
      { asset: 'SHIB', free: '10', locked: '0' }, // poeira
    ];
    const seen: string[] = [];
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const key = (init?.headers as Record<string, string> | undefined)?.['X-MBX-APIKEY'];
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
      if (url.startsWith('https://api.binance.com')) {
        seen.push(url);
        assert.match(url, /timestamp=\d+.*&signature=[0-9a-f]{64}$/);
        if (key === KEY_BAD) return json({ code: -2015, msg: 'Invalid API-key' }, 401);
        if (url.includes('/apiRestrictions')) {
          return json({ enableReading: true, enableWithdrawals: false, enableSpotAndMarginTrading: key === KEY_RW });
        }
        if (url.includes('/api/v3/account')) return json({ balances: spot });
        if (url.includes('/simple-earn/flexible')) return json({ rows: [{ asset: 'BTC', totalAmount: '0.005' }], total: 1 });
        if (url.includes('/simple-earn/locked')) return json({ rows: [], total: 0 });
        if (url.includes('get-funding-asset')) return json([]);
      }
      if (url.includes('data-api.binance.vision')) {
        const sym = new URL(url).searchParams.get('symbol');
        const prices: Record<string, string> = { BTCBRL: '400000', USDTBRL: '5', ETHUSDT: '2000', SHIBBRL: '0.0001' };
        return prices[sym!] ? json({ price: prices[sym!] }) : json({ code: -1121 }, 400);
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    try {
      const bad = await a.post('/integrations/binance', { name: 'Binance', api_key: KEY_BAD, api_secret: 's'.repeat(32) });
      assert.equal(bad.status, 400);
      assert.match(bad.body.message, /Chave de API inválida/);
      const rw = await a.post('/integrations/binance', { name: 'Binance', api_key: KEY_RW, api_secret: 's'.repeat(32) });
      assert.equal(rw.status, 400);
      assert.match(rw.body.message, /somente leitura.*negociação/);

      const holder = await a.post('/holders', { name: 'Titular Binance' });
      const ok = await a.post('/integrations/binance', { name: 'Binance', holder_id: holder.body.id, api_key: KEY_OK, api_secret: 's'.repeat(32) });
      assert.equal(ok.status, 201);
      assert.equal(ok.body.api_key_last4, 'OKOK');
      assert.equal(ok.body.api_key, undefined);
      assert.equal(ok.body.api_secret, undefined);
      assert.ok(!JSON.stringify((await a.get('/integrations/binance')).body).includes(KEY_OK));
      assert.equal((await a.post('/integrations/binance', { name: 'Outra', api_key: KEY_OK, api_secret: 's'.repeat(32) })).status, 409);

      const s1 = await a.post('/integrations/binance/sync');
      assert.equal(s1.status, 200);
      assert.equal(s1.body.created, 2, 'BTC e ETH; BRL e poeira ficam de fora');
      assert.deepEqual(s1.body.errors, []);
      const mine = async () =>
        (await a.get('/bootstrap')).body.investments.filter((i: { institution_name: string }) => i.institution_name === 'Binance' ) as {
          ticker: string; quantity: number; current_value: number; invested_amount: number; active: boolean; holder_id: string; auto_quote: boolean; type: string;
        }[];
      const findT = (list: Awaited<ReturnType<typeof mine>>, t: string) => list.find((i) => i.ticker === t && (i as { name?: string }).name?.includes('·'));
      let list = await mine();
      const btc = findT(list, 'BTC')!;
      assert.equal(btc.quantity, 0.015);
      assert.equal(btc.current_value, 6000);
      assert.equal(btc.invested_amount, 6000);
      assert.equal(btc.holder_id, holder.body.id);
      assert.equal(btc.type, 'crypto');
      assert.equal(btc.auto_quote, true);
      const eth = findT(list, 'ETH')!;
      assert.equal(eth.quantity, 0.5);
      assert.equal(eth.current_value, 5000, 'ETH cotado via USDT');

      // Comprou mais BTC e vendeu todo o ETH.
      spot = [{ asset: 'BTC', free: '0.02', locked: '0' }, { asset: 'LDBTC', free: '0.005', locked: '0' }];
      const s2 = await a.post('/integrations/binance/sync');
      assert.equal(s2.body.created, 0);
      assert.equal(s2.body.closed, 1);
      list = await mine();
      assert.equal(findT(list, 'BTC')!.quantity, 0.025);
      assert.equal(findT(list, 'BTC')!.current_value, 10000);
      assert.equal(findT(list, 'BTC')!.invested_amount, 10000, 'aporte da diferença ao preço do dia');
      assert.equal(findT(list, 'ETH')!.active, false);
      assert.equal(findT(list, 'ETH')!.current_value, 0);

      const listed = (await a.get('/integrations/binance')).body;
      assert.ok(listed[0].last_sync_at);
      assert.equal(listed[0].last_error, null);
      assert.ok(seen.every((u) => !u.includes(KEY_OK)), 'a chave não vai na URL');

      // Remover a conta mantém os investimentos.
      assert.equal((await a.del(`/integrations/binance/${ok.body.id}`)).status, 204);
      assert.equal((await a.get('/integrations/binance')).body.length, 0);
      assert.ok(findT(await mine(), 'BTC'));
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
