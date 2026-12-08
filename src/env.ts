import { z } from 'zod';

const base64Key32 = z
  .string()
  .refine((v) => Buffer.from(v, 'base64').length === 32, 'precisa ter 32 bytes em base64');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('production'),
  DATABASE_URL: z.string().url(),
  /** Segredo HMAC dos tokens de acesso (mín. 32 bytes em base64). */
  JWT_SECRET: base64Key32,
  /** Chave AES-256-GCM para cifrar segredos de integração (32 bytes em base64). */
  ENCRYPTION_KEY: base64Key32,
  /** Origens aceitas em requisições que alteram dados (separadas por vírgula). */
  APP_ORIGINS: z.string().default('http://localhost:4200'),
  /** Enviado pela Vercel Cron no header Authorization: Bearer <CRON_SECRET>. */
  CRON_SECRET: z.string().min(32).optional(),
  VAPID_PUBLIC_KEY: z.string().optional(),
  VAPID_PRIVATE_KEY: z.string().optional(),
  VAPID_SUBJECT: z.string().default('mailto:admin@example.com'),
  /** JSON da service account do Firebase (para push no Android), em base64. */
  FIREBASE_SERVICE_ACCOUNT_B64: z.string().optional(),
  /** Token gratuito de https://brapi.dev para cotações da B3 (sem ele, só alguns tickers de teste). */
  BRAPI_TOKEN: z.string().optional(),
});

export type Env = z.infer<typeof schema>;

let cached: Env | undefined;

export function env(): Env {
  if (!cached) {
    const parsed = schema.safeParse(process.env);
    if (!parsed.success) {
      const fields = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
      throw new Error(`Variáveis de ambiente inválidas — ${fields}`);
    }
    cached = parsed.data;
  }
  return cached;
}

export const isProd = () => env().NODE_ENV === 'production';
