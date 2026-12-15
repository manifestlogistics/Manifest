// Manifest WhatsApp webhook (Supabase Edge Function, "Verify JWT" OFF: Meta calls it, so it proves itself with a signature instead).
// GET  = Meta's one-time check of the address (matches WHATSAPP_VERIFY_TOKEN).
// POST = incoming messages. The signature (WHATSAPP_APP_SECRET) is checked, then each message is stored in wa_inbox for the worker.
// Secrets: WHATSAPP_VERIFY_TOKEN, WHATSAPP_APP_SECRET, SB_SECRET_KEY (SUPABASE_URL is provided by Supabase).

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
async function sign(secret: string, body: string) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(body)));
}
function same(a: string, b: string) { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; }
const cut = (v: unknown, n: number) => String(v == null ? '' : v).slice(0, n);

/** Turn Meta's payload into rows for wa_inbox. */
export function parseMessages(payload: any) {
  const rows: any[] = [];
  for (const e of (payload && payload.entry) || []) for (const c of (e && e.changes) || []) {
    for (const m of (c && c.value && c.value.messages) || []) {
      if (!m || !m.id || !m.from) continue;
      const r: any = { wamid: cut(m.id, 200), phone: cut(m.from, 20).replace(/\D/g, ''), kind: cut(m.type, 20) || 'text', body: '', payload: '', media_id: '', mime: '', sent_at: m.timestamp ? new Date(Number(m.timestamp) * 1000).toISOString() : null };
      if (m.type === 'text') r.body = cut(m.text && m.text.body, 2000);
      else if (m.type === 'button') { r.payload = cut(m.button && m.button.payload, 300); r.body = cut(m.button && m.button.text, 200); }
      else if (m.type === 'interactive') { const i = m.interactive || {}, b = i.button_reply || i.list_reply || {}; r.payload = cut(b.id, 300); r.body = cut(b.title, 200); }
      else if (m.type === 'audio' || m.type === 'voice') { r.media_id = cut(m.audio && m.audio.id, 200); r.mime = cut(m.audio && m.audio.mime_type, 80); }
      else if (m.type === 'image' || m.type === 'document') { const x = m[m.type] || {}; r.media_id = cut(x.id, 200); r.mime = cut(x.mime_type, 80); r.body = cut(x.caption, 1000); }
      if (r.phone) rows.push(r);
    }
  }
  return rows;
}

export function makeHandler(env: Record<string, string>, fetchImpl: typeof fetch = fetch) {
  const text = (s: string, status = 200) => new Response(s, { status, headers: { 'content-type': 'text/plain' } });
  return async (req: Request): Promise<Response> => {
    try {
      if (req.method === 'GET') {
        const u = new URL(req.url);
        if (env.WHATSAPP_VERIFY_TOKEN && u.searchParams.get('hub.mode') === 'subscribe' && same(u.searchParams.get('hub.verify_token') || '', env.WHATSAPP_VERIFY_TOKEN))
          return text(u.searchParams.get('hub.challenge') || '');
        return text('forbidden', 403);
      }
      if (req.method !== 'POST') return text('method not allowed', 405);
      if (!env.WHATSAPP_APP_SECRET || !env.SB_SECRET_KEY || !env.SUPABASE_URL) return text('not set up', 500);
      const raw = await req.text();
      const got = (req.headers.get('x-hub-signature-256') || '').replace(/^sha256=/, '');
      const secret = String(env.WHATSAPP_APP_SECRET).trim(); // a space or new line pasted with the secret must not break it
      if (!got || !same(got, await sign(secret, raw))) { console.error('bad signature', 'secretLen=' + secret.length, 'hasHeader=' + !!got, 'bodyLen=' + raw.length); return text('bad signature', 401); }
      let rows: any[] = [];
      try { rows = parseMessages(JSON.parse(raw)); } catch (e) { return text('ok'); }
      if (rows.length) {
        const r = await fetchImpl(`${env.SUPABASE_URL}/rest/v1/wa_inbox?on_conflict=wamid`, { method: 'POST', headers: { apikey: env.SB_SECRET_KEY, Authorization: 'Bearer ' + env.SB_SECRET_KEY, 'Content-Type': 'application/json', Prefer: 'resolution=ignore-duplicates,return=minimal' }, body: JSON.stringify(rows) });
        if (!r.ok) { console.error('wa_inbox insert failed', r.status, (await r.text()).slice(0, 200)); return text('retry', 500); } // Meta will try again
      }
      return text('ok');
    } catch (e) { console.error('whatsapp-webhook error', (e as Error).message); return text('error', 500); }
  };
}

// @ts-ignore Deno exists when this runs on Supabase
const D = (globalThis as any).Deno;
if (D && D.serve) D.serve(makeHandler({ ...D.env.toObject(), SB_SECRET_KEY: D.env.get('SB_SECRET_KEY') || D.env.get('SUPABASE_SERVICE_ROLE_KEY') || '' })); // falls back to Supabase's built-in key
