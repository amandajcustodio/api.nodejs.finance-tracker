import type { Context } from 'hono';
import type { z } from 'zod';
import { badRequest } from '../lib/errors.js';

export interface AppEnv {
  Variables: { userId: string; sessionId: string };
}

export type Ctx = Context<AppEnv>;

/** Lê e valida o corpo JSON; campos desconhecidos são rejeitados pelos schemas `strict`. */
export async function body<T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw badRequest('Corpo da requisição inválido.');
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw badRequest(`${first.path.join('.') || 'corpo'}: ${first.message}`);
  }
  return parsed.data;
}
