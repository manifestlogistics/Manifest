import test from 'node:test';
import assert from 'node:assert/strict';
import { ingestEmail, matchShipment, classify, buildDraft, runDigest, slotNow, slugFrom, cleanBody, isAnsweredByBoard, refTokens } from '../supabase/functions/_shared/digest.mjs';
import { makeHandler, normalize } from '../supabase/functions/email-ingest/index.ts';

const NOW = Date.parse('2026-12-25T10:00:00Z'), ago = h => new Date(NOW - h * 36e5).toISOString();
function db(T) {
  let n = 1;
  const parse = p => { const [t, qs = ''] = p.split('?'); return [t, [...new URLSearchParams(qs)]]; };
  const filt = (rows, q) => { for (const [k, raw] of q) { if (['select', 'order', 'limit', 'on_conflict'].includes(k)) continue; const m = raw.match(/^(not\.)?(\w+)\.(.*)$/), neg = !!m[1], op = m[2], v = m[3];
    rows = rows.filter(r => { const x = r[k]; let ok; if (op === 'eq') ok = String(x) === v; else if (op === 'neq') ok = String(x) !== v; else if (op === 'gte') ok = Date.parse(x) >= Date.parse(v); else if (op === 'is') ok = v === 'null' ? x == null : x != null; else if (op === 'in') ok = v.slice(1, -1).split(',').includes(String(x)); else throw new Error('op ' + op); return neg ? !ok : ok; }); } return rows; };
  return { T,
    get: async p => { const [t, q] = parse(p); let r = filt(T[t] || [], q); const o = q.find(x => x[0] === 'order'); if (o) { const [c, d] = o[1].split('.'); r = [...r].sort((a, b) => (a[c] < b[c] ? -1 : a[c] > b[c] ? 1 : 0) * (d === 'desc' ? -1 : 1)); } const l = q.find(x => x[0] === 'limit'); return (l ? r.slice(0, +l[1]) : r).map(x => ({ ...x })); },
    post: async (p, b, pref = '') => { const [t, q] = parse(p); const oc = (q.find(x => x[0] === 'on_conflict') || [])[1];
      const row = { id: 'r' + n++, created_at: new Date(NOW).toISOString(), ...b };
      if (oc && pref.includes('ignore')) { const ks = oc.split(','); if ((T[t] || []).some(x => ks.every(k => x[k] === row[k] && (k !== 'message_id' || row[k] !== '')))) return pref.includes('representation') ? [] : null; }
      (T[t] = T[t] || []).push(row); return pref.includes('representation') ? [row] : null; },
    patch: async () => {} };
}
const ship = (id, ref, o = {}) => ({ id, owner: 'o1', ref, status: 'in_transit', archived: false, last_reply: ago(2), created_at: ago(100), data: { id: 1, containerId: 'MSKU4829174', bol: 'MAEU228817431', ...o.data }, ...o.top });
const world = () => ({
  profiles: [{ id: 'o1', business_name: 'Rahim Imports', digest_slug: 'abc123def4', digest_on: true, settings: { vault: [{ sid: 's2', type: 'Commercial invoice', number: 'INV-1042' }] } }],
  shipments: [ship('s1', 'PO-5521'), { ...ship('s2', 'PO-5522', { data: { containerId: 'TGHU6620318', bol: 'COSU601928374' } }), status: 'customs_hold' }, ship('s3', 'PO-5523', { data: { containerId: 'CAIU7712093', bol: 'EGLV1' }, top: { last_reply: ago(60) } })],
});
const mail = o => ({ to: ['digest+abc123def4@manifestlogistics.app'], from: 'Sara Khan <sara@buyer.com>', subject: 'Where is PO-5521?', text: 'Hi, where is our order PO-5521? Any update?', message_id: '<m1@x>', date: new Date(NOW).toISOString(), ...o });

test('exact match by order, container, BL and invoice number', () => {
  const ships = world().shipments, vault = world().profiles[0].settings.vault;
  assert.equal(matchShipment({ text: 'about PO 5521 please', ships, vault }).ship.id, 's1');
  assert.equal(matchShipment({ text: 'container TGHU 6620318', ships, vault }).ship.id, 's2'); // a container written with a space still matches exactly
  assert.equal(matchShipment({ text: 'container TGHU6620318', ships, vault }).ship.id, 's2');
  assert.equal(matchShipment({ text: 'BL: EGLV1 stuck', ships, vault }).ship.id, 's3');
  assert.equal(matchShipment({ text: 'invoice inv-1042 is wrong', ships, vault }).ship.id, 's2');
});
test('two shipments named = unmatched, never guessed', () => {
  const r = matchShipment({ text: 'PO-5521 and PO-5522 both', ships: world().shipments });
  assert.equal(r.ship, null); assert.equal(r.how, 'ambiguous'); assert.equal(r.candidates.length, 2);
});
test('partial number match only when exactly one shipment fits', () => {
  const r = matchShipment({ text: 'what about 5523 ?', ships: world().shipments });
  assert.equal(r.how, 'partial'); assert.equal(r.ship.id, 's3');
  assert.equal(matchShipment({ text: 'nothing here 99', ships: world().shipments }).how, 'none');
});
test('classification', () => {
  assert.equal(classify({ subject: 'Invoice dispute', body: 'The amount is wrong, please issue a credit note', from: 'accounts@x.com' }).intent, 'billing_dispute');
  assert.equal(classify({ subject: 'x', body: 'Please send the bill of lading copy urgently', from: 'a@b.com' }).urgency, 'high');
  assert.equal(classify({ subject: 'x', body: 'Please send the bill of lading copy', from: 'a@b.com' }).intent, 'doc_request');
  assert.equal(classify({ subject: 'Vessel delayed', body: 'will arrive late', from: 'ops@msc.com' }).intent, 'delay_notice');
  assert.equal(classify({ subject: 'Update?', body: 'Any update on the container?', from: 'x@y.com' }).intent, 'status_check');
  assert.equal(classify({ subject: 'x', body: 'thanks', from: 'clearing@abc-customs.com' }).role, 'customs');
  assert.equal(classify({ subject: 'x', body: 'thanks', from: 'accounts@abc.com' }).role, 'finance');
});
test('ingest: stores, matches, drafts, logs, dedupes', async () => {
  const d = db(world());
  const r = await ingestEmail(d, mail(), NOW);
  assert.equal(r.status, 'stored'); assert.equal(r.matched, true);
  const e = d.T.inbound_emails[0];
  assert.equal(e.shipment_id, 's1'); assert.equal(e.intent, 'status_check'); assert.equal(e.owner, 'o1');
  const dr = d.T.email_drafts[0];
  assert.match(dr.body, /Hi Sara/); assert.match(dr.body, /In transit/); assert.match(dr.body, /PO-5521/); assert.ok(!dr.confidence_flags.stale_status);
  assert.equal(d.T.messages.length, 1); assert.match(d.T.messages[0].body, /Forwarded email from Sara Khan/);
  assert.equal((await ingestEmail(d, mail(), NOW)).status, 'duplicate'); assert.equal(d.T.inbound_emails.length, 1);
});
test('ingest: unmatched has no shipment and asks for a reference; exception and stale are flagged', async () => {
  const d = db(world());
  await ingestEmail(d, mail({ message_id: '<u1>', subject: 'Hello', text: 'Any news on my cargo please?' }), NOW);
  assert.equal(d.T.inbound_emails[0].shipment_id, null); assert.equal(d.T.email_drafts[0].confidence_flags.unmatched_ref, true); assert.match(d.T.email_drafts[0].body, /order number, container number or bill of lading/);
  assert.equal(d.T.messages, undefined);
  await ingestEmail(d, mail({ message_id: '<u2>', text: 'status of PO-5522 ?', subject: 'PO-5522' }), NOW);
  assert.equal(d.T.email_drafts[1].confidence_flags.exception_row, true);
  await ingestEmail(d, mail({ message_id: '<u3>', text: 'status of PO-5523 ?', subject: 'PO-5523' }), NOW);
  assert.equal(d.T.email_drafts[2].confidence_flags.stale_status, true);
  await ingestEmail(d, mail({ message_id: '<u4>', text: 'invoice INV-1042 is wrong amount', subject: 'dispute' }), NOW);
  assert.equal(d.T.email_drafts[3].confidence_flags.billing_dispute, true); assert.doesNotMatch(d.T.email_drafts[3].body, /\$|USD|PKR/);
});
test('ingest: unknown code, paused workspace, bounce are not stored', async () => {
  const w = world(); const d = db(w);
  assert.equal((await ingestEmail(d, mail({ to: ['digest+zzzzzzzzzz@manifestlogistics.app'] }), NOW)).status, 'unknown');
  assert.equal((await ingestEmail(d, mail({ to: ['hello@x.com'] }), NOW)).status, 'unknown');
  w.profiles[0].digest_on = false; assert.equal((await ingestEmail(d, mail(), NOW)).status, 'paused');
  w.profiles[0].digest_on = true; assert.equal((await ingestEmail(d, mail({ from: 'MAILER-DAEMON@x.com' }), NOW)).status, 'skipped');
  assert.equal(d.T.inbound_emails, undefined);
});
test('reply in the same thread inherits the shipment', async () => {
  const d = db(world());
  await ingestEmail(d, mail(), NOW);
  await ingestEmail(d, mail({ message_id: '<m2>', subject: 'Re: Where is PO-5521?', text: 'thanks, and the ETA?' }), NOW);
  assert.equal(d.T.inbound_emails[1].shipment_id, 's1');
});
test('a forwarded mail is read as the original sender and text', async () => {
  const d = db(world());
  const fwd = 'FYI\n\n---------- Forwarded message ---------\nFrom: Omar Ali <omar@buyer.com>\nDate: Mon, 21 Dec 2026\nSubject: Urgent: PO-5522 documents\nTo: me@rahim.com\n\nPlease send the packing list for PO-5522 asap.';
  await ingestEmail(d, mail({ from: 'me@rahim.com', subject: 'Fwd: Urgent: PO-5522 documents', text: fwd, message_id: '<f1>' }), NOW);
  const e = d.T.inbound_emails[0];
  assert.match(e.sender, /Omar Ali/); assert.equal(e.shipment_id, 's2'); assert.equal(e.intent, 'doc_request'); assert.equal(e.urgency, 'high');
  assert.match(d.T.email_drafts[0].body, /Hi Omar/);
});
test('slugFrom reads forwarded headers', () => { assert.equal(slugFrom({ to: ['a@b.com'], headers: { 'delivered-to': 'digest+abc123def4@manifestlogistics.app' } }), 'abc123def4'); });
test('cleanBody drops quoted history and header lines', () => { assert.equal(cleanBody('Hi\nwhere is it\n\nOn Mon, 3 Aug 2026 at 10:00, Bob wrote:\n> old'), 'Hi\nwhere is it'); });
test('answered by board only when fresh and normal', () => {
  const s = world().shipments;
  assert.equal(isAnsweredByBoard({ intent: 'status_check', state: 'new' }, s[0], NOW), true);
  assert.equal(isAnsweredByBoard({ intent: 'status_check', state: 'new' }, s[1], NOW), false);
  assert.equal(isAnsweredByBoard({ intent: 'status_check', state: 'new' }, s[2], NOW), false);
  assert.equal(isAnsweredByBoard({ intent: 'doc_request', state: 'new' }, s[0], NOW), false);
});
test('runDigest summary and slots', async () => {
  const d = db(world());
  await ingestEmail(d, mail(), NOW);
  await ingestEmail(d, mail({ message_id: '<b>', subject: 'x', text: 'Any news on my cargo?' }), NOW);
  await ingestEmail(d, mail({ message_id: '<c>', subject: 'PO-5522 docs', text: 'please send the packing list for PO-5522' }), NOW);
  const dg = await runDigest(d, 'o1', NOW + 1000);
  assert.deepEqual(dg.summary_json, { total: 3, answered_by_board: 1, exceptions: 1, doc_requests: 1, unmatched: 1 });
  assert.equal(await runDigest(d, 'o1', NOW + 2000), null);
  assert.equal(slotNow({}, 'Asia/Karachi', Date.parse('2026-12-25T03:10:00Z')), 'morning');
  assert.equal(slotNow({ morning: false }, 'Asia/Karachi', Date.parse('2026-12-25T03:10:00Z')), '');
  assert.equal(slotNow({}, 'Asia/Karachi', Date.parse('2026-12-25T05:10:00Z')), '');
});
test('webhook: secret required, json accepted, bad input rejected', async () => {
  const w = world(), d = db(w);
  const fetchImpl = async (url, o) => { const path = url.split('/rest/v1/')[1]; const body = o.body ? JSON.parse(o.body) : undefined; const pref = (o.headers && o.headers.Prefer) || '';
    const res = o.method === 'GET' ? await d.get(path) : await d.post(path, body, pref); return new Response(JSON.stringify(res || []), { status: 200 }); };
  const h = makeHandler({ SUPABASE_URL: 'https://x.supabase.co', SB_SECRET_KEY: 'k', DIGEST_INGEST_SECRET: 'topsecret' }, fetchImpl, () => NOW);
  const req = (sec, body, m = 'POST') => new Request('https://x/f', { method: m, headers: sec ? { 'x-digest-secret': sec } : {}, body: m === 'POST' ? body : undefined });
  assert.equal((await h(req('', '{}'))).status, 401);
  assert.equal((await h(req('wrong', '{}'))).status, 401);
  assert.equal((await h(req('topsecret', '{', 'POST'))).status, 400);
  assert.equal((await h(req('topsecret', '{}', 'GET'))).status, 405);
  const ok = await h(req('topsecret', JSON.stringify({ to: 'digest+abc123def4@manifestlogistics.app', from: 'a@b.com', subject: 'PO-5521?', text: 'where is PO-5521', message_id: 'w1' })));
  assert.equal(ok.status, 200); assert.equal((await ok.json()).status, 'stored');
  const pm = normalize({ From: 'x@y.com', To: 'digest+abc123def4@manifestlogistics.app', Subject: 'S', TextBody: 'T', MessageID: 'pm1', Headers: [{ Name: 'Received', Value: 'junk' }, { Name: 'References', Value: '<r1>' }] });
  assert.equal(pm.message_id, 'pm1'); assert.deepEqual(Object.keys(pm.headers), ['references']);
  assert.equal((await h(new Request('https://x/f', { method: 'POST', headers: { 'x-digest-secret': 'topsecret' }, body: JSON.stringify({ to: 'x@y.com', subject: 's', text: 't' }) }))).status, 202);
});
