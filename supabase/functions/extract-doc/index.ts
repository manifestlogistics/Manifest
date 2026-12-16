// Manifest "Fill in with AI" for documents: one Supabase Edge Function.
//   POST /extract-doc   body {owner, mime, data}   data = the file as base64 (PDF or photo, up to 6 MB)
//   Reads the document with Gemini and returns {type, number, date, ref}. It counts as one AI read on the plan.
// Switch "Verify JWT" OFF for this function. The customer is checked inside the code.
//
// Secrets to add under Edge Functions -> Secrets (names exactly as written):
//   GEMINI_API_KEY      (the same key the worker uses)
//   Optional: GEMINI_MODEL (default gemini-flash-latest), SITE_URL, SB_SECRET_KEY (only if the built-in key is missing)

export const DTYPES = ['Arrival notice', 'Bill of Lading', 'Commercial invoice', 'Packing list', 'Customs entry form', 'Delivery note', 'Invoice', 'Proof of delivery', 'Certificate of origin', 'Insurance', 'Other'];
export const AI_CAP = { starter: 10, growth: 250, pro: 1500, enterprise: 1000000000 } as Record<string, number>;
const MIMES = ['application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/heic', 'image/heif'];
const MAX_B64 = 8.5 * 1024 * 1024; // about 6 MB of file

// ISO 6346: 3 letters + U/J/Z/R + 6 digits + a check digit. A number that fails the check is dropped, never guessed.
export function validContainer(raw: any) {
  const c = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!/^[A-Z]{3}[UJZR]\d{7}$/.test(c)) return '';
  const val = (ch: string) => { if (/\d/.test(ch)) return +ch; let n = ch.charCodeAt(0) - 55; n += Math.floor((n - 1) / 10); return n; };
  let sum = 0; for (let i = 0; i < 10; i++) sum += val(c[i]) * 2 ** i;
  return (sum % 11) % 10 === +c[10] ? c : '';
}
export function cleanDoc(j: any) {
  const o = j && typeof j === 'object' ? j : {};
  const t = String(o.type || '').trim();
  const type = DTYPES.find((x) => x.toLowerCase() === t.toLowerCase()) || (t ? 'Other' : '');
  const number = String(o.number || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  let date = String(o.date || '').trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m || +m[2] < 1 || +m[2] > 12 || +m[3] < 1 || +m[3] > 31 || +m[1] < 2000 || +m[1] > 2100) date = '';
  const ref = String(o.ref || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  const day = (v: any) => { const x = String(v || '').trim(); const k = /^(\d{4})-(\d{2})-(\d{2})$/.exec(x); return k && +k[1] >= 2000 && +k[1] <= 2100 && +k[2] >= 1 && +k[2] <= 12 && +k[3] >= 1 && +k[3] <= 31 ? x : ''; };
  const raw = ([] as any[]).concat(o.container_numbers || o.container_number || []).filter(Boolean);
  const containers = [...new Set(raw.map(validContainer).filter(Boolean))].slice(0, 20);
  const text = (v: any, n: number) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, n);
  return { type, number, date, ref, lastFreeDay: day(o.last_free_day), eta: day(o.eta), portArrival: day(o.port_arrival), containers, containerUnclear: raw.length > 0 && !containers.length, origin: text(o.port_of_loading, 60), dest: text(o.port_of_discharge, 60), shipper: text(o.shipper, 80) };
}

export function planNow(b: any, now = Date.now()) {
  if (!b || !AI_CAP[b.plan]) return 'starter';
  return b.paid || !b.trial_ends || Date.parse(b.trial_ends) > now ? b.plan : 'starter';
}

export function makeHandler(env: Record<string, string>, fetchImpl: typeof fetch = fetch, now: () => number = Date.now, wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))) {
  const SB = env.SUPABASE_URL, KEY = env.SUPABASE_SERVICE_ROLE_KEY || env.SB_SECRET_KEY || '';
  const SITE = (env.SITE_URL || 'https://manifestlogistics.app').replace(/\/$/, '');
  const legacy = KEY.startsWith('eyJ');
  const dbh = (x?: any) => ({ apikey: KEY, ...(legacy ? { Authorization: 'Bearer ' + KEY } : {}), 'Content-Type': 'application/json', ...x });
  const db = async (path: string, o: any = {}) => {
    const r = await fetchImpl(`${SB}/rest/v1/${path}`, { method: o.method || 'GET', headers: dbh(), body: o.body !== undefined ? JSON.stringify(o.body) : undefined });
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

  async function gemini(mime: string, data: string) {
    const model = env.GEMINI_MODEL || 'gemini-flash-latest';
    const prompt = 'You read one shipping or trade document (bill of lading, invoice, packing list, customs form, delivery note, certificate, insurance). Return JSON only with these keys: "type" (exactly one of: ' + DTYPES.join(', ') + '), "number" (the document\'s own number, like the BL number or invoice number, or empty), "date" (the document date as YYYY-MM-DD, or empty), "ref" (a shipment, booking or container reference printed on it, or empty), "last_free_day" (the last free day at the port or terminal, from an arrival notice, as YYYY-MM-DD, or empty), "eta" (the vessel arrival date as YYYY-MM-DD, or empty), "port_arrival" (the date the container arrived or was discharged, as YYYY-MM-DD, or empty), "container_numbers" (a list of every shipping container number printed, each like MSKU1234567: four letters then seven digits; empty list if none), "port_of_loading" (the port the cargo ships from, or empty), "port_of_discharge" (the port it arrives at, or empty), "shipper" (the shipper or exporter name, or empty). Never guess: use an empty string when it is not clearly printed.';
    const body = { contents: [{ parts: [{ text: prompt }, { inline_data: { mime_type: mime, data } }] }], generationConfig: { responseMimeType: 'application/json', temperature: 0 } };
    let last = 0;
    for (const delay of [0, 3000, 8000]) {
      if (delay) await wait(delay);
      const r = await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY }, body: JSON.stringify(body) });
      last = r.status;
      if (r.ok) {
        const j = await r.json();
        const txt = j && j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts && j.candidates[0].content.parts.map((p: any) => p.text || '').join('');
        try { return cleanDoc(JSON.parse(String(txt || '').replace(/^`{3}json|`{3}$/g, '').trim())); } catch (_e) { throw new Error('unreadable'); }
      }
      if (![429, 500, 503].includes(r.status)) break;
    }
    throw new Error('gemini ' + last);
  }

  return async (req: Request) => {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
    if (req.method !== 'POST') return json(req, { error: 'Not found.' }, 404);
    try {
      if (!env.GEMINI_API_KEY) return json(req, { error: 'AI reading is not switched on yet.' }, 404);
      const u = await user(req); if (!u) return json(req, { error: 'Please log in again.' }, 401);
      let b: any = {}; try { b = await req.json(); } catch (_e) { /* empty */ }
      const owner = String(b.owner || u.id), mime = String(b.mime || '').toLowerCase(), data = String(b.data || '');
      if (!/^[0-9a-f-]{36}$/i.test(owner)) return json(req, { error: 'Bad request.' }, 400);
      if (!MIMES.includes(mime)) return json(req, { error: 'AI can read PDFs and photos. For other files, please type the details.' }, 415);
      if (!data || data.length > MAX_B64 || /[^A-Za-z0-9+/=]/.test(data.slice(0, 2000))) return json(req, { error: 'That file is too large for AI reading (limit 6 MB). Please type the details.' }, 413);
      if (owner !== u.id) { // a team member may spend the workspace owner's AI reads, but only if they are really on that team
        const t = await db(`team_members?select=role&owner=eq.${owner}&member=eq.${u.id}&status=eq.active`).catch(() => []);
        if (!t || !t.length || t[0].role === 'viewer') return json(req, { error: 'You do not have access to do that.' }, 403);
      }
      const bill = await db(`billing?select=plan,trial_ends,paid&owner=eq.${owner}`).catch(() => []);
      const plan = planNow(bill && bill[0], now());
      const month = new Date(now()).toISOString().slice(0, 7);
      const sp = await fetchImpl(`${SB}/rest/v1/rpc/spend`, { method: 'POST', headers: dbh(), body: JSON.stringify({ o: owner, k: 'ai', cap: AI_CAP[plan], m: month, n: 1 }) });
      if (!sp.ok) return json(req, { error: 'We could not check your AI reads. Please try again.' }, 502);
      const s = await sp.json();
      if (s.src === 'none') return json(req, { error: `You have used all ${s.cap} AI reads in your plan this month. You can still type the details yourself.`, limit: true }, 402);
      try {
        const out = await gemini(mime, data);
        return json(req, { ...out, used: s.used, cap: s.cap });
      } catch (e) {
        await fetchImpl(`${SB}/rest/v1/rpc/unspend`, { method: 'POST', headers: dbh(), body: JSON.stringify({ o: owner, k: 'ai', m: month, src: s.src, n: 1 }) }).catch(() => {});
        console.error('extract-doc ai failed', (e as Error).message);
        return json(req, { error: 'The AI could not read that file just now. Please try again, or type the details.' }, 502);
      }
    } catch (e) { console.error('extract-doc error', (e as Error).message); return json(req, { error: 'Something went wrong. Please try again.' }, 500); }
  };
}

// @ts-ignore Deno exists when this runs on Supabase
const D = (globalThis as any).Deno;
if (D && D.serve) D.serve(makeHandler(D.env.toObject()));
