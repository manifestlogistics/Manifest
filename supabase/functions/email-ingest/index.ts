// Manifest Email Digest intake (Supabase Edge Function, "Verify JWT" OFF: the mail service calls it, so it proves itself with a shared secret).
// POST JSON: { to, from, subject, text, message_id, date, headers? }  (Postmark inbound JSON also works)
// The secret is sent in the header  x-digest-secret  (or  Authorization: Bearer <secret>) and must equal DIGEST_INGEST_SECRET.
// Secrets: DIGEST_INGEST_SECRET, SB_SECRET_KEY (SUPABASE_URL is provided by Supabase).
// @ts-ignore shared plain-JS logic, also used by the worker
import { ingestEmail } from '../_shared/digest.mjs';

function same(a: string, b: string) { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; }
const cut = (v: unknown, n: number) => String(v == null ? '' : v).slice(0, n);
const list = (v: unknown): string[] => (Array.isArray(v) ? v : v ? [v] : []).map(x => typeof x === 'string' ? x : cut((x as any) && ((x as any).Email || (x as any).email || (x as any).address), 200)).filter(Boolean);

/** Accept our own JSON shape or Postmark's inbound shape, and keep only what the digest needs (no raw headers are stored). */
export function normalize(p: any) {
  if (!p || typeof p !== 'object') return null;
  const hdr: Record<string, string> = {};
  if (Array.isArray(p.Headers)) for (const h of p.Headers) { const k = String(h && h.Name || '').toLowerCase(); if (['delivered-to', 'x-original-to', 'auto-submitted', 'references', 'in-reply-to'].includes(k)) hdr[k] = cut(h.Value, 500); }
  else if (p.headers && typeof p.headers === 'object') for (const k of ['delivered-to', 'x-original-to', 'auto-submitted', 'references', 'in-reply-to']) if (p.headers[k]) hdr[k] = cut(p.headers[k], 500);
  const to = list(p.to || p.To || p.ToFull).concat(list(p.OriginalRecipient)), cc = list(p.cc || p.Cc || p.CcFull);
  return {
    to, cc, headers: hdr, from: cut(p.from || p.From, 300), subject: cut(p.subject || p.Subject, 300),
    text: cut(p.text || p.TextBody || (p.html || p.HtmlBody || '').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' '), 60000),
    message_id: cut(p.message_id || p.messageId || p.MessageID || hdr['message-id'], 300), date: cut(p.date || p.Date, 60),
    references: hdr['references'] || '', in_reply_to: hdr['in-reply-to'] || '',
  };
}

function restDb(env: Record<string, string>, fetchImpl: typeof fetch) {
  const h = { apikey: env.SB_SECRET_KEY, Authorization: 'Bearer ' + env.SB_SECRET_KEY, 'Content-Type': 'application/json' };
  const go = async (method: string, path: string, body?: unknown, prefer?: string) => {
    const r = await fetchImpl(`${env.SUPABASE_URL}/rest/v1/${path}`, { method, headers: prefer ? { ...h, Prefer: prefer } : h, body: body === undefined ? undefined : JSON.stringify(body) });
    if (!r.ok) throw new Error(`db ${method} ${path.split('?')[0]} ${r.status} ${(await r.text()).slice(0, 160)}`);
    const t = await r.text(); return t ? JSON.parse(t) : [];
  };
  return { get: (p: string) => go('GET', p), post: (p: string, b: unknown, pr?: string) => go('POST', p, b, pr), patch: (p: string, b: unknown) => go('PATCH', p, b, 'return=minimal') };
}

export function makeHandler(env: Record<string, string>, fetchImpl: typeof fetch = fetch, now: () => number = Date.now) {
  const out = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
  return async (req: Request): Promise<Response> => {
    try {
      if (req.method !== 'POST') return out({ error: 'method not allowed' }, 405);
      if (!env.DIGEST_INGEST_SECRET || !env.SB_SECRET_KEY || !env.SUPABASE_URL) return out({ error: 'not set up' }, 500);
      const secret = String(env.DIGEST_INGEST_SECRET).trim();
      const got = (req.headers.get('x-digest-secret') || (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '')).trim();
      if (!got || !same(got, secret)) return out({ error: 'bad secret' }, 401);
      const raw = await req.text();
      if (raw.length > 1_500_000) return out({ error: 'too large' }, 413);
      let p: any; try { p = JSON.parse(raw); } catch (e) { return out({ error: 'bad json' }, 400); }
      const mail = normalize(p);
      if (!mail) return out({ error: 'bad mail' }, 400);
      const r = await ingestEmail(restDb(env, fetchImpl), mail, now());
      return out(r, r.status === 'unknown' ? 202 : 200); // 202: not one of ours, do not retry
    } catch (e) { console.error('email-ingest error', (e as Error).message); return out({ error: 'retry' }, 500); }
  };
}

// @ts-ignore Deno exists when this runs on Supabase
const D = (globalThis as any).Deno;
if (D && D.serve) D.serve(makeHandler({ ...D.env.toObject(), SB_SECRET_KEY: D.env.get('SB_SECRET_KEY') || D.env.get('SUPABASE_SERVICE_ROLE_KEY') || '' }));
