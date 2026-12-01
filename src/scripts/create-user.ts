/**
 * Cria (ou redefine a senha de) um usuário. Não existe cadastro público no app:
 * com 2 a 5 pessoas, contas são criadas só por aqui — menos superfície de ataque.
 *
 *   npm run user:create -- --nome "Amanda" --email amanda@exemplo.com
 *
 * A senha é pedida no terminal (não fica no histórico do shell).
 */
import { sql } from 'drizzle-orm';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { hashPassword, passwordProblems } from '../auth/password.js';
import { db } from '../db/client.js';
import { categoria, usuario } from '../db/schema.js';

const { values } = parseArgs({ options: { nome: { type: 'string' }, email: { type: 'string' } } });
if (!values.nome || !values.email) {
  console.error('Uso: npm run user:create -- --nome "Nome" --email email@exemplo.com');
  process.exit(1);
}

const rl = createInterface({ input: process.stdin, output: process.stdout });
const senha = await rl.question('Senha (mín. 10 caracteres, letras e números): ');
rl.close();
const problem = passwordProblems(senha);
if (problem) {
  console.error(problem);
  process.exit(1);
}

const email = values.email.trim().toLowerCase();
const [existing] = await db().select().from(usuario).where(sql`lower(${usuario.email}) = ${email}`);
if (existing) {
  await db()
    .update(usuario)
    .set({ senha: await hashPassword(senha), ativo: true, excluido_em: null, tentativas_falhas: 0, bloqueado_ate: null })
    .where(sql`${usuario.id} = ${existing.id}`);
  console.log(`Senha redefinida para ${email}.`);
} else {
  const [user] = await db()
    .insert(usuario)
    .values({ nome: values.nome.trim(), email, senha: await hashPassword(senha) })
    .returning();
  const padrao: [string, 'DESPESA' | 'RECEITA'][] = [
    ['Moradia', 'DESPESA'], ['Alimentação', 'DESPESA'], ['Transporte', 'DESPESA'], ['Saúde', 'DESPESA'],
    ['Lazer', 'DESPESA'], ['Assinaturas', 'DESPESA'], ['Educação', 'DESPESA'], ['Outros', 'DESPESA'],
    ['Salário', 'RECEITA'], ['Freelance', 'RECEITA'], ['Investimentos', 'RECEITA'], ['Outros', 'RECEITA'],
  ];
  await db().insert(categoria).values(padrao.map(([nome, tipo]) => ({ usuario_id: user.id, nome, tipo })));
  console.log(`Usuário ${email} criado com categorias padrão.`);
}
process.exit(0);
