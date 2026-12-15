// Encrypts and decrypts a customer's email password. AES-256-GCM. Format: v1.<iv>.<ciphertext+tag> (base64).
// The same format is written by the save-smtp Edge Function (Web Crypto) and read here (node:crypto).
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
const keyOf = k => { if (!k || String(k).length < 16) throw new Error('SMTP_ENC_KEY is missing or too short'); return createHash('sha256').update(String(k)).digest(); };
export function encrypt(plain, k) {
  const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', keyOf(k), iv);
  const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final(), c.getAuthTag()]);
  return `v1.${iv.toString('base64')}.${ct.toString('base64')}`;
}
export function decrypt(blob, k) {
  const [v, iv, ct] = String(blob || '').split('.');
  if (v !== 'v1' || !iv || !ct) throw new Error('unknown format');
  const b = Buffer.from(ct, 'base64'), d = createDecipheriv('aes-256-gcm', keyOf(k), Buffer.from(iv, 'base64'));
  d.setAuthTag(b.subarray(b.length - 16));
  return Buffer.concat([d.update(b.subarray(0, b.length - 16)), d.final()]).toString('utf8');
}
