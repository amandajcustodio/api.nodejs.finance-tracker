import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { hashPassword, passwordProblems, verifyPassword } from '../auth/password.js';
import { clearCookies, revokeAllSessions } from '../auth/session.js';
import { db } from '../db/client.js';
import { dispositivoPush, integracaoPluggy, usuario } from '../db/schema.js';
import { body, type AppEnv } from '../http/types.js';
import { name } from '../http/validation.js';
import { badRequest, notFound } from '../lib/errors.js';
import { toUser } from '../lib/mappers.js';

export const usuarioRoutes = new Hono<AppEnv>()
  .patch('/me', async (c) => {
    const input = await body(c, z.strictObject({ name: name(120) }));
    const [user] = await db()
      .update(usuario)
      .set({ nome: input.name, updated_at: new Date() })
      .where(eq(usuario.id, c.get('userId')))
      .returning();
    if (!user) throw notFound('Usuário');
    return c.json(toUser(user));
  })
  .put('/me/senha', async (c) => {
    const input = await body(
      c,
      z.strictObject({ current_password: z.string().min(1).max(128), new_password: z.string().max(128) }),
    );
    const [user] = await db().select().from(usuario).where(eq(usuario.id, c.get('userId')));
    if (!user || !(await verifyPassword(user.senha, input.current_password))) {
      throw badRequest('Senha atual incorreta.');
    }
    const problem = passwordProblems(input.new_password);
    if (problem) throw badRequest(problem);
    await db()
      .update(usuario)
      .set({ senha: await hashPassword(input.new_password), updated_at: new Date() })
      .where(eq(usuario.id, user.id));
    // Encerra todas as outras sessões (outros aparelhos).
    await revokeAllSessions(user.id, c.get('sessionId'));
    return c.body(null, 204);
  })
  .delete('/me', async (c) => {
    const userId = c.get('userId');
    const [user] = await db()
      .update(usuario)
      .set({ ativo: false, excluido_em: new Date(), updated_at: new Date() })
      .where(eq(usuario.id, userId))
      .returning();
    if (!user) throw notFound('Usuário');
    // Remove segredos e dispositivos imediatamente; dados financeiros ficam inativos.
    await db().delete(integracaoPluggy).where(eq(integracaoPluggy.usuario_id, userId));
    await db().delete(dispositivoPush).where(eq(dispositivoPush.usuario_id, userId));
    await revokeAllSessions(userId);
    clearCookies(c);
    return c.json(toUser(user));
  });
