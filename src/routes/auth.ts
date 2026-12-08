import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { dummyHash, passwordProblems, verifyPassword } from '../auth/password.js';
import { endSession, rotateSession, startSession } from '../auth/session.js';
import { db } from '../db/client.js';
import { users } from '../db/schema.js';
import { requireAuth } from '../http/middleware.js';
import { body, type AppEnv } from '../http/types.js';
import { name } from '../http/validation.js';
import { badRequest, HttpError, unauthorized } from '../lib/errors.js';
import { toUser } from '../lib/mappers.js';
import { createUserWithDefaults } from '../services/user-signup.js';

const MAX_ATTEMPTS = 5;
const LOCK_MS = 15 * 60 * 1000;
const INVALID = 'E-mail ou senha inválidos.';

export const authRoutes = new Hono<AppEnv>()
  .post('/register', async (c) => {
    const input = await body(
      c,
      z.strictObject({
        name: name(120),
        email: z.string().trim().max(254).pipe(z.email('e-mail inválido')),
        password: z.string().max(128),
      }),
    );
    const problem = passwordProblems(input.password);
    if (problem) throw badRequest(problem);
    const user = await createUserWithDefaults(input);
    await startSession(c, user.id);
    return c.json(toUser(user), 201);
  })
  .post('/login', async (c) => {
    const input = await body(
      c,
      z.strictObject({ email: z.string().trim().max(254), password: z.string().min(1).max(128) }),
    );
    const [user] = await db()
      .select()
      .from(users)
      .where(sql`lower(${users.email}) = ${input.email.toLowerCase()}`);

    if (!user) {
      await verifyPassword(await dummyHash(), input.password); // tempo constante
      throw unauthorized(INVALID);
    }
    if (user.locked_until && user.locked_until > new Date()) {
      throw new HttpError(429, 'Muitas tentativas. Tente novamente em alguns minutos.', 'LOCKED');
    }

    const ok = await verifyPassword(user.password_hash, input.password);
    if (!ok || !user.active || user.deleted_at) {
      const attempts = user.failed_attempts + 1;
      await db()
        .update(users)
        .set({
          failed_attempts: attempts >= MAX_ATTEMPTS ? 0 : attempts,
          locked_until: attempts >= MAX_ATTEMPTS ? new Date(Date.now() + LOCK_MS) : null,
        })
        .where(eq(users.id, user.id));
      throw unauthorized(INVALID);
    }

    await db().update(users).set({ failed_attempts: 0, locked_until: null }).where(eq(users.id, user.id));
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
    const [user] = await db().select().from(users).where(eq(users.id, c.get('userId')));
    if (!user) throw unauthorized();
    return c.json(toUser(user));
  });
