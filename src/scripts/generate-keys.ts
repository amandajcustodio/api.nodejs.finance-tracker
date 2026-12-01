/** Gera os segredos necessários para o .env / variáveis da Vercel. */
import { randomBytes } from 'node:crypto';
import * as webpush from 'web-push';

const vapid = webpush.generateVAPIDKeys();
console.log(`JWT_SECRET=${randomBytes(32).toString('base64')}`);
console.log(`ENCRYPTION_KEY=${randomBytes(32).toString('base64')}`);
console.log(`CRON_SECRET=${randomBytes(32).toString('base64url')}`);
console.log(`VAPID_PUBLIC_KEY=${vapid.publicKey}`);
console.log(`VAPID_PRIVATE_KEY=${vapid.privateKey}`);
console.log('\nGuarde estes valores com segurança. Nunca faça commit do .env.');
