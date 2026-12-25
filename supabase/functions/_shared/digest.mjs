// Manifest Email Digest: the shared logic. Pure functions plus two small helpers that talk to the database through
// an adapter { get(path), post(path, body, prefer), patch(path, body) } (the worker's db and the edge function's REST helper both fit).
// Used by the edge function "email-ingest" and by the worker. Nothing in here sends an email. Drafts are only text.

export const STALE_HOURS = 24;
const ACTIVE = s => s && !s.archived && s.status !== 'cancelled';
const HOUR = 36e5;

/* ---------- small helpers ---------- */
const norm = v => String(v == null ? '' : v).toUpperCase().replace(/[^A-Z0-9]/g, '');
const cut = (v, n) => String(v == null ? '' : v).slice(0, n);
export const addrOf = v => { const m = /<([^>]+)>/.exec(String(v || '')); return (m ? m[1] : String(v || '')).trim().toLowerCase(); };
const nameOf = v => { const s = String(v || '').replace(/<[^>]*>/g, '').replace(/["']/g, '').trim(); return s && !s.includes('@') ? s : ''; };

/** Cut a forwarded/quoted mail down to the part a person wrote, drop signature junk, keep it short. */
export function cleanBody(text) {
  let t = String(text || '').replace(/\r/g, '');
  t = t.split('\n').filter(l => !/^\s*(received|x-[a-z-]+|return-path|delivered-to|dkim-signature|authentication-results|arc-[a-z-]+|mime-version|content-(type|transfer-encoding)|message-id|references|in-reply-to):/i.test(l)).join('\n');
  const q = t.search(/\n\s*(on .{8,80} wrote:|-{2,}\s*original message\s*-{2,}|from:\s.+\n\s*sent:)/i);
  if (q > 5) t = t.slice(0, q);
  t = t.split('\n').filter(l => !/^\s*>/.test(l)).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return t.slice(0, 6000);
}
export const snippetOf = t => cleanBody(t).replace(/\s+/g, ' ').slice(0, 240);

/** The same conversation gets the same key: reply and forward prefixes are removed from the subject. */
export function threadKey(mail) {
  const subj = String(mail.subject || '').replace(/^\s*((re|fw|fwd|aw|sv)\s*:\s*)+/i, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const root = String(mail.references || mail.in_reply_to || '').split(/\s+/).filter(Boolean)[0] || '';
  return (root ? root.replace(/[<>]/g, '') : subj).slice(0, 200);
}

/** A mail the user forwarded to the digest address: find who really wrote it and what they wrote. */
export function unwrapForward(text) {
  const t = String(text || '').replace(/\r/g, '');
  const mk = /(-{3,}\s*forwarded message\s*-{3,}|-{2,}\s*original message\s*-{2,}|^_{5,}\s*$|^begin forwarded message:)/im.exec(t);
  const hdr = mk ? t.slice(mk.index + mk[0].length) : (/^from:.+\n(?:sent|date):/im.test(t) ? t.slice(/^from:.+\n(?:sent|date):/im.exec(t).index) : '');
  if (!hdr) return null;
  const lines = hdr.split('\n'); let i = 0, from = '', subject = '';
  while (i < lines.length && i < 14 && (lines[i].trim() === '' || /^(from|sent|date|to|cc|subject|reply-to):/i.test(lines[i].trim()))) { const m = /^(from|subject):\s*(.*)$/i.exec(lines[i].trim()); if (m) { if (m[1].toLowerCase() === 'from') from = m[2]; else subject = m[2]; } i++; }
  if (!from) return null;
  return { from: from.replace(/\\?\*/g, '').trim(), subject, text: lines.slice(i).join('\n') };
}

/* ---------- references ---------- */
const STOP = new Set(['THANK', 'THANKS', 'PLEASE', 'REGARDS', 'HELLO', 'URGENT', 'ATTACHED', 'KINDLY', 'SHIPMENT', 'CONTAINER', 'INVOICE', 'ORDER', 'STATUS', 'UPDATE']);

/** Everything in the text that could be a reference, as normalized tokens (letters and digits only). */
export function refTokens(text) {
  const up = String(text || '').toUpperCase();
  const out = new Set();
  for (const m of up.matchAll(/[A-Z0-9][A-Z0-9\-_/.]{2,}[A-Z0-9]/g)) {
    const n = norm(m[0]);
    if (n.length >= 4 && /\d/.test(n) && !STOP.has(n)) out.add(n);
    for (const part of m[0].split(/[\-_/.]/)) { const p = norm(part); if (p.length >= 5 && /\d/.test(p) && /[A-Z]/.test(p)) out.add(p); }
  }
  for (const m of up.matchAll(/\b([A-Z]{2,5})[\s#:.\-]*([0-9]{3,})\b/g)) out.add(m[1] + m[2]); // "PO 5521", "INV #1042"
  for (const m of up.matchAll(/\b(\d{3})[\s-]?(\d{8})\b/g)) out.add(m[1] + m[2]); // air waybill 176-12345675
  return out;
}

/** The numbers that identify a shipment: order no, container, BL, truck, AWB, invoice and other document numbers, custom fields. */
export function shipIds(ship, vault = []) {
  const d = (ship && ship.data) || {}, ids = [];
  const add = (v, kind) => { const n = norm(v); if (n.length >= 4) ids.push({ id: n, kind, raw: String(v) }); };
  add(ship.ref, 'order'); add(d.containerId, 'container'); add(d.bol, 'BL'); add(d.vehicle, 'truck'); add(d.awb, 'AWB'); add(d.invoiceNo, 'invoice');
  for (const x of vault || []) if (x && x.number && (x.sid === d.id || x.sid === ship.id)) add(x.number, /invoice/i.test(x.type || '') ? 'invoice' : 'document');
  for (const k of Object.keys(d.docs || {})) { const n = d.docs[k] && d.docs[k].number; if (n) add(n, /invoice/i.test(k) ? 'invoice' : 'document'); }
  for (const v of Object.values(d.cf || {})) if (typeof v === 'string' || typeof v === 'number') add(v, 'field');
  return ids;
}

/**
 * Match a mail to a shipment. Exact reference first. Nothing found or more than one shipment found = unmatched (null).
 * Only after that a careful partial match (the digits of an order number such as 5521 for PO-5521), and only when exactly one shipment fits.
 * Returns { ship, how, refs, candidates }.
 */
export function matchShipment({ text, ships, vault = [] }) {
  const tokens = refTokens(text), hits = [];
  const live = (ships || []).filter(ACTIVE);
  for (const s of live) for (const x of shipIds(s, vault)) if (tokens.has(x.id)) { hits.push({ ship: s, kind: x.kind, raw: x.raw }); break; }
  const refs = hits.map(h => ({ kind: h.kind, value: h.raw }));
  if (hits.length === 1) return { ship: hits[0].ship, how: 'exact', refs, candidates: [] };
  if (hits.length > 1) return { ship: null, how: 'ambiguous', refs, candidates: hits.slice(0, 5).map(h => h.ship.id) };
  // partial: digits-only tail of the order number found as a loose number in the mail
  const nums = new Set([...String(text || '').matchAll(/(?<![A-Za-z0-9])(\d{4,8})(?![A-Za-z0-9])/g)].map(m => m[1]));
  const part = live.filter(s => { const dg = String(s.ref || '').replace(/\D/g, ''); return dg.length >= 4 && nums.has(dg); });
  if (part.length === 1) return { ship: part[0], how: 'partial', refs: [{ kind: 'order', value: part[0].ref }], candidates: [] };
  if (part.length > 1) return { ship: null, how: 'ambiguous', refs: [], candidates: part.slice(0, 5).map(s => s.id) };
  return { ship: null, how: 'none', refs: [], candidates: [] };
}

/* ---------- classification ---------- */
const has = (t, re) => re.test(t);
export function classify({ subject = '', body = '', from = '' }) {
  const t = (subject + '\n' + body).toLowerCase();
  let intent = 'other';
  if (has(t, /\b(invoice (is )?(wrong|incorrect|disput\w*)|dispute|overcharg\w*|wrong (amount|charge)|incorrect (amount|charge)|credit note|refund|payment (is )?(overdue|pending|due)|overdue payment|outstanding (amount|balance|payment)|demurrage (charge|bill|invoice)|detention (charge|bill)|charged|billing|please pay|remittance)\b/)) intent = 'billing_dispute';
  else if (has(t, /\b(send|share|provide|need|require|attach|forward|missing|awaiting|pending)\b.{0,60}\b(bl|bill of lading|invoice|packing list|documents?|docs|pod|proof of delivery|delivery note|certificate|customs entry|copy|copies|paperwork)\b|\b(bl|bill of lading|packing list|pod|proof of delivery|paperwork)\b.{0,40}\b(please|required|needed|copy)\b/)) intent = 'doc_request';
  else if (has(t, /\b(delay\w*|postpone\w*|reschedul\w*|held up|on hold|customs hold|stuck|congestion|missed (the )?(vessel|sailing|cut-?off)|rolled|will (arrive|be) late|running late|detained|breakdown|accident)\b/)) intent = 'delay_notice';
  else if (has(t, /\b(where is|status|update|eta|etd|when will|when does|tracking|any news|follow(ing)? up|checking in|reminder|has it (arrived|shipped|left|cleared))\b|\?\s*$/m)) intent = 'status_check';
  let urgency = 'normal';
  if (has(t, /\b(urgent\w*|asap|immediately|right away|today|escalat\w*|penalt\w*|demurrage|deadline|overdue|critical|emergency|final notice|!!)\b/) || (intent === 'delay_notice' && has(t, /\b(customs hold|missed|detained|accident)\b/))) urgency = 'high';
  else if (intent === 'other' && has(t, /\b(fyi|for your information|thanks|thank you|noted|no action)\b/)) urgency = 'low';
  else if (intent === 'other') urgency = 'low';
  if (/forwarding confirmation|confirm (the )?forwarding|verification code/i.test(subject)) { intent = 'other'; urgency = 'high'; } // Gmail's one-time code mail: show it first
  const addr = addrOf(from), dom = addr.split('@')[1] || '', local = addr.split('@')[0] || '', sig = t.slice(-400);
  let role = 'unknown';
  if (has(local + ' ' + dom + ' ' + sig, /\b(accounts?|finance|billing|payables?|receivables?|accounting|ar@|ap@)\b/)) role = 'finance';
  else if (has(local + ' ' + dom + ' ' + sig, /(customs|clearing|clearance|broker|\bcha\b|fbr|port\b)/)) role = 'customs';
  else if (has(local + ' ' + dom + ' ' + sig, /(maersk|msc|cma|hapag|evergreen|cosco|one-line|yangming|shipping|freight|logistics|transport|trucking|carrier|cargo|lines?\b)/)) role = 'carrier';
  else if (has(t, /\b(our (order|shipment|cargo|goods|container)|my (order|shipment|cargo|goods)|we (are )?(waiting|expecting)|buyer|customer|client)\b/)) role = 'client';
  return { intent, urgency, role };
}

/* ---------- shipment facts for drafts and the board check ---------- */
export const STATUS_LABEL = { pending: 'Awaiting reply', in_transit: 'In transit', on_track: 'On track', delayed: 'Delayed', customs_hold: 'Customs hold', delivered: 'Delivered', cancelled: 'Cancelled' };
const ts = v => { if (typeof v === 'number') return v; const n = v ? Date.parse(v) : NaN; return Number.isFinite(n) ? n : 0; };
export function lastUpdated(ship) { const d = (ship && ship.data) || {}; return Math.max(ts(ship && ship.last_reply), ts(d.statusAt), ts(d.updatedAt)) || ts(ship && ship.created_at) || 0; }
export const isException = ship => !!ship && (ship.status === 'delayed' || ship.status === 'customs_hold' || !!((ship.data || {}).review));
export function isStale(ship, now) { const u = lastUpdated(ship); return !u || now - u > STALE_HOURS * HOUR; }
const ago = (ms, now) => { if (!ms) return 'not updated yet'; const h = Math.floor((now - ms) / HOUR); return h < 1 ? 'less than an hour ago' : h < 48 ? h + ' hour' + (h === 1 ? '' : 's') + ' ago' : Math.floor(h / 24) + ' days ago'; };
const dateOf = v => { const t = ts(v); return t ? new Date(t).toISOString().slice(0, 10) : ''; };
export function etaOf(ship) { const d = ship.data || {}; return dateOf(ship.eta) || dateOf(d.portArrival) || dateOf(d.eta) || ''; }
export function docsOnFile(ship, vault = []) {
  const d = ship.data || {}, out = new Set();
  for (const k of Object.keys(d.docs || {})) if (d.docs[k]) out.add(k);
  for (const x of vault || []) if (x && (x.sid === d.id || x.sid === ship.id) && x.type) out.add(x.type);
  return [...out];
}

/** Is this mail already answered by what the board shows? A plain status question about a fresh, normal shipment is. */
export function isAnsweredByBoard(email, ship, now) {
  if (!ship || email.state === 'answered') return email.state === 'answered';
  if (email.intent !== 'status_check') return false;
  return !isException(ship) && !isStale(ship, now);
}

/* ---------- the reply draft (text only, never sent) ---------- */
export function buildDraft({ email, ship, vault = [], now, from = {} }) {
  const first = (nameOf(email.sender) || '').split(/\s+/)[0];
  const hi = `Hi ${first || 'there'},`;
  const sign = `\n\nKind regards,\n${from.name || ''}${from.biz ? '\n' + from.biz : ''}`.replace(/\n$/, '');
  const flags = {};
  if (email.intent === 'billing_dispute') flags.billing_dispute = true;
  if (!ship) {
    flags.unmatched_ref = true;
    return { body: `${hi}\n\nThanks for your email. We could not match it to one of our shipments yet. Could you please send the order number, container number or bill of lading number you are asking about?\n\nWe will come straight back to you once we have it.${sign}`, flags };
  }
  const label = STATUS_LABEL[ship.status] || ship.status, eta = etaOf(ship), upd = lastUpdated(ship);
  if (isException(ship)) flags.exception_row = true;
  if (isStale(ship, now)) flags.stale_status = true;
  if (email.match_how === 'partial') flags.partial_match = true;
  const facts = `Status: ${label}${eta ? `\nExpected arrival: ${eta}` : ''}\nLast updated: ${ago(upd, now)}`;
  let mid;
  if (email.intent === 'billing_dispute') mid = `Thank you for raising this about ${ship.ref}. We are checking the billing details and will reply with a confirmed answer shortly.\n\nFor reference, the shipment currently shows:\n${facts}`;
  else if (email.intent === 'doc_request') {
    const have = docsOnFile(ship, vault);
    mid = have.length ? `Thanks for your message about ${ship.ref}. The documents we hold for this shipment are: ${have.join(', ')}.\n\nIf you need something that is not on this list, please tell us which one and we will chase it.` : `Thanks for your message about ${ship.ref}. We do not hold any documents for this shipment yet. We are asking the transporter for them and will forward them as soon as they arrive.`;
  } else if (email.intent === 'delay_notice') mid = `Thank you for letting us know about ${ship.ref}. We are confirming the new timing with the transporter and will update you.\n\nCurrent position on our side:\n${facts}`;
  else mid = `Thanks for your message about ${ship.ref}.\n\n${facts}`;
  if (flags.stale_status || flags.exception_row) mid += `\n\n(We are confirming this with the transporter now and will send an update if anything changes.)`;
  return { body: `${hi}\n\n${mid}${sign}`, flags };
}

/* ---------- ingestion ---------- */
const RE_SLUG = /digest\+([a-z0-9]{6,24})@/i;
/** Find the workspace code in any address or header of the mail. */
export function slugFrom(mail) {
  const bits = [].concat(mail.to || [], mail.cc || [], mail.delivered_to || [], mail.original_to || [], Object.values(mail.headers || {})).map(x => String(x || ''));
  for (const b of bits) { const m = RE_SLUG.exec(b); if (m) return m[1].toLowerCase(); }
  return '';
}

/**
 * Store one forwarded mail. Returns { status: 'stored'|'duplicate'|'paused'|'unknown'|'skipped', ... }.
 * db: { get, post, patch }. Never throws for ordinary bad input.
 */
export async function ingestEmail(db, mail, now = Date.now()) {
  const slug = mail.slug || slugFrom(mail);
  if (!slug) return { status: 'unknown' };
  const prof = ((await db.get(`profiles?select=id,business_name,digest_on,settings&digest_slug=eq.${encodeURIComponent(slug)}&limit=1`)) || [])[0];
  if (!prof) return { status: 'unknown' };
  if (prof.digest_on === false) return { status: 'paused' };
  const owner = prof.id;
  const messageId = cut(String(mail.message_id || mail.messageId || '').replace(/[<>]/g, ''), 300);
  let subject = cut(mail.subject, 300), sender = cut(mail.from, 300);
  if (!subject && !mail.text) return { status: 'skipped' };
  if (/^(mailer-daemon|postmaster)@/i.test(addrOf(sender)) || /auto[- ]?(reply|submitted)|out of office/i.test(subject + ' ' + ((mail.headers || {})['auto-submitted'] || ''))) return { status: 'skipped' };
  if (messageId) {
    const dup = ((await db.get(`inbound_emails?select=id&owner=eq.${owner}&message_id=eq.${encodeURIComponent(messageId)}&limit=1`)) || [])[0];
    if (dup) return { status: 'duplicate', id: dup.id };
  }
  const fw = unwrapForward(mail.text);
  const body = cleanBody(fw ? fw.text : mail.text), key = threadKey(mail);
  const fwSubject = fw && fw.subject ? fw.subject : '';
  const ships = (await db.get(`shipments?select=*&owner=eq.${owner}&archived=eq.false&limit=1000`)) || [];
  const vault = (prof.settings && Array.isArray(prof.settings.vault)) ? prof.settings.vault : [];
  if (fw) sender = cut(fw.from, 300);
  let m = matchShipment({ text: subject + '\n' + fwSubject + '\n' + body, ships, vault });
  if (!m.ship && m.how === 'none' && key) { // same conversation as a mail we already linked
    const prev = ((await db.get(`inbound_emails?select=shipment_id&owner=eq.${owner}&thread_key=eq.${encodeURIComponent(key)}&shipment_id=not.is.null&order=received_at.desc&limit=1`)) || [])[0];
    const s = prev && ships.find(x => x.id === prev.shipment_id);
    if (s) m = { ship: s, how: 'thread', refs: [], candidates: [] };
  }
  const c = classify({ subject: fwSubject || subject, body, from: sender });
  const row = {
    owner, shipment_id: m.ship ? m.ship.id : null, thread_key: key, message_id: messageId, sender, sender_role_guess: c.role, subject,
    snippet: snippetOf(fw ? fw.text : mail.text), body, intent: c.intent, urgency: c.urgency, refs: m.refs, match_how: m.how, candidates: m.candidates,
    received_at: mail.date && Number.isFinite(Date.parse(mail.date)) ? new Date(mail.date).toISOString() : new Date(now).toISOString(), raw_ref: messageId || key,
  };
  const saved = ((await db.post('inbound_emails?on_conflict=owner,message_id', row, 'resolution=ignore-duplicates,return=representation')) || [])[0];
  if (!saved) return { status: 'duplicate' };
  const email = { ...row, id: saved.id, state: 'new' };
  const d = buildDraft({ email, ship: m.ship, vault, now, from: { biz: prof.business_name || '' } });
  await db.post('email_drafts?on_conflict=inbound_email_id', { owner, inbound_email_id: saved.id, shipment_id: row.shipment_id, body: d.body, confidence_flags: d.flags, status: 'draft' }, 'resolution=ignore-duplicates,return=minimal');
  if (m.ship) { // a short line in the shipment's history
    await db.post('messages', { owner, shipment_id: m.ship.id, direction: 'in', channel: 'email', kind: 'rep', body: `Forwarded email from ${nameOf(sender) || addrOf(sender)}: "${cut(subject, 90)}" (${c.intent.replace('_', ' ')}${m.how === 'partial' ? ', partial reference match' : ''}).` });
  }
  return { status: 'stored', id: saved.id, matched: !!m.ship, how: m.how, intent: c.intent, urgency: c.urgency };
}

/* ---------- digest run ---------- */
export function summarize(emails, shipById, now) {
  const s = { total: emails.length, answered_by_board: 0, exceptions: 0, doc_requests: 0, unmatched: 0 };
  for (const e of emails) {
    const sh = e.shipment_id ? shipById[e.shipment_id] : null;
    if (!sh) s.unmatched++;
    if (e.intent === 'doc_request') s.doc_requests++;
    if (sh && isException(sh)) s.exceptions++;
    if (isAnsweredByBoard(e, sh, now)) s.answered_by_board++;
  }
  return s;
}

/** Build a digest row covering everything since the last digest. Returns the saved row, or null if there is nothing new. */
export async function runDigest(db, owner, now = Date.now(), opts = {}) {
  const last = ((await db.get(`email_digests?select=period_end&owner=eq.${owner}&order=period_end.desc&limit=1`)) || [])[0];
  const start = last ? Date.parse(last.period_end) : now - 24 * HOUR;
  const emails = (await db.get(`inbound_emails?select=*&owner=eq.${owner}&received_at=gte.${encodeURIComponent(new Date(start).toISOString())}&state=neq.dismissed&order=received_at.desc&limit=500`)) || [];
  if (!emails.length && !opts.force) return null;
  const ids = [...new Set(emails.map(e => e.shipment_id).filter(Boolean))];
  const ships = ids.length ? (await db.get(`shipments?select=*&id=in.(${ids.join(',')})`)) || [] : [];
  const byId = Object.fromEntries(ships.map(s => [s.id, s]));
  const row = { owner, period_start: new Date(start).toISOString(), period_end: new Date(now).toISOString(), status: 'ready', summary_json: summarize(emails, byId, now) };
  return ((await db.post('email_digests', row, 'return=representation')) || [])[0] || row;
}

/** Cadence: three daily slots, in the workspace's own time zone. Returns the slot name if `now` is inside one, else ''. */
export const SLOTS = { morning: 8, mid: 13, eod: 18 };
export function slotNow(cadence, tzId, now) {
  let h = 0;
  try { h = Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hour12: false, timeZone: tzId || 'UTC' }).format(new Date(now))) % 24; } catch (e) { h = new Date(now).getUTCHours(); }
  for (const [k, hr] of Object.entries(SLOTS)) if ((cadence || {})[k] !== false && h === hr) return k;
  return '';
}
