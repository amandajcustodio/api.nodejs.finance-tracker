import { sql } from 'drizzle-orm';
import { hashPassword } from '../auth/password.js';
import { db } from '../db/client.js';
import { categories, users } from '../db/schema.js';
import { conflict } from '../lib/errors.js';

/** Categorias criadas para toda conta nova. Os nomes aparecem no app, por isso ficam em português. */
const DEFAULT_CATEGORIES: [string, 'expense' | 'income'][] = [
  ['Moradia', 'expense'], ['Alimentação', 'expense'], ['Transporte', 'expense'], ['Saúde', 'expense'],
  ['Lazer', 'expense'], ['Assinaturas', 'expense'], ['Educação', 'expense'], ['Outros', 'expense'],
  ['Salário', 'income'], ['Freelance', 'income'], ['Investimentos', 'income'], ['Outros', 'income'],
];

export const EMAIL_TAKEN = 'Já existe uma conta com este e-mail.';

/**
 * Cria o usuário e as categorias padrão numa única transação.
 * A senha já deve ter passado por `passwordProblems`.
 */
export async function createUserWithDefaults(input: { name: string; email: string; password: string }) {
  const email = input.email.trim().toLowerCase();
  const passwordHash = await hashPassword(input.password);
  return db().transaction(async (tx) => {
    const [existing] = await tx.select({ id: users.id }).from(users).where(sql`lower(${users.email}) = ${email}`);
    if (existing) throw conflict(EMAIL_TAKEN);
    const [user] = await tx
      .insert(users)
      .values({ name: input.name.trim(), email, password_hash: passwordHash })
      .onConflictDoNothing() // cadastro simultâneo com o mesmo e-mail
      .returning();
    if (!user) throw conflict(EMAIL_TAKEN);
    await tx.insert(categories).values(DEFAULT_CATEGORIES.map(([name, type]) => ({ user_id: user.id, name, type })));
    return user;
  });
}
