import { hash, verify } from '@node-rs/argon2';

// Argon2id com parâmetros recomendados pela OWASP (m=19 MiB, t=2, p=1).
const OPTIONS = { memoryCost: 19456, timeCost: 2, parallelism: 1, outputLen: 32 } as const;

export const hashPassword = (plain: string) => hash(plain, OPTIONS);

export async function verifyPassword(stored: string, plain: string): Promise<boolean> {
  try {
    return await verify(stored, plain);
  } catch {
    return false;
  }
}

/** Hash fixo usado quando o e-mail não existe, para o tempo de resposta não revelar contas. */
let dummy: Promise<string> | undefined;
export const dummyHash = () => (dummy ??= hashPassword('senha-inexistente-para-tempo-constante'));

/** Política de senha: mínimo 10 caracteres, com letras e números. */
export function passwordProblems(plain: string): string | null {
  if (plain.length < 10) return 'A senha deve ter pelo menos 10 caracteres.';
  if (plain.length > 128) return 'A senha deve ter no máximo 128 caracteres.';
  if (!/[A-Za-z]/.test(plain) || !/\d/.test(plain)) return 'A senha deve conter letras e números.';
  return null;
}
