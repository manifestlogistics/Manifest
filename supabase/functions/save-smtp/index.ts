// Manifest "send from your own email": one Supabase Edge Function.
//   POST /save-smtp   body {action:"save", host, port, username, password, from_email, from_name}  or  {action:"remove"}
// The password is encrypted here (AES-256-GCM) before it is stored. It is never sent back to the app.
// Switch "Verify JWT" OFF for this function. The customer is checked inside the code.
//
// Secrets to add under Edge Functions -> Secrets (names exactly as written):
//   SMTP_ENC_KEY   a long random phrase you make up (20+ characters). Use the SAME value as the GitHub secret SMTP_ENC_KEY.
//   Optional: SITE_URL, SB_SECRET_KEY (only if the built-in key is missing)

const PAID = ['growth', 'pro', 'enterprise'];
export function planNow(b: any, now = Date.now()) {
  if (!b || !PAID.includes(b.plan)) return 'starter';
  return b.paid || !b.trial_ends || Date.parse(b.trial_ends) > now ? b.plan : 'starter';
}
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
export async function encrypt(plain: string, secret: string) {
  if (!secret || secret.length < 16) throw new Error('SMTP_ENC_KEY is missing or too short');
  const raw = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plain)));
  return `v1.${b64(iv)}.${b64(ct)}`;
}

export function makeHandler(env: Record<string, string>, fetchImpl: typeof fetch = fetch, now: () => number = Date.now) {
  const SB = env.SUPABASE_URL, KEY = env.SUPABASE_SERVICE_ROLE_KEY || env.SB_SECRET_KEY || '';
  const SITE = (env.SITE_URL || 'https://manifestlogistics.app').replace(/\/$/, '');
  const legacy = KEY.startsWith('eyJ');
  const dbh = (x?: any) => ({ apikey: KEY, ...(legacy ? { Authorization: 'Bearer ' + KEY } : {}), 'Content-Type': 'application/json', ...x });
  const db = async (path: string, o: any = {}) => {
    const r = await fetchImpl(`${SB}/rest/v1/${path}`, { method: o.method || 'GET', headers: dbh(o.headers), body: o.body !== undefined ? JSON.stringify(o.body) : undefined });
    if (!r.ok) throw new Error(`db ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const t = await r.text(); return t ? JSON.parse(t) : null;
  };
  const cors = (req: Request) => {
    const o = req.headers.get('origin') || '';
    const ok = o === SITE || o === SITE.replace('://', '://www.');
    return { 'Access-Control-Allow-Origin': ok ? o : SITE, 'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info', 'Access-Control-Allow-Methods': 'POST, OPTIONS', Vary: 'Origin' };
  };
  const json = (req: Request, obj: any, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...cors(req) } });
  async function user(req: Request) {
    const tok = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    if (!tok) return null;
    const r = await fetchImpl(`${SB}/auth/v1/user`, { headers: { apikey: env.SUPABASE_ANON_KEY || KEY, Authorization: 'Bearer ' + tok } });
    if (!r.ok) return null;
    const u = await r.json(); return u && u.id ? { id: u.id as string } : null;
  }
  const clean = (v: any, n: number) => String(v ?? '').replace(/[\r\n\0]/g, ' ').trim().slice(0, n);
  const validEmail = (e: string) => /^[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+$/.test(e);
  const validHost = (h: string) => /^(?=.{4,200}$)([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i.test(h);

  return async (req: Request): Promise<Response> => {
    if (req.method === 'OPTIONS') return new Response('ok', { headers: cors(req) });
    if (req.method !== 'POST') return json(req, { error: 'Use POST.' }, 405);
    try {
      const u = await user(req);
      if (!u) return json(req, { error: 'Please sign in again.' }, 401);
      let body: any; try { body = await req.json(); } catch { return json(req, { error: 'Bad request.' }, 400); }
      if (body && body.action === 'remove') {
        await db(`smtp_creds?owner=eq.${u.id}`, { method: 'DELETE' });
        return json(req, { ok: true });
      }
      const bill = (await db(`billing?select=plan,trial_ends,paid&owner=eq.${u.id}`)) || [];
      if (!PAID.includes(planNow(bill[0], now()))) return json(req, { error: 'Sending from your own email is part of the Growth plan and above.' }, 403);
      const host = clean(body.host, 200).toLowerCase(), port = Number(body.port) || 465;
      const username = clean(body.username, 200), from_email = clean(body.from_email, 200), from_name = clean(body.from_name, 70);
      let password = String(body.password ?? '');
      if (!validHost(host)) return json(req, { error: 'Enter your email server, like mail.yourcompany.com.' }, 400);
      if (![465, 587, 2525].includes(port)) return json(req, { error: 'Use port 465 or 587.' }, 400);
      if (!username) return json(req, { error: 'Enter your email login.' }, 400);
      if (!validEmail(from_email)) return json(req, { error: 'Enter the email address to send from.' }, 400);
      if (password.length > 300) return json(req, { error: 'That password is too long.' }, 400);
      let pass_enc = '';
      if (password) pass_enc = await encrypt(password, env.SMTP_ENC_KEY || '');
      else {
        const old = (await db(`smtp_creds?select=pass_enc&owner=eq.${u.id}`)) || [];
        if (!old[0]) return json(req, { error: 'Enter your email password.' }, 400);
        pass_enc = old[0].pass_enc;
      }
      const iso = new Date(now()).toISOString();
      await db('smtp_creds', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: { owner: u.id, host, port, username, from_email, from_name, pass_enc, verified: false, verify_msg: null, verify_req: iso, updated_at: iso } });
      return json(req, { ok: true });
    } catch (e) { console.error('save-smtp error', (e as Error).message); return json(req, { error: 'Something went wrong. Please try again.' }, 500); }
  };
}

// @ts-ignore Deno exists when this runs on Supabase
const D = (globalThis as any).Deno;
if (D && D.serve) D.serve(makeHandler(D.env.toObject()));
