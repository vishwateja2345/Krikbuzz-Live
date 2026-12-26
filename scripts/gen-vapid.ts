/* Prints a fresh VAPID key pair for web push; paste the lines into .env or the host's environment.
 * Usage: npx tsx scripts/gen-vapid.ts   (or: npm run vapid) */
import webpush from 'web-push';

const { publicKey, privateKey } = webpush.generateVAPIDKeys();
console.log(`VAPID_PUBLIC_KEY=${publicKey}`);
console.log(`VAPID_PRIVATE_KEY=${privateKey}`);
console.log('# Also set VAPID_SUBJECT to a contact: mailto:you@example.com or an https:// URL (default mailto:admin@krikbuzz.live).');
