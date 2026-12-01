import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { db } from '../db/client.js';
import { dispositivoPush } from '../db/schema.js';
import { env } from '../env.js';
import { body, type AppEnv } from '../http/types.js';
import { sendToUser } from '../services/notifications.js';

const webSubscription = z.object({
  endpoint: z.url().max(1000).refine((u) => u.startsWith('https://'), 'endpoint deve ser https'),
  expirationTime: z.number().nullable().optional(),
  keys: z.strictObject({ p256dh: z.string().max(200), auth: z.string().max(100) }),
});

export const pushRoutes = new Hono<AppEnv>()
  .get('/config', (c) => c.json({ vapid_public_key: env().VAPID_PUBLIC_KEY ?? null }))
  .post('/dispositivos', async (c) => {
    const userId = c.get('userId');
    const input = await body(
      c,
      z.discriminatedUnion('platform', [
        z.strictObject({ platform: z.literal('web'), subscription: webSubscription }),
        z.strictObject({ platform: z.literal('android'), token: z.string().min(20).max(4096) }),
      ]),
    );
    const values =
      input.platform === 'web'
        ? { usuario_id: userId, plataforma: 'WEB' as const, token: input.subscription.endpoint, assinatura: input.subscription }
        : { usuario_id: userId, plataforma: 'ANDROID' as const, token: input.token, assinatura: null };
    // Se o token já pertencia a outro usuário (aparelho compartilhado), passa a ser deste.
    await db().insert(dispositivoPush).values(values).onConflictDoUpdate({ target: dispositivoPush.token, set: values });
    return c.body(null, 204);
  })
  .delete('/dispositivos', async (c) => {
    const input = await body(c, z.strictObject({ token: z.string().min(1).max(4096) }));
    await db()
      .delete(dispositivoPush)
      .where(and(eq(dispositivoPush.usuario_id, c.get('userId')), eq(dispositivoPush.token, input.token)));
    return c.body(null, 204);
  })
  .post('/teste', async (c) => {
    const sent = await sendToUser(c.get('userId'), {
      title: 'FinanceFlow',
      body: 'Notificações ativadas com sucesso! 🎉',
      url: '/dashboard',
      tag: 'teste',
    });
    return c.json({ sent });
  });
