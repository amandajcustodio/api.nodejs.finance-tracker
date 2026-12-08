/**
 * Cria (ou redefine a senha de) um usuário pelo terminal. Contas novas também podem ser
 * criadas pela tela de cadastro do app; este script continua útil para redefinir senhas
 * e desbloquear ou reativar contas.
 *
 *   npm run user:create -- --name "Amanda" --email amanda@exemplo.com
 *
 * A senha é pedida no terminal (não fica no histórico do shell).
 */
import { sql } from 'drizzle-orm';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { hashPassword, passwordProblems } from '../auth/password.js';
import { db } from '../db/client.js';
import { users } from '../db/schema.js';
import { createUserWithDefaults } from '../services/user-signup.js';

const { values } = parseArgs({ options: { name: { type: 'string' }, email: { type: 'string' } } });
if (!values.name || !values.email) {
  console.error('Uso: npm run user:create -- --name "Nome" --email email@exemplo.com');
  process.exit(1);
}

const rl = createInterface({ input: process.stdin, output: process.stdout });
const password = await rl.question('Senha (mín. 8 caracteres, com maiúscula, minúscula, número e símbolo): ');
rl.close();
const problem = passwordProblems(password);
if (problem) {
  console.error(problem);
  process.exit(1);
}

const email = values.email.trim().toLowerCase();
const [existing] = await db().select().from(users).where(sql`lower(${users.email}) = ${email}`);
if (existing) {
  await db()
    .update(users)
    .set({ password_hash: await hashPassword(password), active: true, deleted_at: null, failed_attempts: 0, locked_until: null })
    .where(sql`${users.id} = ${existing.id}`);
  console.log(`Senha redefinida para ${email}.`);
} else {
  await createUserWithDefaults({ name: values.name, email, password });
  console.log(`Usuário ${email} criado com categorias padrão.`);
}
process.exit(0);
