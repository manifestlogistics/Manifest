import test from 'node:test';
import assert from 'node:assert/strict';
import { classify, cleanReply, tagFrom, buildCheckin, isSilent, replyTo, silenceHours, isAuto, isBounce } from './lib.mjs';
import { main, processDeletions, deletionEmail, processInvites, inviteEmail, processLaunch, launchEmail, processFounders, founderEmail } from './run.mjs';
import { effPlan, capOf, LIMITS } from './lib.mjs';

test('classify reads simple replies', () => {
  assert.equal(classify('On the way, will arrive tomorrow.'), 'in_transit');
  assert.equal(classify('Delivered today. Signed by the receiver.'), 'delivered');
  assert.equal(classify('Will be delivered tomorrow'), 'in_transit');
  assert.equal(classify('Not yet delivered, truck is late'), 'delayed');
  assert.equal(classify('Truck broke down near Multan. About 1 day late.'), 'delayed');
  assert.equal(classify('Reached the port. Waiting for customs examination.'), 'customs_hold');
  assert.equal(classify('Cleared customs this morning, loading now'), 'in_transit');
  assert.equal(classify(''), 'in_transit');
});

test('cleanReply drops the quoted email', () => {
  const raw = 'Left Karachi, on the road.\n\nOn Tue, 10 Nov 2026 at 09:00, Rahim Imports via Manifest <x@gmail.com> wrote:\n> Hi Rahim\n> could you please';
  assert.equal(cleanReply(raw), 'Left Karachi, on the road.');
  assert.equal(cleanReply('Delayed by weather\n\nSent from my iPhone'), 'Delayed by weather');
  assert.equal(cleanReply('Delayed\n\nOn the way: https://manifestlogistics.app/r/?t=abc&s=moving'), 'Delayed');
});

test('tag is found in the address, subject or bounce text', () => {
  assert.equal(tagFrom({ to: ['manifesttracking.updates+a1b2c3d4e5f6@gmail.com'] }), 'a1b2c3d4e5f6');
  assert.equal(tagFrom({ subject: 'Re: Update request: PO-1 [MF-A1B2C3D4E5F6]' }), 'a1b2c3d4e5f6');
  assert.equal(tagFrom({ text: 'Subject: Update request: PO-1 [MF-a1b2c3d4e5f6]' }), 'a1b2c3d4e5f6');
  assert.equal(tagFrom({ to: ['someone@gmail.com'], subject: 'hello' }), '');
});

test('check-in email: language, links, reply address', () => {
  const ship = { ref: 'PO-5521', reply_token: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6', data: { mode: 'import', containerId: 'MSKU4829174' } };
  const profile = { business_name: 'Rahim Imports', settings: { settings: { lang: 'English' } } };
  const m = buildCheckin({ site: 'https://manifestlogistics.app', gmail: 'manifesttracking.updates@gmail.com', ship, transporter: { name: 'Ali', email: 'ali@x.com', language: 'Urdu' }, profile });
  assert.equal(m.lang, 'Urdu');
  assert.match(m.text, /PO-5521/); assert.match(m.text, /MSKU4829174/);
  assert.match(m.text, /https:\/\/manifestlogistics\.app\/r\/\?t=a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6&s=delayed/);
  assert.match(m.html, /dir="rtl"/);
  assert.equal(m.replyTo, 'manifesttracking.updates+a1b2c3d4e5f6@gmail.com');
  assert.match(m.subject, /\[MF-a1b2c3d4e5f6\]$/);
  assert.equal(m.from.name, 'Rahim Imports via Manifest');
  // an unknown language goes out in English, and an empty container leaves no "()"
  const e = buildCheckin({ site: 's', gmail: 'a@gmail.com', ship: { ...ship, data: { mode: 'local', vehicle: '' } }, transporter: { name: 'Bo', email: 'b@x.com', language: 'Zulu' }, profile });
  assert.match(e.text, /^Hi Bo, could you please/); assert.doesNotMatch(e.text, /\(\)/);
  // a business's own wording is used as written
  const c = buildCheckin({ site: 's', gmail: 'a@gmail.com', ship, transporter: { name: 'Bo', email: 'b@x.com', language: 'Urdu' }, profile: { business_name: 'X', settings: { settings: { tpl: 'Salam {{transporter_name}}, status of {{shipment_id}}?' } } } });
  assert.match(c.text, /^Salam Bo, status of PO-5521\?/);
});

test('silence rules', () => {
  const now = Date.parse('2026-11-12T12:00:00Z'), h = n => new Date(now - n * 3600e3).toISOString();
  assert.equal(silenceHours(12), 24); assert.equal(silenceHours(168), 48);
  assert.equal(isSilent({ last_checkin: h(30), last_reply: null, freq_hours: 12 }, now), true);
  assert.equal(isSilent({ last_checkin: h(30), last_reply: h(2), freq_hours: 12 }, now), false);
  assert.equal(isSilent({ last_checkin: h(10), last_reply: null, freq_hours: 12 }, now), false);
  assert.equal(isSilent({ last_checkin: null, last_reply: null, freq_hours: 12 }, now), false);
  assert.equal(isSilent({ last_checkin: h(30), last_reply: h(40), freq_hours: 12 }, now), true);
});

test('auto replies and bounces are recognised', () => {
  assert.equal(isBounce({ from: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>', subject: 'Delivery Status Notification (Failure)' }), true);
  assert.equal(isAuto({ from: 'a@b.com', subject: 'Out of office: back Monday', headers: {} }), true);
  assert.equal(isAuto({ from: 'a@b.com', subject: 'Re: update', headers: { 'auto-submitted': 'auto-replied' } }), true);
  assert.equal(isAuto({ from: 'a@b.com', subject: 'Re: update', headers: {} }), false);
});

/* ---- a tiny pretend database, so the whole run can be tested ---- */
function fakeDb(tables) {
  const T = tables; let id = 1000;
  const val = (row, c) => row[c];
  const cmp = (a, b) => (typeof a === 'string' && /^\d{4}-\d\d-\d\dT/.test(a) ? Date.parse(a) - Date.parse(b) : a < b ? -1 : a > b ? 1 : 0);
  function filter(rows, q) {
    for (const [k, raw] of q) {
      if (['select', 'order', 'limit', 'on_conflict'].includes(k)) continue;
      const m = raw.match(/^(not\.)?(\w+)\.(.*)$/); const neg = !!m[1], op = m[2], v = m[3];
      rows = rows.filter(r => {
        const x = val(r, k); let ok;
        if (op === 'eq') ok = String(x) === v; else if (op === 'lt') ok = x != null && cmp(x, v) < 0; else if (op === 'lte') ok = x != null && cmp(x, v) <= 0;
        else if (op === 'like') ok = String(x).startsWith(v.replace(/\*$/, '')); else if (op === 'is') ok = (v === 'null' ? x == null : x != null);
        else if (op === 'in') ok = v.slice(1, -1).split(',').map(y => y.replace(/^"|"$/g, '')).includes(String(x)); else throw new Error('op ' + op);
        return neg ? !ok : ok;
      });
    }
    return rows;
  }
  const parse = p => { const [t, qs = ''] = p.split('?'); return [t, [...new URLSearchParams(qs)]]; };
  const calls = [];
  return {
    T, calls,
    get: async p => { const [t, q] = parse(p); let rows = filter(T[t] || [], q); const lim = q.find(x => x[0] === 'limit'); if (lim) rows = rows.slice(0, +lim[1]); return rows.map(r => ({ ...r })); },
    post: async (p, body, prefer) => {
      const [t, q] = parse(p); const arr = [].concat(body); calls.push(['POST', t, body]); const made = [];
      for (const b of arr) {
        if (t === 'alerts' && T.alerts.some(a => a.shipment_id === b.shipment_id && a.kind === b.kind && a.text === b.text)) continue;
        const row = { id: 'n' + id++, created_at: new Date().toISOString(), ...b }; (T[t] = T[t] || []).push(row); made.push(row);
      }
      return prefer && prefer.includes('representation') ? made : null;
    },
    patch: async (p, body) => { const [t, q] = parse(p); calls.push(['PATCH', t, body]); filter(T[t], q).forEach(r => Object.assign(r, body)); },
    user: async id => ({ email: id === 'u1' ? 'owner@shop.com' : '' }),
  };
}
const NOW = Date.parse('2026-11-12T12:00:00Z'), ago = h => new Date(NOW - h * 3600e3).toISOString();
function world(followed = true) {
  const w = {
    profiles: [{ id: 'u1', business_name: 'Rahim Imports', settings: { settings: { lang: 'English' } } }],
    transporters: [{ id: 't1', name: 'Ali Transport', email: 'ali@transport.com', language: 'Urdu' }, { id: 't2', name: 'No Email', email: '', language: 'English' }],
    shipments: [
      { id: 's1', owner: 'u1', ref: 'PO-1', transporter_id: 't1', status: 'pending', freq_hours: 12, archived: false, reply_token: 'aaaaaaaaaaaa1111', last_checkin: ago(40), last_reply: null, next_checkin: ago(-12), data: { mode: 'import', containerId: 'C1' } },
      { id: 's2', owner: 'u1', ref: 'PO-2', transporter_id: 't1', status: 'in_transit', freq_hours: 24, archived: false, reply_token: 'bbbbbbbbbbbb2222', last_checkin: ago(5), last_reply: ago(4), next_checkin: ago(1), data: { mode: 'import', containerId: 'C2' } },
      { id: 's3', owner: 'u1', ref: 'PO-3', transporter_id: 't2', status: 'pending', freq_hours: 24, archived: false, reply_token: 'cccccccccccc3333', last_checkin: null, last_reply: null, next_checkin: ago(2), data: {} },
      { id: 's4', owner: 'u1', ref: 'PO-4', transporter_id: 't1', status: 'delivered', freq_hours: 24, archived: false, reply_token: 'dddddddddddd4444', last_checkin: ago(50), last_reply: ago(49), next_checkin: ago(10), data: {} },
    ],
    messages: [], alerts: [], tickets: [{ id: 'k1', owner: 'u1', subject: 'Help', category: 'Billing', urgency: 'Low', body: 'Hello', notified: false }],
  };
  if (followed) w.shipments[0].data.followUp = w.shipments[0].last_checkin; // follow-up already sent, so older tests count only check-ins
  return w;
}
test('a full run: replies, silence, due check-ins, support', async () => {
  const db = fakeDb(world()), mails = [], seen = [];
  const inbox = {
    unread: async () => [
      { uid: 1, from: 'ali@transport.com', to: ['gm+bbbbbbbbbbbb@gmail.com'], cc: [], subject: 'Re: Update request: PO-2 [MF-bbbbbbbbbbbb]', text: 'Delayed by bad weather, about a day late.\n\nOn Wed, 11 Nov 2026 at 10:00, Rahim Imports via Manifest wrote:\n> Hi', headers: {} },
      { uid: 2, from: 'random@x.com', to: ['gm@gmail.com'], cc: [], subject: 'hello there', text: 'spam', headers: {} },
      { uid: 3, from: 'ali@transport.com', to: ['gm+bbbbbbbbbbbb@gmail.com'], cc: [], subject: 'Out of office', text: 'away', headers: { 'auto-submitted': 'auto-replied' } },
    ],
    seen: async uid => seen.push(uid),
  };
  const stat = await main({ GMAIL_USER: 'gm@gmail.com', ADMIN_EMAIL: 'admin@x.com' }, { db, now: NOW, inbox, mailer: { send: async m => mails.push(m) }, log: () => {} });
  const T = db.T;
  // reply handled: status, warn, alert
  const s2 = T.shipments.find(s => s.id === 's2');
  assert.equal(s2.status, 'delayed'); assert.ok(s2.last_reply);
  assert.ok(T.messages.some(m => m.shipment_id === 's2' && m.kind === 'reply' && m.body === 'Reply: "Delayed by bad weather, about a day late."'));
  assert.ok(T.messages.some(m => m.shipment_id === 's2' && m.kind === 'warn' && /Delayed/.test(m.body)));
  assert.deepEqual(seen.sort(), [1, 2, 3]);
  // silence on s1 -> alert once
  assert.ok(mails.some(m => m.to === 'owner@shop.com' && /not responding about PO-1/.test(m.subject)));
  assert.ok(mails.some(m => m.to === 'owner@shop.com' && /PO-2 is delayed/.test(m.subject)));
  // due check-ins: s2 (was due) goes out in Urdu to Ali; s3 has no transporter email and is only pushed back; s4 delivered is skipped
  const out = mails.filter(m => m.to === 'ali@transport.com');
  assert.equal(out.length, 1, 'only one check-in'); assert.match(out[0].subject, /PO-2/);
  assert.equal(T.shipments.find(s => s.id === 's3').last_checkin, null);
  assert.ok(Date.parse(T.shipments.find(s => s.id === 's3').next_checkin) > NOW);
  assert.ok(T.messages.some(m => m.kind === 'sent' && /in Urdu/.test(m.body)));
  assert.equal(Date.parse(s2.next_checkin), NOW + 24 * 3600e3);
  // support message forwarded and marked
  assert.ok(mails.some(m => m.to === 'admin@x.com' && /Help/.test(m.subject)));
  assert.equal(T.tickets[0].notified, true);
  assert.equal(stat.errors, 0);
  // running again straight away does not repeat alerts or emails
  const before = mails.length;
  await main({ GMAIL_USER: 'gm@gmail.com', ADMIN_EMAIL: 'admin@x.com' }, { db, now: NOW + 60e3, inbox: { unread: async () => [], seen: async () => {} }, mailer: { send: async m => mails.push(m) }, log: () => {} });
  assert.equal(mails.length, before, 'nothing new to send');
});

test('a bounce warns the owner once', async () => {
  const db = fakeDb(world()), mails = [];
  const inbox = { unread: async () => [{ uid: 9, messageId: 'm1', from: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>', to: ['gm@gmail.com'], cc: [], subject: 'Delivery Status Notification (Failure)', text: 'Subject: Update request: PO-2 [MF-bbbbbbbbbbbb]', headers: {} }], seen: async () => {} };
  await main({ GMAIL_USER: 'gm@gmail.com' }, { db, now: NOW, inbox, mailer: { send: async m => mails.push(m) }, log: () => {} });
  assert.ok(mails.some(m => /bounced/.test(m.subject)));
  assert.ok(db.T.messages.some(m => m.kind === 'warn' && /could not be delivered/.test(m.body)));
});

test('daily Gmail limit is respected', async () => {
  const w = world(); w.messages = Array.from({ length: 420 }, (_, i) => ({ id: 'x' + i, kind: 'sent', created_at: ago(1) }));
  const db = fakeDb(w), mails = [];
  await main({ GMAIL_USER: 'gm@gmail.com' }, { db, now: NOW, inbox: null, mailer: { send: async m => mails.push(m) }, log: () => {} });
  assert.equal(mails.filter(m => m.to === 'ali@transport.com').length, 0);
});

test('deletion email and purge', async () => {
  const m = deletionEmail({ name: 'Lara', reason: 'Too expensive', deleteAt: '2026-12-17T10:30:00Z', site: 'https://x.app' });
  assert.equal(m.subject, 'Account scheduled for deletion on 17 December 2026');
  assert.match(m.text, /Hi Lara,/);
  assert.match(m.text, /because Too expensive\./);
  assert.doesNotMatch(deletionEmail({ name: 'A', reason: '', deleteAt: '2026-12-17T10:30:00Z', site: 's' }).text, /Why this is happening/);
  const sent = [], patched = [], gone = [];
  const db = { get: async () => [
    { user_id: 'u1', delete_at: '2026-12-17T10:30:00Z', email_sent: false, email: 'a@b.com', name: 'A', reason: '' },
    { user_id: 'u2', delete_at: '2026-11-01T00:00:00Z', email_sent: true, email: 'c@d.com' }],
    patch: async (p, b) => patched.push(p), delUser: async id => gone.push(id) };
  const r = await processDeletions({ db, sendMail: async x => sent.push(x), gmail: 'g@x.com', site: 's', now: Date.parse('2026-11-18T00:00:00Z'), log: () => {} });
  assert.deepEqual([r.emailed, r.deleted, sent.length, gone], [1, 1, 1, ['u2']]);
  assert.equal(patched.length, 1);
});

/* ---- plan limits and packs ---- */
function limitDb(used, packs) {
  const w = world(); w.shipments.find(s => s.id === 's1').next_checkin = ago(1);
  const db = fakeDb(w), st = { email: used, warned: {} }, pk = { email: packs }, log = [];
  db.rpc = async (n, a) => {
    if (n === 'ship_flag') return null;
    log.push([n, a.k, a.cap]);
    if (n === 'unspend') { if (a.src === 'plan') st.email--; else pk.email++; return null; }
    let src, warn = null;
    if (st.email + a.n <= a.cap) { st.email += a.n; src = 'plan'; if (st.email * 5 >= a.cap * 4 && !st.warned['80']) { warn = '80'; st.warned['80'] = 1; } }
    else if (pk.email >= a.n) { pk.email -= a.n; src = 'pack'; }
    else { src = 'none'; if (!st.warned['100']) { warn = '100'; st.warned['100'] = 1; } }
    return { src, used: st.email, cap: a.cap, pack: pk.email, warn };
  };
  return { db, st, pk, log };
}
const TINY = { starter: { email: 300, wa: 0, ai: 0 } };
const runLimits = (db, mails, extra = {}) => main({ GMAIL_USER: 'gm@gmail.com' }, { db, now: NOW, inbox: null, limits: TINY, mailer: { send: async m => mails.push(m) }, log: () => {}, ...extra });

test('over the monthly email limit: waits, warns the owner once, keeps the shipment due', async () => {
  const { db, st } = limitDb(299, 0), mails = [];
  await runLimits(db, mails);
  assert.equal(mails.filter(m => m.to === 'ali@transport.com').length, 1, 'only one check-in fits');
  assert.equal(st.email, 300);
  const notes = mails.filter(m => m.to === 'owner@shop.com' && /Manifest: (80%|you have used all)/.test(m.subject));
  assert.equal(notes.length, 2); assert.ok(notes.some(m => /80%/.test(m.subject))); assert.ok(notes.some(m => /used all/.test(m.subject) && /request a pack/.test(m.text)));
  const waiting = db.T.shipments.filter(s => ['s1', 's2'].includes(s.id) && Date.parse(s.next_checkin) <= NOW);
  assert.equal(waiting.length, 1, 'the blocked one is still due');
  const before = mails.length; await runLimits(db, mails);
  assert.equal(mails.length, before, 'nothing more goes out and no repeat warnings');
});

test('packs are used after the monthly allowance, and a failed send gives the credit back', async () => {
  const a = limitDb(300, 1), mails = [];
  await runLimits(a.db, mails);
  assert.equal(mails.filter(m => m.to === 'ali@transport.com').length, 1); assert.equal(a.pk.email, 0);
  const b = limitDb(10, 0), got = [];
  await runLimits(b.db, got, { mailer: { send: async m => { if (m.to === 'ali@transport.com') throw new Error('smtp down'); } } });
  assert.equal(b.st.email, 10, 'both credits returned');
});

test('if the limits tables are not set up yet, sending still works', async () => {
  const w = world(), db = fakeDb(w), mails = [];
  db.rpc = async () => { throw new Error('function not found'); };
  await runLimits(db, mails);
  assert.equal(mails.filter(m => m.to === 'ali@transport.com').length, 1);
});

test('email is unlimited, and an expired unpaid trial falls back to Starter', () => {
  assert.ok(capOf('starter', 'email') >= 1e8);
  assert.deepEqual([LIMITS.starter.ai, LIMITS.growth.ai, LIMITS.pro.ai, LIMITS.growth.wa, LIMITS.pro.wa], [10, 250, 1500, 500, 2500]);
  const now = Date.parse('2026-11-20T00:00:00Z'), iso = h => new Date(now + h * 3600e3).toISOString();
  assert.equal(effPlan(null, now), 'starter');
  assert.equal(effPlan({ plan: 'growth', trial_ends: iso(10), paid: false }, now), 'growth');
  assert.equal(effPlan({ plan: 'growth', trial_ends: iso(-1), paid: false }, now), 'starter');
  assert.equal(effPlan({ plan: 'growth', trial_ends: iso(-1), paid: true }, now), 'growth');
  assert.equal(effPlan({ plan: 'pro', trial_ends: null, paid: false }, now), 'pro');
});

test('team invitations are emailed once and marked sent', async () => {
  const sent = [], patched = [];
  const db = {
    get: async p => p.startsWith('team_members') ? [{ owner: 'o1', email: 'ali@x.com', role: 'operator' }] : [{ business_name: 'Acme Imports', settings: { user: { name: 'Hiba' } } }],
    patch: async (p, b) => { patched.push([p, b]); },
  };
  const r = await processInvites({ db, sendMail: async x => sent.push(x), gmail: 'g@x.com', site: 'https://s.app', log: () => {} });
  assert.equal(r.sent, 1);
  assert.equal(sent[0].to, 'ali@x.com');
  assert.match(sent[0].subject, /Hiba invited you to join Acme Imports/);
  assert.match(sent[0].text, /https:\/\/s\.app\/app\//);
  assert.deepEqual(patched[0][1], { emailed: true });
  assert.match(inviteEmail({ role: 'viewer', to: 'a@b.c', site: 's' }).text, /view only/);
});

test('launch email waits for launch time, sends once each, skips unsubscribed, and keeps going after a failure', async () => {
  const LAUNCH = Date.parse('2026-12-31T19:00:00Z');
  const gets = [], patched = [], sent = [];
  const rows = [{ id: 1, email: 'a@x.com', unsub_token: '11111111-1111-1111-1111-111111111111' }, { id: 2, email: 'bad@x.com', unsub_token: '22222222-2222-2222-2222-222222222222' }, { id: 3, email: 'c@x.com', unsub_token: '33333333-3333-3333-3333-333333333333' }];
  const db = { get: async p => { gets.push(p); return rows; }, patch: async (p, b) => { patched.push([p, b]); } };
  const sendMail = async m => { if (m.to === 'bad@x.com') throw new Error('smtp'); sent.push(m); };
  // before launch: nothing is read or sent
  let r = await processLaunch({ db, sendMail, gmail: 'g@x.com', site: 'https://s.app', now: LAUNCH - 1, launchAt: LAUNCH, log: () => {} });
  assert.deepEqual([r.sent, r.waiting, gets.length, sent.length], [0, true, 0, 0]);
  // at launch: query skips already-sent and unsubscribed, one failure does not stop the rest
  r = await processLaunch({ db, sendMail, gmail: 'g@x.com', site: 'https://s.app', now: LAUNCH, launchAt: LAUNCH, batch: 30, log: () => {} });
  assert.match(gets[0], /launch_sent_at=is\.null/); assert.match(gets[0], /unsubscribed_at=is\.null/); assert.match(gets[0], /limit=30/);
  assert.deepEqual([r.sent, r.errors], [2, 1]);
  assert.deepEqual(sent.map(m => m.to), ['a@x.com', 'c@x.com']);
  assert.deepEqual(patched.map(x => x[0]), ['subscribers?id=eq.1', 'subscribers?id=eq.3']); // the failed one stays unsent for the next run
  assert.match(sent[0].text, /https:\/\/s\.app\/unsubscribe\/\?t=11111111-1111-1111-1111-111111111111/);
  assert.match(sent[0].headers['List-Unsubscribe'], /unsubscribe\/\?t=1111/);
  assert.match(launchEmail({ site: 's', token: 'x' }).html, /Open Manifest/);
});

test('worker leaves a heartbeat for the status page, and a heartbeat failure never breaks a run', async () => {
  const ENV = { GMAIL_USER: 'gm@gmail.com', ADMIN_EMAIL: 'admin@x.com' };
  const inbox = { unread: async () => [], seen: async () => {} };
  const db = fakeDb(world());
  await main(ENV, { db, now: NOW, inbox, mailer: { send: async () => {} }, aiRead: null, log: () => {} });
  const hb = db.calls.find(c => c[0] === 'POST' && c[1] === 'system_status');
  assert.ok(hb); assert.equal(hb[2].key, 'worker'); assert.equal(hb[2].ts, new Date(NOW).toISOString());
  const bad = fakeDb(world()); const orig = bad.post; bad.post = async (p, ...r) => { if (p.startsWith('system_status')) throw new Error('down'); return orig(p, ...r); };
  const stat = await main(ENV, { db: bad, now: NOW, inbox, mailer: { send: async () => {} }, aiRead: null, log: () => {} });
  assert.ok(stat);
});

test('reply address is plain for non-Gmail mailboxes and tagged for Gmail', async () => {
  const { replyTo } = await import('./lib.mjs');
  assert.equal(replyTo('updates@manifestlogistics.app', 'a1b2c3d4e5f6a7'), 'updates@manifestlogistics.app');
  assert.match(replyTo('x.y@gmail.com', 'a1b2c3d4e5f6a7'), /^x\.y\+.+@gmail\.com$/);
});

test('a reply that someone already opened in the mailbox is still handled, and never twice', async () => {
  const db = fakeDb(world()); db.T.processed_mail = [{ message_id: '__start__', created_at: ago(24) }];
  const mk = (uid, id, seen, hoursAgo, text) => ({ uid, messageId: id, seen, date: ago(hoursAgo), from: 'ali@transport.com', to: ['gm+bbbbbbbbbbbb@gmail.com'], cc: [], subject: 'Re: PO-2 [MF-bbbbbbbbbbbb]', text, headers: {} });
  const mails = [
    mk(1, '<a@x>', true, 2, 'Truck broke down, a day late.'),   // opened by a person, arrived after tracking began -> handle
    mk(2, '<b@x>', true, 48, 'Old reply already handled before tracking.'), // opened, older than tracking -> leave alone
    mk(3, '<c@x>', false, 1, 'Reached the port.'),               // unread -> handle
  ];
  db.T.processed_mail.push({ message_id: '<c@x>' });             // but this one was recorded as handled already
  const seen = [];
  const inbox = { unread: async () => { throw new Error('should not be used'); }, recent: async () => mails, seen: async uid => seen.push(uid) };
  const env = { GMAIL_USER: 'gm@gmail.com', ADMIN_EMAIL: 'admin@x.com' };
  await main(env, { db, now: NOW, inbox, mailer: { send: async () => {} }, log: () => {} });
  const replies = db.T.messages.filter(m => m.kind === 'reply');
  assert.equal(replies.length, 1); assert.match(replies[0].body, /a day late/);
  assert.deepEqual(seen, [1]);
  assert.ok(db.T.processed_mail.some(r => r.message_id === '<a@x>'));
  // running again does not repeat it
  await main(env, { db, now: NOW + 5 * 60e3, inbox, mailer: { send: async () => {} }, log: () => {} });
  assert.equal(db.T.messages.filter(m => m.kind === 'reply').length, 1);
});

test('without the tracking table the worker still reads unread mail only', async () => {
  const db = fakeDb(world()); const real = db.get;
  db.get = async p => { if (p.startsWith('processed_mail')) throw new Error('GET processed_mail failed (404)'); return real(p); };
  let usedUnread = false;
  const inbox = { unread: async () => { usedUnread = true; return []; }, recent: async () => [], seen: async () => {} };
  await main({ GMAIL_USER: 'gm@gmail.com', ADMIN_EMAIL: 'admin@x.com' }, { db, now: NOW, inbox, mailer: { send: async () => {} }, log: () => {} });
  assert.ok(usedUnread);
});

test('AI reader: reads a voice note, counts the read, and falls back to keywords when unsure or failing', async () => {
  const mk = (uid, id, text, files = []) => ({ uid, messageId: id, seen: false, date: ago(1), from: 'ali@transport.com', to: ['gm+bbbbbbbbbbbb@gmail.com'], cc: [], subject: 'Re: PO-2 [MF-bbbbbbbbbbbb]', text, headers: {}, files });
  const env = { GMAIL_USER: 'gm@gmail.com', ADMIN_EMAIL: 'admin@x.com' };
  const run = async (m, aiRead) => { const db = fakeDb(world()); db.T.processed_mail = []; const inbox = { unread: async () => [m], seen: async () => {} }; await main(env, { db, now: NOW, inbox, aiRead, mailer: { send: async () => {} }, log: () => {} }); return db; };
  // voice note, no text: the AI hears 'customs' and the status follows it
  let called = null;
  let db = await run(mk(1, '<v@x>', '', [{ mime: 'audio/ogg', data: 'AAAA' }]), async a => { called = a; return { status: 'customs_hold', confidence: 0.9, summary: 'Held for customs exam at Karachi port.', eta: '', location: 'Karachi port', transcript: 'container is held for customs' }; });
  assert.equal(called.files.length, 1);
  assert.equal(db.T.shipments.find(s => s.id === 's2').status, 'customs_hold');
  assert.ok(db.T.messages.some(m => m.kind === 'rep' && /AI read: Held for customs/.test(m.body)));
  // low confidence: keyword rules decide
  db = await run(mk(2, '<w@x>', 'Truck broke down, a day late.'), async () => ({ status: 'delivered', confidence: 0.3, summary: 'unsure', eta: '', location: '', transcript: '' }));
  assert.equal(db.T.shipments.find(s => s.id === 's2').status, 'delayed');
  // the AI errors out: nothing breaks, keyword rules decide
  db = await run(mk(3, '<y@x>', 'Delivered this morning, signed.'), async () => { throw new Error('AI request failed (500)'); });
  assert.equal(db.T.shipments.find(s => s.id === 's2').status, 'delivered');
  // an unclear voice note changes nothing
  db = await run(mk(4, '<z@x>', '', [{ mime: 'audio/ogg', data: 'AAAA' }]), async () => ({ status: 'unclear', confidence: 0.2, summary: '', eta: '', location: '', transcript: '' }));
  // (the shipment is also due a check-in in this run, which sets it to 'pending'; the voice note itself changed nothing)
  assert.equal(db.T.shipments.find(s => s.id === 's2').status, 'pending');
  assert.ok(!db.T.messages.some(m => m.kind === 'rep' && /AI read/.test(m.body)));
});

test('AI answers are cleaned, and the request goes to Gemini with the key in a header', async () => {
  const { cleanAI, makeAI, pickStatus } = await import('./ai.mjs');
  assert.equal(cleanAI('not json'), null);
  assert.equal(cleanAI({ status: 'hacked', confidence: 5 }).status, 'unclear');
  assert.equal(cleanAI({ status: 'delayed', confidence: 5 }).confidence, 1);
  assert.deepEqual(pickStatus({ status: 'delayed', confidence: 0.9 }, 'in_transit'), { status: 'delayed', by: 'ai' });
  assert.deepEqual(pickStatus({ status: 'unclear', confidence: 0.9 }, 'in_transit'), { status: 'in_transit', by: 'rules' });
  assert.equal(makeAI({}), null);
  let seen;
  const f = async (url, o) => { seen = { url, o }; return { ok: true, text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"status":"delivered","confidence":0.95,"summary":"Delivered."}' }] } }] }) }; };
  const out = await makeAI({ GEMINI_API_KEY: 'k' }, f)({ ref: 'PO-1', text: 'delivered', files: [{ mime: 'application/pdf', data: 'QQ==' }] });
  assert.equal(out.status, 'delivered');
  assert.match(seen.url, /generativelanguage\.googleapis\.com\/v1beta\/models\/.+:generateContent$/);
  assert.equal(seen.o.headers['x-goog-api-key'], 'k'); assert.ok(!seen.url.includes('k=') );
  assert.match(seen.o.body, /inline_data/);
});

test('a busy Gemini (503) is retried before giving up', async () => {
  const { makeAI } = await import('./ai.mjs');
  let n = 0;
  const f = async () => (++n < 3 ? { ok: false, status: 503, text: async () => 'busy' } : { ok: true, status: 200, text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"status":"delayed","confidence":0.9,"summary":"Late."}' }] } }] }) });
  const out = await makeAI({ GEMINI_API_KEY: 'k', AI_RETRY_MS: '[1,1]' }, f)({ ref: 'X', text: 'late' });
  assert.equal(out.status, 'delayed'); assert.equal(n, 3);
  let m = 0; const g = async () => (++m, { ok: false, status: 400, text: async () => 'bad' });
  await assert.rejects(makeAI({ GEMINI_API_KEY: 'k', AI_RETRY_MS: '[1,1]' }, g)({ ref: 'X', text: 'a' }), /400/); assert.equal(m, 1);
});

/* ---- WhatsApp ---- */
import { makeWA, bodyFor, normPhone, WA_LANG } from './wa.mjs';
const waWorld = (plan = 'growth') => {
  const w = world();
  w.billing = [{ owner: 'u1', plan, paid: true, trial_ends: null }];
  w.transporters = [{ id: 't1', name: 'Ali Transport', email: 'ali@transport.com', phone: '+92 300 1234567', language: 'Urdu' }, { id: 't2', name: 'Bo', email: '', phone: '+44 7700 900123', language: 'Zulu' }];
  w.shipments = [
    { id: 's1', owner: 'u1', ref: 'PO-1', transporter_id: 't1', channel: 'both', status: 'pending', freq_hours: 12, archived: false, reply_token: 'aaaaaaaaaaaa1111', last_checkin: ago(5), last_reply: null, next_checkin: ago(1), data: { mode: 'import', containerId: 'MSKU1' } },
    { id: 's2', owner: 'u1', ref: 'PO-2', transporter_id: 't2', channel: 'both', status: 'pending', freq_hours: 12, archived: false, reply_token: 'bbbbbbbbbbbb2222', last_checkin: ago(5), last_reply: null, next_checkin: ago(1), data: {} },
  ];
  w.tickets = []; w.wa_sent = []; w.wa_inbox = [];
  return w;
};
const fakeWA = (fail) => { const sent = [], texts = [], briefs = []; return { sent, texts, briefs, sendText: async a => { texts.push(a); return 'wamid.t'; }, sendBriefing: async a => { briefs.push(a); return 'wamid.b'; }, sendCheckin: async a => { sent.push(a); if (fail && fail(a)) throw new Error(fail(a)); return 'wamid.' + sent.length; }, media: async id => ({ mime: 'audio/ogg', data: 'QQ==' }) }; };
const noMail = { send: async () => {} };

test('WhatsApp check-in goes out in the transporter\'s language and is remembered; email is only the fallback', async () => {
  const db = fakeDb(waWorld()), mails = [], wa = fakeWA();
  const st = await main({ GMAIL_USER: 'gm@gmail.com' }, { db, now: NOW, mailer: { send: async m => mails.push(m) }, wa, log: () => {} });
  assert.equal(wa.sent.length, 2); assert.equal(st.wa, 2);
  assert.deepEqual(wa.sent[0], { to: '923001234567', lang: 'ur', vars: ['Ali Transport', 'PO-1', 'MSKU1'], tag: 'aaaaaaaaaaaa', kind: 'sea' });
  assert.equal(wa.sent[1].lang, 'en'); assert.equal(wa.sent[1].to, '447700900123'); // unknown language goes out in English
  assert.equal(mails.length, 0); // WhatsApp worked, so no email is needed
  assert.deepEqual(db.T.wa_sent.map(x => [x.shipment_id, x.phone]), [['s1', '923001234567'], ['s2', '447700900123']]);
  assert.ok(db.T.messages.some(m => m.channel === 'whatsapp' && m.kind === 'sent' && /WhatsApp to Ali/.test(m.body)));
  assert.ok(db.T.shipments.every(s => s.last_checkin === new Date(NOW).toISOString()));
});
test('WhatsApp is skipped on Starter, and when the shipment is email-only', async () => {
  const wa = fakeWA(); const w = waWorld('starter');
  await main({ GMAIL_USER: 'gm@gmail.com' }, { db: fakeDb(w), now: NOW, mailer: noMail, wa, log: () => {} });
  assert.equal(wa.sent.length, 0);
  const w2 = waWorld(); w2.shipments.forEach(s => { s.channel = 'email'; });
  await main({ GMAIL_USER: 'gm@gmail.com' }, { db: fakeDb(w2), now: NOW, mailer: noMail, wa, log: () => {} });
  assert.equal(wa.sent.length, 0);
});
test('a language without an approved template falls back to English; a real failure is not counted as sent', async () => {
  const wa = fakeWA(a => a.lang === 'ur' ? '(132001) Template name does not exist in the translation' : (a.to === '447700900123' ? 'blocked' : ''));
  const db = fakeDb(waWorld());
  const st = await main({ GMAIL_USER: 'gm@gmail.com' }, { db, now: NOW, mailer: noMail, wa, log: () => {} });
  assert.deepEqual(wa.sent.map(x => x.lang), ['ur', 'en', 'en']);
  assert.equal(db.T.wa_sent.length, 1); assert.equal(st.errors, 1);
  assert.equal(db.T.shipments.find(s => s.id === 's2').next_checkin, ago(1)); // still due, will be tried again
});
test('a button tap sets the status straight away and warns the owner; a text reply is matched by phone number', async () => {
  const w = waWorld(); w.wa_sent = [{ id: 'x', shipment_id: 's2', phone: '447700900123', created_at: ago(2) }];
  w.wa_inbox = [
    { id: 'i1', wamid: 'w1', phone: '923001234567', kind: 'button', body: 'Delayed', payload: 's:delayed:aaaaaaaaaaaa', media_id: '', created_at: ago(0.1), handled_at: null },
    { id: 'i2', wamid: 'w2', phone: '447700900123', kind: 'text', body: 'Delivered this morning, signed.', payload: '', media_id: '', created_at: ago(0.1), handled_at: null },
    { id: 'i3', wamid: 'w3', phone: '15550000000', kind: 'text', body: 'who is this', payload: '', media_id: '', created_at: ago(0.1), handled_at: null },
  ];
  w.shipments.forEach(s => { s.next_checkin = ago(-50); });
  const db = fakeDb(w), mails = [];
  await main({ GMAIL_USER: 'gm@gmail.com' }, { db, now: NOW, mailer: { send: async m => mails.push(m) }, wa: fakeWA(), log: () => {} });
  assert.equal(db.T.shipments.find(s => s.id === 's1').status, 'delayed');
  assert.equal(db.T.shipments.find(s => s.id === 's2').status, 'delivered');
  assert.ok(db.T.messages.some(m => m.shipment_id === 's1' && m.channel === 'whatsapp' && m.direction === 'in' && m.body === 'Reply: "Delayed"'));
  assert.ok(mails.some(m => /PO-1 is delayed/.test(m.subject)));
  assert.ok(db.T.wa_inbox.every(x => x.handled_at)); // unknown sender is ignored but closed
});
test('a voice note on WhatsApp is downloaded and handed to the AI reader', async () => {
  const w = waWorld(); w.wa_sent = [{ id: 'x', shipment_id: 's1', phone: '923001234567', created_at: ago(2) }];
  w.wa_inbox = [{ id: 'i1', wamid: 'w1', phone: '923001234567', kind: 'audio', body: '', payload: '', media_id: 'm1', mime: 'audio/ogg', created_at: ago(0.1), handled_at: null }];
  w.shipments.forEach(s => { s.next_checkin = ago(-50); });
  const seen = []; const db = fakeDb(w);
  await main({ GMAIL_USER: 'gm@gmail.com' }, { db, now: NOW, mailer: noMail, wa: fakeWA(), aiRead: async a => { seen.push(a); return { status: 'customs_hold', confidence: 0.9, summary: 'At the port', transcript: 'we are at the port' }; }, log: () => {} });
  assert.equal(seen.length, 1); assert.equal(seen[0].files[0].mime, 'audio/ogg');
  assert.equal(db.T.shipments.find(s => s.id === 's1').status, 'customs_hold');
});
test('without the WhatsApp tables the rest of the run is not harmed', async () => {
  const db = fakeDb(world()); const get = db.get;
  db.get = async p => { if (p.startsWith('wa_inbox')) throw new Error('GET wa_inbox failed (404)'); return get(p); };
  const st = await main({ GMAIL_USER: 'gm@gmail.com' }, { db, now: NOW, mailer: noMail, log: () => {} });
  assert.equal(st.errors, 0);
});
test('Meta client: sends the template with button payloads, reads errors, and prepares every language', async () => {
  const calls = [];
  const f = async (u, o) => { calls.push([String(u), o]); return new Response(JSON.stringify(String(u).includes('/messages') && !String(u).includes('message_templates') ? { messages: [{ id: 'wamid.X' }] } : { error: { message: 'bad' } }), { status: String(u).includes('message_templates') ? 400 : 200 }); };
  const wa = makeWA({ token: 'T', phoneId: 'P1', wabaId: 'W1', fetch: f });
  assert.equal(await wa.sendCheckin({ to: '923001234567', lang: 'zh', vars: ['A\nB', 'PO', ''], tag: 'abc123abc123' }), 'wamid.X');
  const [url, o] = calls[0]; const b = JSON.parse(o.body);
  assert.match(url, /\/P1\/messages$/); assert.equal(o.headers.Authorization, 'Bearer T');
  assert.equal(b.template.language.code, 'zh_CN');
  assert.deepEqual(b.template.components[0].parameters.map(x => x.text), ['A B', 'PO', '-']);
  assert.equal(b.template.components[1].parameters[0].payload, 's:moving:abc123abc123'); assert.equal(b.template.components[2].parameters[0].payload, 's:port:abc123abc123');
  assert.equal(b.template.name, 'manifest_checkin_sea'); assert.equal(b.template.components.length, 4); // body + 3 buttons
  const r = await wa.submitTemplates('en'); assert.equal(r.length, 5); assert.equal(r[0].ok, false); assert.match(r[0].msg, /bad/);
  assert.equal(Object.keys(WA_LANG).length, 22);
  for (const c of Object.keys(WA_LANG)) { const t = bodyFor(c); assert.ok(t.includes('{{1}}') && t.includes('{{2}}') && !/^\{\{|\}\}[\s.!?]*$/.test(t), c); }
  assert.equal(normPhone('+92 (300) 123-4567'), '923001234567'); assert.equal(normPhone('123'), ''); assert.equal(normPhone('0092300123456'), '92300123456');
});

test('Meta client: owner alert and customer update templates', async () => {
  const calls = [];
  const wa = makeWA({ token: 't', phoneId: 'P', wabaId: 'W', fetch: async (u, o) => { calls.push({ u, b: JSON.parse(o.body) }); return { ok: true, text: async () => '{"messages":[{"id":"wamid.X"}]}' }; } });
  await wa.sendAlert({ to: '971500', text: 'PO-1\nis delayed' });
  assert.equal(calls[0].b.template.name, 'manifest_alert'); assert.equal(calls[0].b.template.components[0].parameters[0].text, 'PO-1 is delayed');
  await wa.sendCustomer({ to: '971500', ref: 'PO-1', status: 'In transit, ETA 15 Dec', token: 'tok123' });
  const c = calls[1].b.template; assert.equal(c.name, 'manifest_customer_update');
  assert.deepEqual(c.components[0].parameters.map(x => x.text), ['PO-1', 'In transit, ETA 15 Dec']);
  assert.equal(c.components[1].sub_type, 'url'); assert.equal(c.components[1].parameters[0].text, 'tok123');
});
test('needsReview: vague replies are flagged, clear ones are not', async () => {
  const { needsReview } = await import('./lib.mjs');
  assert.equal(needsReview('driver left late, maybe tomorrow morning', null, false), true);
  assert.equal(needsReview('ok', null, false), true);
  assert.equal(needsReview('', { status: 'unclear', confidence: 0.2 }, true), true);
  assert.equal(needsReview('Truck broke down near Multan', null, false), false);
  assert.equal(needsReview('Crossed Hyderabad, on the road', null, false), false);
  assert.equal(needsReview('whatever', { status: 'delayed', confidence: 0.9 }, true), false);
});

test('a vague reply keeps the status, flags it for review and leaves a receipt for clear ones', async () => {
  const mk = (uid, id, text) => ({ uid, messageId: id, seen: false, date: ago(1), from: 'ali@transport.com', to: ['gm+bbbbbbbbbbbb@gmail.com'], cc: [], subject: 'Re: PO-2 [MF-bbbbbbbbbbbb]', text, headers: {}, files: [] });
  const env = { GMAIL_USER: 'gm@gmail.com', ADMIN_EMAIL: 'admin@x.com' };
  const run = async m => { const db = fakeDb(world()); db.T.processed_mail = []; db.flags = []; db.rpc = async (n, a) => { if (n === 'ship_flag') db.flags.push(a); return {}; }; await main(env, { db, now: NOW, inbox: { unread: async () => [m], seen: async () => {} }, mailer: { send: async () => {} } }); return db; };
  let db = await run(mk(1, '<a@x>', 'driver left late, maybe tomorrow morning'));
  assert.ok(db.T.messages.some(m => m.kind === 'warn' && /Needs review/.test(m.body)));
  assert.ok(db.flags.some(f => f.patch.review && f.patch.review.said.includes('maybe tomorrow')));
  db = await run(mk(2, '<b@x>', 'Truck broke down near Multan, a day late.'));
  assert.ok(db.T.messages.some(m => m.kind === 'warn' && /Status changed to Delayed, based on a reply from the transporter \(ali@transport.com\)/.test(m.body) || /Status changed to Delayed, based on a reply from .*ali@transport.com/.test(m.body)));
  assert.ok(db.flags.some(f => f.patch.review === null));
});

test('silence: one polite follow-up, then the carrier is flagged unresponsive', async () => {
  const w = world(false); w.shipments[0].last_checkin = ago(14); // 14h of silence: past the follow-up (12h), before unresponsive (36h)
  const db = fakeDb(w), mails = [], flags = [];
  db.rpc = async (n, a) => { if (n === 'ship_flag') flags.push(a); return {}; };
  await main({ GMAIL_USER: 'gm@gmail.com', ADMIN_EMAIL: 'admin@x.com' }, { db, now: NOW, inbox: null, mailer: { send: async m => mails.push(m) }, log: () => {} });
  assert.ok(mails.some(m => m.to === 'ali@transport.com' && /^(Reminder|Still waiting|Quick check): /.test(m.subject)));
  assert.ok(flags.some(f => f.sid === 's1' && f.patch.followUp));
  assert.ok(!flags.some(f => f.patch.unresponsive && f.patch.unresponsive.since));
  assert.ok(!mails.some(m => m.to === 'owner@shop.com' && /not responding/.test(m.subject)));
  const w2 = world(true), db2 = fakeDb(w2), mails2 = [], flags2 = [];
  db2.rpc = async (n, a) => { if (n === 'ship_flag') flags2.push(a); return {}; };
  await main({ GMAIL_USER: 'gm@gmail.com', ADMIN_EMAIL: 'admin@x.com' }, { db: db2, now: NOW, inbox: null, mailer: { send: async m => mails2.push(m) }, log: () => {} });
  assert.ok(flags2.some(f => f.sid === 's1' && f.patch.unresponsive));
  assert.ok(mails2.some(m => m.to === 'owner@shop.com' && /not responding about PO-1/.test(m.subject)));
});

test('3-button WhatsApp: port tap records the arrival date and free time; delayed and delivered auto-reply', async () => {
  const w = waWorld(); w.wa_sent = [];
  w.profiles = [{ id: 'u1', business_name: 'Rahim Imports', settings: { settings: { tzId: 'Asia/Karachi', alertEmails: [] } } }];
  w.wa_inbox = [
    { id: 'i1', wamid: 'w1', phone: '923001234567', kind: 'button', body: 'At Port / Customs', payload: 's:port:aaaaaaaaaaaa', media_id: '', created_at: ago(0.1), handled_at: null },
    { id: 'i2', wamid: 'w2', phone: '447700900123', kind: 'button', body: 'Delayed', payload: 's:delayed:bbbbbbbbbbbb', media_id: '', created_at: ago(0.1), handled_at: null },
  ];
  w.shipments.forEach(s => { s.next_checkin = ago(-50); });
  const flags = [], wa = fakeWA(), db = fakeDb(w);
  db.rpc = async (n, a) => { if (n === 'ship_flag') flags.push(a); return {}; };
  await main({ GMAIL_USER: 'gm@gmail.com' }, { db, now: NOW, mailer: noMail, wa, log: () => {} });
  assert.equal(db.T.shipments.find(s => s.id === 's1').status, 'customs_hold');
  const f1 = flags.find(f => f.sid === 's1' && f.patch.portArrival); assert.match(f1.patch.portArrival, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(db.T.messages.some(m => /Port arrival recorded/.test(m.body) && /5 days/.test(m.body)));
  assert.equal(db.T.shipments.find(s => s.id === 's2').status, 'delayed');
  assert.ok(wa.texts.some(t => t.to === '447700900123' && /delay reason and new expected arrival/.test(t.body)));
});

test('a delivered tap asks for the POD, and a photo is saved as the verified proof of delivery', async () => {
  const w = waWorld(); w.wa_sent = [{ id: 'x', shipment_id: 's1', phone: '923001234567', created_at: ago(2) }];
  w.wa_inbox = [{ id: 'i1', wamid: 'w1', phone: '923001234567', kind: 'button', body: 'Delivered', payload: 's:delivered:aaaaaaaaaaaa', media_id: '', created_at: ago(0.2), handled_at: null },
    { id: 'i2', wamid: 'w2', phone: '923001234567', kind: 'image', body: '', payload: '', media_id: 'img1', mime: 'image/jpeg', created_at: ago(0.1), handled_at: null }];
  w.shipments.forEach(s => { s.next_checkin = ago(-50); });
  const flags = [], up = [], wa = fakeWA(); wa.media = async () => ({ mime: 'image/jpeg', data: 'QUJD' });
  const db = fakeDb(w); db.rpc = async (n, a) => { if (n === 'ship_flag') flags.push(a); return {}; }; db.upload = async (p, buf, m) => { up.push([p, buf.length, m]); };
  await main({ GMAIL_USER: 'gm@gmail.com' }, { db, now: NOW, mailer: noMail, wa, log: () => {} });
  assert.equal(db.T.shipments.find(s => s.id === 's1').status, 'delivered');
  assert.ok(wa.texts.some(t => /signed Proof of Delivery/.test(t.body)));
  assert.equal(up.length, 1); assert.match(up[0][0], /^u1\/.+\/pod-\d+\.jpg$/);
  const pod = flags.find(f => f.patch.docs); assert.equal(pod.patch.docs['Proof of delivery'].verified, true);
  assert.ok(db.T.messages.some(m => /POD verified/.test(m.body)));
});

test('free time maths, in the workspace timezone', async () => {
  const { demurrage, localParts, zonedStart } = await import('./ops.mjs');
  const now = Date.parse('2026-12-10T08:00:00Z');
  const d = demurrage({ portArrival: '2026-12-10', freeDays: 5 }, now, 'Asia/Karachi');
  assert.equal(d.startDate, '2026-12-15'); assert.equal(d.state, 'ok'); assert.match(d.label, /Demurrage starts Dec 15/);
  assert.equal(zonedStart('2026-12-15', 'Asia/Karachi'), Date.parse('2026-12-14T19:00:00Z'));
  assert.equal(demurrage({ portArrival: '2026-12-10', freeDays: 5 }, Date.parse('2026-12-14T00:00:00Z'), 'Asia/Karachi').state, 'soon');
  assert.equal(demurrage({ portArrival: '2026-12-10' }, Date.parse('2026-12-20T00:00:00Z'), 'UTC').state, 'late');
  assert.equal(demurrage({}, now), null);
  assert.deepEqual(localParts(Date.parse('2026-12-10T03:30:00Z'), 'Asia/Karachi'), { date: '2026-12-10', hour: 8, minute: 30 });
});

test('demurrage alerts go out at 48 hours, 24 hours and when it starts, once each', async () => {
  const run = async hoursBefore => {
    const w = world(); const start = Date.parse('2026-12-15T00:00:00Z');
    const nowX = start - hoursBefore * 3600e3;
    w.shipments[1].data = { mode: 'import', portArrival: '2026-12-10', freeDays: 5, containerId: 'C2' }; w.shipments[1].last_checkin = new Date(nowX - 3600e3).toISOString(); w.shipments[1].last_reply = new Date(nowX - 1800e3).toISOString(); w.shipments[1].next_checkin = new Date(nowX + 99e6).toISOString();
    const db = fakeDb(w), mails = []; db.rpc = async () => ({});
    await main({ GMAIL_USER: 'gm@gmail.com', ADMIN_EMAIL: 'a@x.com' }, { db, now: nowX, mailer: { send: async m => mails.push(m) }, log: () => {} });
    return mails.filter(m => /free time ends|Demurrage has started/.test(m.subject));
  };
  assert.equal((await run(60)).length, 0);
  assert.match((await run(40))[0].subject, /ends in 48 hours/);
  assert.match((await run(10))[0].subject, /ends in 24 hours/);
  assert.match((await run(-2))[0].subject, /Demurrage has started/);
});

test('8 AM briefing: sent once a day at 8 local time, by email and WhatsApp', async () => {
  const w = waWorld(); w.profiles = [{ id: 'u1', business_name: 'Rahim Imports', settings: { settings: { tzId: 'Asia/Karachi', wa: '+92 300 1234567' } } }];
  w.system_status = [];
  const at = Date.parse('2026-12-10T03:10:00Z'); // 08:10 in Karachi
  const db = fakeDb(w), mails = [], wa = fakeWA();
  await main({ GMAIL_USER: 'gm@gmail.com' }, { db, now: at, mailer: { send: async m => mails.push(m) }, wa, log: () => {} });
  assert.ok(mails.some(m => /Manifest briefing/.test(m.subject) && /Active shipments: 2/.test(m.text)));
  assert.equal(wa.briefs.length, 1); assert.equal(wa.briefs[0].to, '923001234567');
  const before = mails.length; await main({ GMAIL_USER: 'gm@gmail.com' }, { db, now: at + 5 * 60e3, mailer: { send: async m => mails.push(m) }, wa, log: () => {} });
  assert.ok(!mails.slice(before).some(m => /Manifest briefing/.test(m.subject)), 'not twice');
  const w2 = waWorld(); w2.profiles = w.profiles; w2.system_status = [];
  const m2 = []; await main({ GMAIL_USER: 'gm@gmail.com' }, { db: fakeDb(w2), now: Date.parse('2026-12-10T10:00:00Z'), mailer: { send: async m => m2.push(m) }, wa: fakeWA(), log: () => {} });
  assert.ok(!m2.some(m => /Manifest briefing/.test(m.subject)), 'only at 8');
});

test('the follow-up reminder is sent once, even when the flag cannot be saved', async () => {
  const w = world(false); w.shipments[0].last_checkin = ago(14);
  const db = fakeDb(w), mails = []; db.rpc = async () => { throw new Error('function not found'); };
  for (let i = 0; i < 3; i++) await main({ GMAIL_USER: 'gm@gmail.com', ADMIN_EMAIL: 'a@x.com' }, { db, now: NOW + i * 300e3, mailer: { send: async m => mails.push(m) }, log: () => {} });
  assert.equal(mails.filter(m => /^(Reminder|Still waiting|Quick check): /.test(m.subject) && m.to === 'ali@transport.com').length, 1);
});

/* ---- send from the customer's own email address ---- */
import { encrypt as sEnc, decrypt as sDec } from './secret.mjs';
import { encrypt as edgeEnc, makeHandler as saveSmtp, planNow as saveSmtpPlan } from '../supabase/functions/save-smtp/index.ts';
const KEY = 'a-long-random-phrase-for-tests-1234';
function ownWorld(creds = {}, sender = 'domain') {
  const w = world(); w.profiles[0].settings.settings.sender = sender;
  w.billing = [{ owner: 'u1', plan: 'growth', trial_ends: null, paid: true }];
  w.smtp_creds = [{ owner: 'u1', host: 'mail.rahim.com', port: 465, username: 'orders@rahim.com', from_email: 'orders@rahim.com', from_name: 'Rahim Orders', pass_enc: sEnc('s3cret!', KEY), verified: true, verify_msg: null, verify_req: null, ...creds }];
  return w;
}
const ENVO = { GMAIL_USER: 'gm@gmail.com', ADMIN_EMAIL: 'admin@x.com', SMTP_ENC_KEY: KEY };
const noInbox = { unread: async () => [], seen: async () => {} };

test('email password encryption round-trips, is not plain text, rejects tampering, and the edge function writes the same format', async () => {
  const b = sEnc('p@ss word', KEY);
  assert.match(b, /^v1\./); assert.ok(!b.includes('p@ss')); assert.equal(sDec(b, KEY), 'p@ss word');
  assert.notEqual(sEnc('x', KEY), sEnc('x', KEY)); // new random iv each time
  assert.throws(() => sDec(b, KEY + 'x')); assert.throws(() => sDec(b.slice(0, -4) + 'AAAA', KEY));
  assert.throws(() => sEnc('x', 'short'));
  assert.equal(sDec(await edgeEnc('from the edge ✓', KEY), KEY), 'from the edge ✓');
});

test('a saved email connection is checked, a test mail is sent, and a bad login says why', async () => {
  const sent = [];
  const mk = (fail) => ({ make: async cfg => { assert.equal(cfg.pass, 's3cret!'); return { verify: async () => { if (fail) { const e = new Error('Invalid login: 535'); e.code = 'EAUTH'; throw e; } }, send: async m => sent.push(m), close() {} }; } });
  let db = fakeDb(ownWorld({ verified: false, verify_req: ago(1) }));
  await main(ENVO, { db, now: NOW, inbox: noInbox, mailer: { send: async () => {} }, aiRead: null, smtp: mk(false), log: () => {} });
  let c = db.T.smtp_creds[0];
  assert.deepEqual([c.verified, c.verify_req, c.verify_msg], [true, null, null]);
  assert.ok(sent.some(m => m.to === 'owner@shop.com' && m.from.address === 'orders@rahim.com' && /connected/.test(m.subject)));
  db = fakeDb(ownWorld({ verified: false, verify_req: ago(1) }));
  await main(ENVO, { db, now: NOW, inbox: noInbox, mailer: { send: async () => {} }, aiRead: null, smtp: mk(true), log: () => {} });
  c = db.T.smtp_creds[0];
  assert.equal(c.verified, false); assert.equal(c.verify_req, null); assert.match(c.verify_msg, /refused the login/);
});

test('check-ins go from the customer\'s own address, replies still come to Manifest, and a failure falls back safely', async () => {
  const own = [], main_ = [];
  const smtp = { make: async () => ({ send: async m => own.push(m), close() {} }) };
  let db = fakeDb(ownWorld());
  await main(ENVO, { db, now: NOW, inbox: noInbox, mailer: { send: async m => main_.push(m) }, aiRead: null, smtp, log: () => {} });
  const o = own.find(m => m.to === 'ali@transport.com');
  assert.ok(o, 'sent through the own mail server'); assert.equal(o.from.address, 'orders@rahim.com'); assert.equal(o.from.name, 'Rahim Orders');
  assert.match(o.replyTo, /^gm\+bbbbbbbbbbbb@gmail\.com$/); assert.match(o.subject, /\[MF-bbbbbbbbbbbb\]/);
  assert.ok(!main_.some(m => m.to === 'ali@transport.com'), 'not also sent from Manifest');
  assert.ok(main_.some(m => m.to === 'owner@shop.com'), 'alerts to the owner still come from Manifest');
  // the own server breaks: Manifest's email carries it, and the owner is told
  const own2 = [], main2 = [];
  db = fakeDb(ownWorld());
  await main(ENVO, { db, now: NOW, inbox: noInbox, mailer: { send: async m => main2.push(m) }, aiRead: null, smtp: { make: async () => ({ send: async () => { throw new Error('connect ETIMEDOUT'); }, close() {} }) }, log: () => {} });
  assert.ok(main2.some(m => m.to === 'ali@transport.com'), 'fell back');
  assert.match(db.T.smtp_creds[0].verify_msg, /Manifest's email was used/);
  // not used when: setting is Manifest's email, not verified, or plan is Starter
  for (const w of [ownWorld({}, 'shared'), ownWorld({ verified: false }), Object.assign(ownWorld(), { billing: [{ owner: 'u1', plan: 'starter', trial_ends: null, paid: true }] })]) {
    const a = [], b = [];
    await main(ENVO, { db: fakeDb(w), now: NOW, inbox: noInbox, mailer: { send: async m => b.push(m) }, aiRead: null, smtp: { make: async () => ({ send: async m => a.push(m), close() {} }) }, log: () => {} });
    assert.equal(a.filter(m => m.to === 'ali@transport.com').length, 0); assert.ok(b.some(m => m.to === 'ali@transport.com'));
  }
});

test('save-smtp: needs sign-in and a paid plan, validates, stores only the encrypted password, and can remove', async () => {
  const store = {}; const calls = [];
  const world2 = ({ uid = 'u1', plan = 'growth' } = {}) => async (url, o = {}) => {
    url = String(url); calls.push([url, o]); const R = (b, s = 200) => new Response(JSON.stringify(b), { status: s });
    if (url.includes('/auth/v1/user')) return uid ? R({ id: uid }) : R({}, 401);
    if (url.includes('/rest/v1/billing')) return R([{ plan, paid: true, trial_ends: null }]);
    if (url.includes('/rest/v1/smtp_creds')) {
      if (o.method === 'POST') { Object.assign(store, JSON.parse(o.body)); return new Response('', { status: 201 }); }
      if (o.method === 'DELETE') { for (const k of Object.keys(store)) delete store[k]; return new Response(null, { status: 204 }); }
      return R(store.owner ? [store] : []);
    }
    return R({}, 404);
  };
  const env = { SUPABASE_URL: 'https://x.supabase.co', SB_SECRET_KEY: 'sb_secret_x', SMTP_ENC_KEY: KEY, SITE_URL: 'https://s.app' };
  const call = (f, body, hdr = { authorization: 'Bearer t' }) => saveSmtp(env, f, () => NOW)(new Request('https://x/f', { method: 'POST', headers: { 'content-type': 'application/json', ...hdr }, body: JSON.stringify(body) }));
  const good = { action: 'save', host: 'mail.rahim.com', port: 587, username: 'orders@rahim.com', password: 'p4ss', from_email: 'orders@rahim.com', from_name: 'Rahim' };
  assert.equal((await call(world2({ uid: null }), good)).status, 401);
  assert.equal((await call(world2(), good, {})).status, 401);
  assert.equal((await call(world2({ plan: 'starter' }), good)).status, 403);
  for (const bad of [{ host: 'localhost' }, { host: '10.0.0.1' }, { host: 'a b.com' }, { port: 25 }, { from_email: 'nope' }, { username: '' }, { password: '' }])
    assert.equal((await call(world2(), { ...good, ...bad })).status, 400, JSON.stringify(bad));
  const r = await call(world2(), good); assert.equal(r.status, 200);
  assert.equal(store.owner, 'u1'); assert.equal(store.verified, false); assert.ok(store.verify_req);
  assert.ok(!JSON.stringify(store).includes('p4ss')); assert.equal(sDec(store.pass_enc, KEY), 'p4ss');
  // changing other fields without retyping the password keeps the saved one
  const keep = store.pass_enc;
  assert.equal((await call(world2(), { ...good, password: '', from_name: 'New name' })).status, 200);
  assert.equal(store.pass_enc, keep); assert.equal(store.from_name, 'New name');
  assert.equal((await call(world2(), { action: 'remove' })).status, 200); assert.equal(store.owner, undefined);
  assert.equal(saveSmtpPlan({ plan: 'growth', paid: false, trial_ends: '2020-01-01' }, NOW), 'starter');
});

/* ---- automatic mail server ---- */
import { candidates as smtpCands, guessHost as smtpGuess, isLoginError } from './smtpauto.mjs';
test('the mail server is worked out from the email address', async () => {
  assert.deepEqual(smtpGuess('a@gmail.com'), { host: 'smtp.gmail.com', port: 465 });
  assert.deepEqual(smtpGuess('a@hotmail.co.uk'), { host: 'smtp-mail.outlook.com', port: 587 });
  assert.deepEqual(smtpGuess('a@rahim.com'), { host: 'mail.rahim.com', port: 465 });
  assert.equal(smtpGuess('nope'), null);
  // a business domain hosted on Google Workspace / Microsoft 365 / Namecheap is found through its MX record
  let c = await smtpCands({ email: 'a@rahim.com', host: 'mail.rahim.com', port: 465, mx: async () => ['aspmx.l.google.com'] });
  assert.deepEqual(c.slice(0, 2), [{ host: 'mail.rahim.com', port: 465 }, { host: 'smtp.gmail.com', port: 465 }]);
  c = await smtpCands({ email: 'a@rahim.com', mx: async () => ['rahim-com.mail.protection.outlook.com'] });
  assert.deepEqual(c[0], { host: 'smtp.office365.com', port: 587 });
  c = await smtpCands({ email: 'a@rahim.com', mx: async () => ['mx1.privateemail.com'] });
  assert.deepEqual(c[0], { host: 'mail.privateemail.com', port: 465 });
  // no MX answer: common guesses, no duplicates, never too many
  c = await smtpCands({ email: 'a@rahim.com', host: 'mail.rahim.com', port: 465, mx: async () => { throw new Error('ENOTFOUND'); } });
  assert.deepEqual(c.map(x => x.host + ':' + x.port), ['mail.rahim.com:465', 'mail.rahim.com:587', 'smtp.rahim.com:465', 'smtp.rahim.com:587']);
  assert.ok(isLoginError({ code: 'EAUTH', message: 'x' })); assert.ok(!isLoginError({ code: 'ETIMEDOUT', message: 'x' }));
});

test('a wrong server is skipped, the right one is remembered, and a refused login stops the search', async () => {
  const tried = [];
  const smtp = { make: async cfg => ({ verify: async () => { tried.push(cfg.host + ':' + cfg.port); if (cfg.host !== 'smtp.gmail.com') { const e = new Error('connect ETIMEDOUT'); e.code = 'ETIMEDOUT'; throw e; } }, send: async () => {}, close() {} }) };
  let db = fakeDb(ownWorld({ verified: false, verify_req: ago(1), host: 'mail.rahim.com', port: 465, from_email: 'orders@rahim.com' }));
  await main(ENVO, { db, now: NOW, inbox: noInbox, mailer: { send: async () => {} }, aiRead: null, smtp, mx: async () => ['aspmx.l.google.com'], log: () => {} });
  assert.deepEqual(tried, ['mail.rahim.com:465', 'smtp.gmail.com:465']);
  const c = db.T.smtp_creds[0]; assert.deepEqual([c.verified, c.host, c.port], [true, 'smtp.gmail.com', 465]);
  // a refused login is a password problem, so no other servers are tried
  const t2 = [];
  const bad = { make: async cfg => ({ verify: async () => { t2.push(cfg.host); const e = new Error('Invalid login'); e.code = 'EAUTH'; throw e; }, send: async () => {}, close() {} }) };
  db = fakeDb(ownWorld({ verified: false, verify_req: ago(1) }));
  await main(ENVO, { db, now: NOW, inbox: noInbox, mailer: { send: async () => {} }, aiRead: null, smtp: bad, mx: async () => [], log: () => {} });
  assert.equal(t2.length, 1); assert.match(db.T.smtp_creds[0].verify_msg, /refused the login/);
});

test('founder invitations wait, send once each, reply to Hiba, and keep going after a failure', async () => {
  const T = Date.parse('2026-12-18T00:00:00Z'), patched = [], sent = [];
  const rows = [{ id: 1, email: 'a@x.com', name: null }, { id: 2, email: 'bad@x.com', name: 'Bad' }, { id: 3, email: 'c@x.com', name: 'Cee' }];
  const db = { get: async () => rows, patch: async (p) => { patched.push(p); } };
  const sendMail = async m => { if (m.to === 'bad@x.com') throw new Error('smtp'); sent.push(m); };
  let r = await processFounders({ db, sendMail, gmail: 'g@x.com', site: 'https://s.app', now: T - 1, sendAt: T, log: () => {} });
  assert.deepEqual([r.sent, r.waiting, sent.length], [0, true, 0]);
  r = await processFounders({ db, sendMail, gmail: 'g@x.com', site: 'https://s.app', now: T, sendAt: T, log: () => {} });
  assert.deepEqual([r.sent, r.errors], [2, 1]);
  assert.deepEqual(patched, ['founder_invites?id=eq.1', 'founder_invites?id=eq.3']);
  assert.equal(sent[0].replyTo, 'hiba@manifestlogistics.app');
  assert.match(sent[1].text, /^Hi Cee,/); assert.match(sent[0].text, /^Hi,/);
  assert.match(founderEmail({ site: 's', name: '' }).html, /Create your account/);
});

import { inSendWindow } from './ops.mjs';
test('sending hours: inside, outside, wrapping past midnight, and local time zones', () => {
  const t = h => Date.parse(`2026-11-12T${String(h).padStart(2, '0')}:30:00Z`);
  assert.equal(inSendWindow(t(12), 'UTC'), true);
  assert.equal(inSendWindow(t(5), 'UTC'), false);
  assert.equal(inSendWindow(t(20), 'UTC'), false); // 20:00 is the end
  assert.equal(inSendWindow(t(7), 'UTC', 8, 20), false);
  assert.equal(inSendWindow(t(23), 'UTC', 22, 6), true); // wraps past midnight
  assert.equal(inSendWindow(t(3), 'UTC', 8, 8), true); // same hour both ends means no limit
  assert.equal(inSendWindow(t(0), 'Asia/Karachi'), false); // 00:30Z is 05:30 in Pakistan
});
test('a check-in that is due at night waits for the sending window instead of going out', async () => {
  const night = Date.parse('2026-11-12T00:30:00Z'); // 05:30 in Pakistan
  const w = world(); w.profiles[0].settings.settings.tzId = 'Asia/Karachi'; w.shipments.forEach(x => { x.next_checkin = new Date(night - 3600e3).toISOString(); x.last_checkin = new Date(night - 40 * 3600e3).toISOString(); });
  const db = fakeDb(w), mails = [];
  await main({ GMAIL_USER: 'gm@gmail.com', ADMIN_EMAIL: 'admin@x.com' }, { db, now: night, inbox: null, mailer: { send: async m => mails.push(m) }, log: () => {} });
  assert.deepEqual(mails.filter(m => /ali@transport/.test(m.to || '')).map(m => m.subject), [], 'nothing goes to transporters at 5:30 am');
  const day = NOW; // 17:00 in Pakistan; the shipments are due relative to NOW
  const w2 = world(); w2.profiles[0].settings.settings.tzId = 'Asia/Karachi';
  const mails2 = []; await main({ GMAIL_USER: 'gm@gmail.com', ADMIN_EMAIL: 'admin@x.com' }, { db: fakeDb(w2), now: day, inbox: null, mailer: { send: async m => mails2.push(m) }, log: () => {} });
  assert.ok(mails2.some(m => /ali@transport/.test(m.to || '')), 'they go out inside the window');
});

test('a time chosen on the shipment: it goes out in that hour only, whatever the general hours are', async () => {
  const mk = () => { const w = world(); w.profiles[0].settings.settings.tzId = 'Asia/Karachi'; w.shipments.forEach(x => { x.data = { ...(x.data || {}), sendAt: 10 }; }); return w; };
  const at = h => Date.parse(`2026-11-12T${String(h).padStart(2, '0')}:10:00Z`); // Karachi is UTC+5
  const run = async now => { const w = mk(); w.shipments.forEach(x => { x.next_checkin = new Date(now - 3600e3).toISOString(); x.last_checkin = new Date(now - 40 * 3600e3).toISOString(); }); const mails = []; await main({ GMAIL_USER: 'gm@gmail.com', ADMIN_EMAIL: 'admin@x.com' }, { db: fakeDb(w), now, inbox: null, mailer: { send: async m => mails.push(m) }, log: () => {} }); return mails.filter(m => /ali@transport/.test(m.to || '') && !/^(Reminder|Still waiting|Quick check): /.test(m.subject || '')).length; };
  assert.ok(await run(at(5)) > 0, '10:10 in Pakistan: it goes');
  assert.equal(await run(at(8)), 0, '13:10 in Pakistan: it waits for tomorrow');
  assert.equal(await run(at(0)), 0, '05:10 in Pakistan: it waits');
});
test('a reply that contradicts the current status goes to review instead of changing it', async () => {
  const w = world(); const s = w.shipments[1]; s.status = 'customs_hold';
  const db = fakeDb(w);
  const inbox = { unread: async () => [{ uid: 1, from: 'ali@transport.com', to: ['gm+bbbbbbbbbbbb@gmail.com'], cc: [], subject: 'Re: Update request: PO-2 [MF-bbbbbbbbbbbb]', text: 'Container delivered to the warehouse today.', headers: {} }], seen: async () => {} };
  await main({ GMAIL_USER: 'gm@gmail.com', ADMIN_EMAIL: 'admin@x.com' }, { db, now: NOW, inbox, mailer: { send: async () => {} }, log: () => {} });
  const T = db.T.shipments.find(x => x.id === 's2');
  assert.equal(T.status, 'customs_hold', 'the status is not overwritten');
  const flags = db.flags || [];
  assert.ok(db.T.messages.some(m => m.shipment_id === 's2' && /contradicts the current status/.test(m.body)));
});

import { demurrage as dem2 } from './ops.mjs';
test('demurrage shows its working: estimated vs confirmed, and the workspace default free days', () => {
  const now = Date.parse('2026-11-12T12:00:00Z');
  const a = dem2({ portArrival: '2026-11-10' }, now, 'UTC'); // default 5
  assert.equal(a.free, 5); assert.equal(a.confirmed, false); assert.match(a.math, /5 free days \(your default\)/); assert.match(a.math, /Estimate/);
  const b = dem2({ portArrival: '2026-11-10' }, now, 'UTC', 3);
  assert.equal(b.free, 3); assert.equal(b.startDate, '2026-11-13');
  const c = dem2({ portArrival: '2026-11-10', freeDays: 7 }, now, 'UTC', 3);
  assert.equal(c.free, 7); assert.match(c.math, /set on this shipment/);
  const d = dem2({ portArrival: '2026-11-10', lastFreeDay: '2026-11-15' }, now, 'UTC', 3);
  assert.equal(d.confirmed, true); assert.match(d.math, /confirmed/);
});

test('sea check-in: after a port tap the transporter is offered a Report a delay button; that tap marks it delayed', async () => {
  const w = waWorld(); w.wa_sent = [{ id: 'x', shipment_id: 's1', phone: '923001234567', created_at: ago(2) }];
  w.wa_inbox = [{ id: 'i1', wamid: 'w1', phone: '923001234567', kind: 'button', body: 'At Port / Customs', payload: 's:port:aaaaaaaaaaaa', media_id: '', created_at: ago(0.2), handled_at: null }];
  w.shipments.forEach(s => { s.next_checkin = ago(-50); });
  const wa = fakeWA(), btns = []; wa.sendButtons = async a => { btns.push(a); return 'wamid.btn'; };
  await main({ GMAIL_USER: 'gm@gmail.com' }, { db: fakeDb(w), now: NOW, mailer: noMail, wa, log: () => {} });
  assert.equal(btns.length, 1); assert.equal(btns[0].buttons[0][0], 's:delayed:aaaaaaaaaaaa'); assert.match(btns[0].body, /photo/);
  const w2 = waWorld(); w2.wa_sent = [{ id: 'x', shipment_id: 's1', phone: '923001234567', created_at: ago(2) }];
  w2.wa_inbox = [{ id: 'i2', wamid: 'w2', phone: '923001234567', kind: 'interactive', body: 'Report a delay', payload: 's:delayed:aaaaaaaaaaaa', media_id: '', created_at: ago(0.1), handled_at: null }];
  w2.shipments.forEach(s => { s.next_checkin = ago(-50); });
  const wa2 = fakeWA(); const db2 = fakeDb(w2);
  await main({ GMAIL_USER: 'gm@gmail.com' }, { db: db2, now: NOW, mailer: noMail, wa: wa2, log: () => {} });
  assert.equal(db2.T.shipments.find(s => s.id === 's1').status, 'delayed');
  assert.ok(wa2.texts.some(t => /delay reason/.test(t.body)));
});
test('a photo that was not asked for is kept as a photo, not as a verified POD', async () => {
  const w = waWorld(); w.wa_sent = [{ id: 'x', shipment_id: 's1', phone: '923001234567', created_at: ago(2) }];
  w.wa_inbox = [{ id: 'i2', wamid: 'w2', phone: '923001234567', kind: 'image', body: '', payload: '', media_id: 'img1', mime: 'image/jpeg', created_at: ago(0.1), handled_at: null }];
  w.shipments.forEach(s => { s.next_checkin = ago(-50); });
  const flags = [], wa = fakeWA(); wa.media = async () => ({ mime: 'image/jpeg', data: 'QUJD' });
  const db = fakeDb(w); db.rpc = async (n, a) => { if (n === 'ship_flag') flags.push(a); return {}; }; db.upload = async () => {};
  await main({ GMAIL_USER: 'gm@gmail.com' }, { db, now: NOW, mailer: noMail, wa, log: () => {} });
  const f = flags.find(x => x.patch.docs); const keys = Object.keys(f.patch.docs);
  assert.ok(keys.length === 1 && /^Photo from transporter/.test(keys[0]) && f.patch.docs[keys[0]].verified === false);
  assert.ok(db.T.messages.some(m => /Not verified as a POD/.test(m.body)));
});
test('a shipment flagged Unconfirmed is not asked the same thing again; reminders are worded differently', async () => {
  const w = world(); w.shipments[1].data = { ...w.shipments[1].data, unresponsive: { since: ago(40) } }; w.shipments[1].next_checkin = ago(1); w.shipments[1].last_reply = ago(4); w.shipments[1].last_checkin = ago(6);
  const db = fakeDb(w), mails = [];
  await main({ GMAIL_USER: 'gm@gmail.com', ADMIN_EMAIL: 'admin@x.com' }, { db, now: NOW, inbox: null, mailer: { send: async m => mails.push(m) }, log: () => {} });
  assert.ok(!mails.some(m => /PO-2/.test(m.subject || '') && /ali@transport/.test(m.to || '')), 'no repeat ask for PO-2');
  assert.ok(Date.parse(db.T.shipments.find(s => s.id === 's2').next_checkin) > NOW, 'pushed to the next slot');
});
