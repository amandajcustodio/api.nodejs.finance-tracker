import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { hashPassword, passwordProblems, verifyPassword } from '../auth/password.js';
import { clearCookies, revokeAllSessions } from '../auth/session.js';
import { db } from '../db/client.js';
import { pluggyIntegrations, pushDevices, users } from '../db/schema.js';
import { body, type AppEnv } from '../http/types.js';
import { name } from '../http/validation.js';
import { badRequest, notFound } from '../lib/errors.js';
import { toUser } from '../lib/mappers.js';

export const userRoutes = new Hono<AppEnv>()
  .patch('/me', async (c) => {
    const input = await body(c, z.strictObject({ name: name(120) }));
    const [user] = await db()
      .update(users)
      .set({ name: input.name, updated_at: new Date() })
      .where(eq(users.id, c.get('userId')))
      .returning();
    if (!user) throw notFound('Usuário');
    return c.json(toUser(user));
  })
  .put('/me/password', async (c) => {
    const input = await body(
      c,
      z.strictObject({ current_password: z.string().min(1).max(128), new_password: z.string().max(128) }),
    );
    const [user] = await db().select().from(users).where(eq(users.id, c.get('userId')));
    if (!user || !(await verifyPassword(user.password_hash, input.current_password))) {
      throw badRequest('Senha atual incorreta.');
    }
    const problem = passwordProblems(input.new_password);
    if (problem) throw badRequest(problem);
    await db()
      .update(users)
      .set({ password_hash: await hashPassword(input.new_password), updated_at: new Date() })
      .where(eq(users.id, user.id));
    // Encerra todas as outras sessões (outros aparelhos).
    await revokeAllSessions(user.id, c.get('sessionId'));
    return c.body(null, 204);
  })
  .delete('/me', async (c) => {
    const userId = c.get('userId');
    const [user] = await db()
      .update(users)
      .set({ active: false, deleted_at: new Date(), updated_at: new Date() })
      .where(eq(users.id, userId))
      .returning();
    if (!user) throw notFound('Usuário');
    // Remove segredos e dispositivos imediatamente; dados financeiros ficam inativos.
    await db().delete(pluggyIntegrations).where(eq(pluggyIntegrations.user_id, userId));
    await db().delete(pushDevices).where(eq(pushDevices.user_id, userId));
    await revokeAllSessions(userId);
    clearCookies(c);
    return c.json(toUser(user));
  });
