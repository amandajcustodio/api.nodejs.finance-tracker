/**
 * Notificações push:
 *  - web (PWA instalada no navegador/celular): Web Push com chaves VAPID.
 *  - android (APK Capacitor): Firebase Cloud Messaging (FCM HTTP v1 via firebase-admin).
 * O texto da notificação traz apenas nome e valor da parcela — nunca saldo ou dados de conta,
 * já que pode aparecer na tela de bloqueio.
 */
import { and, eq, inArray } from 'drizzle-orm';
import * as webpush from 'web-push';
import { db } from '../db/client.js';
import { pushDevices, sentNotifications } from '../db/schema.js';
import { env } from '../env.js';

/** Canal de notificação do Android — precisa ser o mesmo criado no app (push.service.ts). */
export const ANDROID_CHANNEL_ID = 'due-dates';

export interface PushMessage {
  title: string;
  body: string;
  url: string;
  tag?: string;
}

let vapidReady = false;
function setupVapid(): boolean {
  const e = env();
  if (!e.VAPID_PUBLIC_KEY || !e.VAPID_PRIVATE_KEY) return false;
  if (!vapidReady) {
    webpush.setVapidDetails(e.VAPID_SUBJECT, e.VAPID_PUBLIC_KEY, e.VAPID_PRIVATE_KEY);
    vapidReady = true;
  }
  return true;
}

type Messaging = import('firebase-admin/messaging').Messaging;
let messaging: Messaging | null | undefined;
async function fcm(): Promise<Messaging | null> {
  if (messaging !== undefined) return messaging;
  const b64 = env().FIREBASE_SERVICE_ACCOUNT_B64;
  if (!b64) return (messaging = null);
  const { cert, getApps, initializeApp } = await import('firebase-admin/app');
  const { getMessaging } = await import('firebase-admin/messaging');
  const app = getApps()[0] ?? initializeApp({ credential: cert(JSON.parse(Buffer.from(b64, 'base64').toString('utf8'))) });
  return (messaging = getMessaging(app));
}

export async function sendToUser(userId: string, msg: PushMessage): Promise<number> {
  const devices = await db().select().from(pushDevices).where(eq(pushDevices.user_id, userId));
  const dead: string[] = [];
  let sent = 0;

  for (const d of devices) {
    try {
      if (d.platform === 'web') {
        if (!setupVapid() || !d.subscription) continue;
        // Formato entendido pelo service worker do Angular (ngsw).
        const payload = JSON.stringify({
          notification: {
            title: msg.title,
            body: msg.body,
            icon: '/icons/icon-192x192.png',
            badge: '/icons/badge-72x72.png',
            tag: msg.tag,
            data: { onActionClick: { default: { operation: 'navigateLastFocusedOrOpen', url: msg.url } } },
          },
        });
        await webpush.sendNotification(d.subscription as webpush.PushSubscription, payload, { TTL: 86_400 });
      } else {
        const m = await fcm();
        if (!m) continue;
        await m.send({
          token: d.token,
          notification: { title: msg.title, body: msg.body },
          data: { url: msg.url },
          android: { priority: 'high', notification: { tag: msg.tag, channelId: ANDROID_CHANNEL_ID } },
        });
      }
      sent++;
    } catch (err) {
      const e = err as { statusCode?: number; code?: string };
      // Inscrição expirada/removida → apaga o dispositivo.
      if (
        e.statusCode === 404 ||
        e.statusCode === 410 ||
        e.code === 'messaging/registration-token-not-registered' ||
        e.code === 'messaging/invalid-registration-token'
      ) {
        dead.push(d.id);
      }
    }
  }
  if (dead.length) await db().delete(pushDevices).where(inArray(pushDevices.id, dead));
  return sent;
}

/** Registra que uma notificação foi enviada; retorna false se já tinha sido. */
export async function claimNotification(userId: string, key: string): Promise<boolean> {
  const rows = await db()
    .insert(sentNotifications)
    .values({ user_id: userId, key })
    .onConflictDoNothing()
    .returning({ id: sentNotifications.id });
  return rows.length > 0;
}

export async function releaseNotification(userId: string, key: string) {
  await db()
    .delete(sentNotifications)
    .where(and(eq(sentNotifications.user_id, userId), eq(sentNotifications.key, key)));
}
