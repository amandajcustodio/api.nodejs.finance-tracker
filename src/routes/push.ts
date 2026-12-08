import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { db } from '../db/client.js';
import { pushDevices } from '../db/schema.js';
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
  .post('/devices', async (c) => {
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
        ? { user_id: userId, platform: 'web' as const, token: input.subscription.endpoint, subscription: input.subscription }
        : { user_id: userId, platform: 'android' as const, token: input.token, subscription: null };
    // Se o token já pertencia a outro usuário (aparelho compartilhado), passa a ser deste.
    await db().insert(pushDevices).values(values).onConflictDoUpdate({ target: pushDevices.token, set: values });
    return c.body(null, 204);
  })
  .delete('/devices', async (c) => {
    const input = await body(c, z.strictObject({ token: z.string().min(1).max(4096) }));
    await db()
      .delete(pushDevices)
      .where(and(eq(pushDevices.user_id, c.get('userId')), eq(pushDevices.token, input.token)));
    return c.body(null, 204);
  })
  .post('/test', async (c) => {
    const sent = await sendToUser(c.get('userId'), {
      title: 'Finance Tracker',
      body: 'Notificações ativadas com sucesso! 🎉',
      url: '/dashboard',
      tag: 'test',
    });
    return c.json({ sent });
  });
