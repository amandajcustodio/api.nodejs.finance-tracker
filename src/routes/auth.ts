import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { dummyHash, verifyPassword } from '../auth/password.js';
import { endSession, rotateSession, startSession } from '../auth/session.js';
import { db } from '../db/client.js';
import { usuario } from '../db/schema.js';
import { requireAuth } from '../http/middleware.js';
import { body, type AppEnv } from '../http/types.js';
import { HttpError, unauthorized } from '../lib/errors.js';
import { toUser } from '../lib/mappers.js';

const MAX_TENTATIVAS = 5;
const BLOQUEIO_MS = 15 * 60 * 1000;
const INVALID = 'E-mail ou senha inválidos.';

export const authRoutes = new Hono<AppEnv>()
  .post('/login', async (c) => {
    const input = await body(
      c,
      z.strictObject({ email: z.string().trim().max(254), password: z.string().min(1).max(128) }),
    );
    const [user] = await db()
      .select()
      .from(usuario)
      .where(sql`lower(${usuario.email}) = ${input.email.toLowerCase()}`);

    if (!user) {
      await verifyPassword(await dummyHash(), input.password); // tempo constante
      throw unauthorized(INVALID);
    }
    if (user.bloqueado_ate && user.bloqueado_ate > new Date()) {
      throw new HttpError(429, 'Muitas tentativas. Tente novamente em alguns minutos.', 'LOCKED');
    }

    const ok = await verifyPassword(user.senha, input.password);
    if (!ok || !user.ativo || user.excluido_em) {
      const tentativas = user.tentativas_falhas + 1;
      await db()
        .update(usuario)
        .set({
          tentativas_falhas: tentativas >= MAX_TENTATIVAS ? 0 : tentativas,
          bloqueado_ate: tentativas >= MAX_TENTATIVAS ? new Date(Date.now() + BLOQUEIO_MS) : null,
        })
        .where(eq(usuario.id, user.id));
      throw unauthorized(INVALID);
    }

    await db()
      .update(usuario)
      .set({ tentativas_falhas: 0, bloqueado_ate: null })
      .where(eq(usuario.id, user.id));
    await startSession(c, user.id);
    return c.json(toUser(user));
  })
  .post('/refresh', async (c) => {
    await rotateSession(c);
    return c.body(null, 204);
  })
  .post('/logout', async (c) => {
    await endSession(c);
    return c.body(null, 204);
  })
  .get('/me', requireAuth, async (c) => {
    const [user] = await db().select().from(usuario).where(eq(usuario.id, c.get('userId')));
    if (!user) throw unauthorized();
    return c.json(toUser(user));
  });
