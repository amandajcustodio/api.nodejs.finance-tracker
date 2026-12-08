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

export const PASSWORD_MIN_LENGTH = 8;

/** Política de senha: mínimo 8 caracteres, com maiúscula, minúscula, número e símbolo. */
export function passwordProblems(plain: string): string | null {
  if (plain.length > 128) return 'A senha deve ter no máximo 128 caracteres.';
  const missing = [
    plain.length < PASSWORD_MIN_LENGTH && `pelo menos ${PASSWORD_MIN_LENGTH} caracteres`,
    !/\p{Lu}/u.test(plain) && 'uma letra maiúscula',
    !/\p{Ll}/u.test(plain) && 'uma letra minúscula',
    !/\p{N}/u.test(plain) && 'um número',
    !/[^\p{L}\p{N}\s]/u.test(plain) && 'um símbolo (ex.: ! @ # $ %)',
  ].filter(Boolean);
  return missing.length ? `A senha precisa ter ${missing.join(', ')}.` : null;
}
