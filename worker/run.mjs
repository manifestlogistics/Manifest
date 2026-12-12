// Manifest worker. Runs every few minutes on GitHub Actions.
// 1) read replies  2) flag silence  3) send due check-ins  4) forward support messages
import { makeAI, pickStatus } from './ai.mjs';
import { WA_BUTTONS, normPhone } from './wa.mjs';
import { LCODE } from './i18n.mjs';
import { LIMITS, capOf, identOf, replyTag, effPlan, HR, LABELS, buildCheckin, tagFrom, cleanReply, classify, isAuto, isBounce, isSilent, needsReview, nextCheckin, agoText, validEmail, clean } from './lib.mjs';

export function makeDb(url, key, f = globalThis.fetch) {
  const legacy = String(key).startsWith('eyJ');
  const hdr = extra => ({ apikey: key, ...(legacy ? { Authorization: 'Bearer ' + key } : {}), 'Content-Type': 'application/json', ...extra });
  async function call(path, { method = 'GET', body, prefer } = {}, base = '/rest/v1/') {
    const r = await f(url + base + path, { method, headers: hdr(prefer ? { Prefer: prefer } : {}), body: body === undefined ? undefined : JSON.stringify(body) });
    const t = await r.text();
    if (!r.ok) throw new Error(`${method} ${path.split('?')[0]} failed (${r.status}): ${t.slice(0, 200)}`);
    return t ? JSON.parse(t) : null;
  }
  return {
    get: p => call(p),
    post: (p, b, prefer = 'return=minimal') => call(p, { method: 'POST', body: b, prefer }),
    patch: (p, b) => call(p, { method: 'PATCH', body: b, prefer: 'return=minimal' }),
    user: id => call('users/' + id, {}, '/auth/v1/admin/'),
    delUser: id => call('users/' + id, { method: 'DELETE' }, '/auth/v1/admin/'),
    rpc: (name, args) => call('rpc/' + name, { method: 'POST', body: args }),
  };
}

const iso = ms => new Date(ms).toISOString();

const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];
export function deletionEmail({ name, reason, deleteAt, site }) {
  const d = new Date(deleteAt);
  const date = `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
  const time = `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} UTC`;
  const why = reason ? `\n\nWhy this is happening: You requested this deletion because ${String(reason).replace(/[.\s]+$/, '')}.` : '';
  const text = `Hi ${name || 'there'},\n\nWe're writing to let you know that your Manifest account is scheduled for permanent deletion on ${date} at ${time}.${why}\n\nWhat you need to know: Once deleted, your profile, settings, and data cannot be recovered.\n\nWant to keep your account? Simply log in to your account here: ${site}/app/?mode=signin before ${date} to cancel deletion.\n\nIf you did not request this deletion, please secure your account immediately by changing your password.\n\nBest regards,\nThe Manifest team`;
  return { subject: `Account scheduled for deletion on ${date}`, text };
}

/** Emails people who asked to delete their account, and removes accounts whose 30 days are up. */
export async function processDeletions({ db, sendMail, gmail, site, now, log = console.log }) {
  const out = { emailed: 0, deleted: 0, errors: 0 };
  let rows = [];
  try { rows = await db.get('account_deletions?select=*'); } catch (e) { return out; }
  if (!Array.isArray(rows)) return out;
  for (const r of rows) {
    try {
      if (Date.parse(r.delete_at) <= now) { await db.delUser(r.user_id); out.deleted++; log('deleted account', r.user_id); continue; }
      if (!r.email_sent && r.email) {
        const m = deletionEmail({ name: r.name, reason: r.reason, deleteAt: r.delete_at, site });
        await sendMail({ from: { name: 'Manifest', address: gmail }, to: r.email, subject: m.subject, text: m.text });
        await db.patch(`account_deletions?user_id=eq.${r.user_id}`, { email_sent: true });
        out.emailed++;
      }
    } catch (e) { out.errors++; log('deletion step failed:', e.message); }
  }
  return out;
}

export function inviteEmail({ inviter, biz, role, to, site }) {
  const r = role === 'viewer' ? 'view only' : role === 'admin' ? 'an admin' : 'a team member who can add and edit';
  const text = `Hi,\n\n${inviter || 'Your colleague'} invited you to join ${biz || 'their team'} on Manifest as ${r}.\n\nTo join: open ${site}/app/?invite=${encodeURIComponent(to)} and sign up or log in with this email address (${to}). Then tap "Join team".\n\nManifest tracks shipments by asking transporters for updates and flagging delays. If you were not expecting this, you can ignore this email.`;
  return { subject: `${inviter || 'Someone'} invited you to join ${biz || 'a team'} on Manifest`, text };
}

/** Emails people who were invited to a team and have not been emailed yet. */
export async function processInvites({ db, sendMail, gmail, site, log = console.log }) {
  const out = { sent: 0, errors: 0 };
  let rows = [];
  try { rows = await db.get('team_members?emailed=eq.false&status=eq.invited&select=*&limit=50'); } catch (e) { return out; }
  if (!Array.isArray(rows)) return out;
  for (const r of rows) {
    try {
      let biz = '', inviter = '';
      try { const p = await db.get(`profiles?id=eq.${r.owner}&select=business_name,settings`); biz = (p && p[0] && p[0].business_name) || ''; inviter = (p && p[0] && p[0].settings && p[0].settings.user && p[0].settings.user.name) || ''; } catch (e) { /* use defaults */ }
      const m = inviteEmail({ inviter, biz, role: r.role, to: r.email, site });
      await sendMail({ from: { name: 'Manifest', address: gmail }, to: r.email, subject: m.subject, text: m.text });
      await db.patch(`team_members?owner=eq.${r.owner}&email=eq.${encodeURIComponent(r.email)}`, { emailed: true });
      out.sent++;
    } catch (e) { out.errors++; log('invite email failed:', e.message); }
  }
  return out;
}
/** The launch email. Sends nothing before the launch time. Each subscriber gets it once; unsubscribed people never do. */
export function launchEmail({ site, token }) {
  const url = `${site}/app/?src=launch`, un = `${site}/unsubscribe/?t=${token}`;
  const text = `Hi,\n\nManifest is open today.\n\nManifest emails your transporters for updates on your shipments, reads their replies, and alerts you the moment something is late. You can start free, with no card needed.\n\nStart here: ${url}\n\nIf you have a question, just reply to this email.\n\nThe Manifest team\n\nYou are getting this because you asked to be told when we launch. Unsubscribe: ${un}`;
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.55;color:#0F172A;max-width:520px"><p>Hi,</p><p><b>Manifest is open today.</b></p><p>Manifest emails your transporters for updates on your shipments, reads their replies, and alerts you the moment something is late. You can start free, with no card needed.</p><p><a href="${url}" style="display:inline-block;background:#000;color:#fff;text-decoration:none;padding:12px 24px;border-radius:999px;font-weight:600">Open Manifest</a></p><p>If you have a question, just reply to this email.</p><p>The Manifest team</p><p style="font-size:12px;color:#64748B">You are getting this because you asked to be told when we launch. <a href="${un}" style="color:#64748B">Unsubscribe</a></p></div>`;
  return { subject: 'Manifest is open', text, html, un };
}

export async function processLaunch({ db, sendMail, gmail, site, now, launchAt, batch = 30, log = console.log }) {
  const out = { sent: 0, errors: 0, waiting: false };
  if (!(now >= launchAt)) { out.waiting = true; return out; }
  let rows = [];
  try { rows = await db.get(`subscribers?select=id,email,unsub_token&launch_sent_at=is.null&unsubscribed_at=is.null&order=id.asc&limit=${batch}`); } catch (e) { return out; }
  if (!Array.isArray(rows)) return out;
  for (const r of rows) {
    try {
      const m = launchEmail({ site, token: r.unsub_token });
      await sendMail({ from: { name: 'Manifest', address: gmail }, to: r.email, subject: m.subject, text: m.text, html: m.html, headers: { 'List-Unsubscribe': `<${m.un}>` } });
      await db.patch(`subscribers?id=eq.${r.id}`, { launch_sent_at: new Date(now).toISOString() });
      out.sent++;
    } catch (e) { out.errors++; log('launch email failed:', e.message); }
  }
  return out;
}
const inList = ids => '(' + ids.join(',') + ')';

export async function main(env, deps) {
  const now = (deps && deps.now) || Date.now();
  const db = deps.db, mailer = deps.mailer;
  const site = (env.SITE_URL || 'https://manifestlogistics.app').replace(/\/$/, '');
  const gmail = env.GMAIL_USER, admin = env.ADMIN_EMAIL || gmail;
  const log = deps.log || console.log;
  const aiRead = deps.aiRead !== undefined ? deps.aiRead : makeAI(env); // null when no AI key is set
  const stat = { replies: 0, bounces: 0, silent: 0, sent: 0, wa: 0, tickets: 0, errors: 0 };
  const emails = {};
  const ownerEmail = async id => { if (!(id in emails)) { try { emails[id] = ((await db.user(id)) || {}).email || ''; } catch (e) { emails[id] = ''; } } return emails[id]; };
  const extra = {};
  const alertTo = async id => {
    const list = [await ownerEmail(id)];
    try { if (!(id in extra)) { const p = (await db.get(`profiles?select=settings&id=eq.${id}`)) || []; const st = p[0] && p[0].settings && p[0].settings.settings; extra[id] = Array.isArray(st && st.alertEmails) ? st.alertEmails : []; } list.push(...extra[id]); } catch (e) { /* the account email still gets it */ }
    return [...new Set(list.map(x => String(x || '').trim()).filter(x => /^[^@\s,;]+@[^@\s,;]+\.[^@\s,;]+$/.test(x)))].slice(0, 6);
  };
  const sendMail = async m => { if (env.DRY_RUN) { log('[dry run] would email', m.to, '|', m.subject); return; } await mailer.send(m); };
  const alertOwner = async (ship, kind, key, subject, text) => {
    // Each alert is only ever sent once, because the database refuses a duplicate.
    const made = await db.post('alerts?on_conflict=shipment_id,kind,text', { owner: ship.owner, shipment_id: ship.id, kind, text: key }, 'resolution=ignore-duplicates,return=representation');
    if (!made || !made.length) return false;
    const to = (await alertTo(ship.owner)).join(', ');
    if (to) await sendMail({ from: { name: 'Manifest alerts', address: gmail }, to, subject, text: text + `\n\nOpen Manifest: ${site}/app/\n\nYou are getting this because you track shipments with Manifest.` });
    return true;
  };
  const addMsg = (ship, kind, body, direction = 'out', channel = 'email') => db.post('messages', { owner: ship.owner, shipment_id: ship.id, direction, channel, kind, body });
  const dir = async ship => (await db.get(`transporters?select=*&id=eq.${ship.transporter_id}`))[0] || null;


  /* usage limits: every send is counted against the plan, then against bought packs */
  const month = iso(now).slice(0, 7), plans = {}, stopped = new Set();
  let limitsOff = false;
  const planOf = async id => {
    if (!(id in plans)) { try { const r = await db.get(`billing?select=plan,trial_ends,paid&owner=eq.${id}`); plans[id] = effPlan(r && r[0], now); } catch (e) { plans[id] = null; } }
    return plans[id];
  };
  const NAMES = { email: 'emails', wa: 'WhatsApp messages', ai: 'AI reads' };
  const limitNotice = async (owner, kind, r, plan) => {
    const to = (await alertTo(owner)).join(', '); if (!to) return;
    const what = NAMES[kind], hit = r.warn === '100';
    const text = hit
      ? `You have used all ${r.cap} ${what} in your ${plan} plan this month, so we have paused sending ${what}.\n\nIt starts again on the 1st of next month. If you need more now, open Manifest > Settings > Plan and Billing and request a pack. Packs never expire.`
      : `You have used ${r.used} of the ${r.cap} ${what} in your ${plan} plan this month.\n\nIf you may run out, open Manifest > Settings > Plan and Billing and request a pack. Packs never expire.`;
    await sendMail({ from: { name: 'Manifest', address: gmail }, to, subject: hit ? `Manifest: you have used all your ${what} this month` : `Manifest: 80% of your ${what} used this month`, text: text + `\n\n${site}/app/` });
  };
  /** returns {ok, src}. If the limits tables are not set up yet it lets the send through, so nothing breaks. */
  const spend = async (owner, kind) => {
    if (limitsOff || !db.rpc) return { ok: true, src: 'off' };
    const plan = await planOf(owner); if (!plan) { limitsOff = true; log('limits not set up yet (run schema7.sql), sending without limits'); return { ok: true, src: 'off' }; }
    if (stopped.has(owner + kind)) return { ok: false };
    const cap = capOf(plan, kind, (deps && deps.limits) || LIMITS); if (cap >= 100000000) return { ok: true, src: 'off' }; // unlimited
    let r; try { r = await db.rpc('spend', { o: owner, k: kind, cap, m: month, n: 1 }); } catch (e) { limitsOff = true; log('limits not set up yet (run schema7.sql), sending without limits'); return { ok: true, src: 'off' }; }
    if (r.warn) { try { await limitNotice(owner, kind, r, plan); } catch (e) { log('limit notice failed:', e.message); } }
    if (r.src === 'none') { stopped.add(owner + kind); stat.limited = (stat.limited || 0) + 1; return { ok: false }; }
    return { ok: true, src: r.src };
  };
  const unspend = async (owner, kind, src) => { if (src === 'plan' || src === 'pack') { try { await db.rpc('unspend', { o: owner, k: kind, m: month, src, n: 1 }); } catch (e) { /* ignore */ } } };

  /* one reply, from any channel: read it (AI or keywords), update the shipment, alert the owner when it matters */
  const applyReply = async ({ ship, name, from, said, files, key, channel, direct }) => {
    /* AI reading: counts against the plan's AI reads. If it is off, out of allowance, fails or is unsure, the keyword rules decide. */
    let ai = null;
    if (aiRead && (said || files.length)) {
      const gate = await spend(ship.owner, 'ai');
      if (gate.ok) {
        try { ai = await aiRead({ ref: ship.ref, text: said, files }); if (!ai) await unspend(ship.owner, 'ai', gate.src); }
        catch (e) { await unspend(ship.owner, 'ai', gate.src); log('AI read failed, using keyword rules:', e.message); }
      }
    }
    if (!said && ai && ai.transcript) said = ai.transcript;
    const aiRan = !!ai;
    const pick = direct ? { status: direct, by: 'button' } : pickStatus(ai, classify(said));
    const status = pick.status;
    const locked = ['delivered', 'cancelled'].includes(ship.status);
    const who = from ? `${name} (${from})` : name;
    const when = new Date(now).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
    await addMsg(ship, 'reply', `Reply: "${said || (files.length ? '(voice note or attachment)' : '(no text)')}"`, 'in', channel);
    if (ai && ai.summary) await addMsg(ship, 'rep', `AI read: ${ai.summary}${ai.eta ? ' ETA: ' + ai.eta + '.' : ''}${ai.location ? ' Location: ' + ai.location + '.' : ''}`);
    const upd = { last_reply: iso(now) };
    const flags = { unresponsive: null };
    const review = !direct && !locked && needsReview(said, ai, aiRan);
    if (review) {
      // too vague to act on: keep the status as it is and ask a person to decide
      flags.review = { ts: iso(now), said: String(said || '').slice(0, 400), from: who, suggest: ai && ai.status && ai.status !== 'unclear' ? ai.status : null };
      await addMsg(ship, 'warn', `Needs review: the reply from ${who} was not clear enough to act on. Status left as ${LABELS[ship.status] || ship.status}.`);
      await alertOwner(ship, 'review', `review-${key}`, `Manifest: please check the reply about ${ship.ref}`, `${who} replied about ${ship.ref}:\n"${said}"\n\nIt was not clear enough for us to change the status. Open Manifest to approve a status or choose another one.`);
    } else {
      flags.review = null;
      if (!locked && (said || pick.by === 'ai' || pick.by === 'button')) {
        upd.status = status;
        if (status !== ship.status) {
          await addMsg(ship, status === 'delayed' || status === 'customs_hold' ? 'warn' : 'rep', `Status changed to ${LABELS[status]}, based on ${pick.by === 'button' ? 'a button reply' : 'a reply'} from ${who} at ${when}: "${String(said || '').slice(0, 160)}"`);
          if (status === 'delayed' || status === 'customs_hold') {
            await alertOwner(ship, 'late', `${status}-${iso(now).slice(0, 13)}`, `Manifest: ${ship.ref} is ${LABELS[status].toLowerCase()}`, `${name} replied about ${ship.ref}:\n"${said}"\n\nWe marked it as ${LABELS[status]}.`);
          }
        }
      }
    }
    await db.patch(`shipments?id=eq.${ship.id}`, upd);
    try { await db.rpc('ship_flag', { sid: ship.id, patch: flags }); } catch (e) { /* schema20 not run yet */ }
    stat.replies++;
  };

  /* 0. account deletions */
  try { const d = await processDeletions({ db, sendMail, gmail, site, now, log }); stat.errors += d.errors; } catch (e) { /* never block the rest */ }

  /* 0b. team invitations */
  try { const t = await processInvites({ db, sendMail, gmail, site, log }); stat.errors += t.errors; } catch (e) { /* never block the rest */ }
  try { const l = await processLaunch({ db, sendMail, gmail, site, now, launchAt: Date.parse(env.LAUNCH_AT || '2026-12-31T19:00:00Z'), log }); stat.errors += l.errors; if (l.sent) log('launch emails sent:', l.sent); } catch (e) { /* never block the rest */ }

  /* 1. replies */
  if (deps.inbox) {
    /* Which mails to read. Preferred: every mail from the last few days that we have not handled yet, tracked in the
       processed_mail table, so a reply is not lost if someone opens or reads it in the mailbox first (that marks it as read).
       If that table is not set up yet (schema14.sql), fall back to unread mail only, exactly as before. */
    let tracked = false;
    const pendingMail = async () => {
      if (!deps.inbox.recent) return deps.inbox.unread();
      try {
        let start = (await db.get('processed_mail?select=created_at&message_id=eq.__start__'))[0];
        if (!start) { await db.post('processed_mail?on_conflict=message_id', { message_id: '__start__' }, 'resolution=ignore-duplicates,return=minimal'); start = { created_at: iso(now) }; }
        const cutover = Date.parse(start.created_at) || now;
        const all = await deps.inbox.recent();
        const ids = all.map(x => x.messageId).filter(Boolean), done = new Set();
        for (let i = 0; i < ids.length; i += 30) {
          const chunk = ids.slice(i, i + 30).map(x => '"' + String(x).replace(/["\\,()]/g, '') + '"');
          for (const r of (await db.get(`processed_mail?select=message_id&message_id=in.${encodeURIComponent('(' + chunk.join(',') + ')')}`)) || []) done.add(r.message_id);
        }
        tracked = true;
        // unread mail is always ours to handle; mail someone already opened is handled only if it arrived after tracking began
        const want = all.filter(x => !(x.messageId && done.has(x.messageId)) && (!x.seen || (x.messageId && x.date && Date.parse(x.date) >= cutover)));
        if (!deps.inbox.load) return want; // (tests hand over whole mails)
        const full = [];
        for (const x of want.slice(0, 40)) { const m = await deps.inbox.load(x.uid); if (m) full.push({ ...m, seen: x.seen, date: x.date, messageId: m.messageId || x.messageId }); }
        return full;
      } catch (e) { log('mail tracking not set up yet (run schema14.sql), reading unread mail only'); return deps.inbox.unread(); }
    };
    const finish = async m => {
      await deps.inbox.seen(m.uid);
      if (tracked && m.messageId) { try { await db.post('processed_mail?on_conflict=message_id', { message_id: m.messageId }, 'resolution=ignore-duplicates,return=minimal'); } catch (e) { /* worst case it is looked at again once */ } }
    };
    for (const m of await pendingMail()) {
      try {
        const tag = tagFrom(m);
        if (!tag) { await finish(m); continue; }
        const ship = (await db.get(`shipments?select=*&reply_token=like.${tag}*&limit=1`))[0];
        if (!ship || ship.archived) { await finish(m); continue; }
        const t = ship.transporter_id ? await dir(ship) : null;
        const name = (t && t.name) || 'the transporter';
        if (isBounce(m)) {
          await addMsg(ship, 'warn', `Our email to ${name} could not be delivered. Please check their email address.`);
          await alertOwner(ship, 'bounce', 'bounce-' + (m.messageId || m.uid), `Manifest: email to ${name} bounced (${ship.ref})`, `Our update request for ${ship.ref} could not be delivered to ${name}. Please check the email address in Contacts.`);
          stat.bounces++; await finish(m); continue;
        }
        if (isAuto(m)) { await finish(m); continue; }
        await applyReply({ ship, name, said: cleanReply(m.text), files: Array.isArray(m.files) ? m.files : [], key: m.messageId || m.uid, channel: 'email', from: (m.from && (m.from.address || m.from)) ? String(m.from.address || m.from).replace(/^.*<|>.*$/g, '') : '' });
        stat.replies++; await finish(m);
      } catch (e) { stat.errors++; log('reply error:', e.message); }
    }
  }

  /* 1b. WhatsApp replies (the webhook stores them in wa_inbox) */
  try {
    const rows = (await db.get('wa_inbox?select=*&handled_at=is.null&order=created_at.asc&limit=40')) || [];
    for (const r of rows) {
      const done = () => db.patch(`wa_inbox?id=eq.${r.id}`, { handled_at: iso(now) });
      try {
        let ship = null, direct = '', said = '';
        const mm = /^s:([a-z]+):([0-9a-f]{6,32})$/i.exec(r.payload || '');
        const btn = mm && WA_BUTTONS.find(x => x[0] === mm[1]);
        if (btn) { ship = (await db.get(`shipments?select=*&reply_token=like.${mm[2].toLowerCase()}*&limit=1`))[0]; direct = btn[2]; said = btn[1]; }
        else {
          const last = (await db.get(`wa_sent?select=shipment_id&phone=eq.${encodeURIComponent(r.phone)}&order=created_at.desc&limit=1`))[0];
          if (last) ship = (await db.get(`shipments?select=*&id=eq.${last.shipment_id}&limit=1`))[0];
          said = cleanReply(r.body || '');
        }
        if (!ship || ship.archived) { await done(); continue; } // not one of ours
        const files = [];
        if (r.media_id && !direct) {
          if (deps.wa && files.length < 1) { try { files.push(await deps.wa.media(r.media_id)); } catch (e) { log('could not fetch WhatsApp media:', e.message); } }
        }
        const t = ship.transporter_id ? await dir(ship) : null;
        await applyReply({ ship, name: (t && t.name) || 'the transporter', said, files, key: 'wa-' + r.wamid, channel: 'whatsapp', direct, from: r.phone ? '+' + String(r.phone).replace(/^\+/, '') : '' });
        await done();
      } catch (e) {
        stat.errors++; log('WhatsApp reply error:', e.message);
        if (Date.now() - Date.parse(r.created_at) > 6 * HR) { try { await done(); } catch (e2) { /* ignore */ } } // do not retry forever
      }
    }
  } catch (e) { if (!/wa_inbox/.test(String(e.message))) { stat.errors++; } log('WhatsApp inbox not read (run schema19.sql if you use WhatsApp):', String(e.message).slice(0, 120)); }

  let room = 0; // emails we may still send today (stay well under Gmail's daily limit)
  try { room = Math.max(0, 420 - ((await db.get(`messages?select=id&kind=eq.sent&created_at=gte.${encodeURIComponent(iso(now - 24 * HR))}&limit=1000`)) || []).length); } catch (e) { room = 0; }

  /* 2. silence: one polite follow-up after X hours, then "Unresponsive carrier" after Y hours (both set in Settings) */
  try {
    const rows = (await db.get(`shipments?select=*&archived=eq.false&status=not.in.(delivered,cancelled)&last_checkin=lt.${encodeURIComponent(iso(now - 2 * HR))}&limit=500`)) || [];
    const oids = [...new Set(rows.map(x => x.owner))];
    const prs = oids.length ? (await db.get(`profiles?select=id,business_name,settings&id=in.${inList(oids)}`)) || [] : [];
    for (const s of rows) {
      try {
        const asked = new Date(s.last_checkin).getTime();
        if (s.last_reply && new Date(s.last_reply).getTime() >= asked) continue; // they answered
        const p = prs.find(x => x.id === s.owner) || {}, st = (p.settings && p.settings.settings) || {};
        const fu = Math.min(168, Math.max(2, Number(st.followH) || 12)), ur = Math.min(336, Math.max(fu + 1, Number(st.unrespH) || 36));
        const el = now - asked, data = s.data || {};
        const t = s.transporter_id ? await dir(s) : null; const name = (t && t.name) || 'the transporter';
        if (el >= fu * HR && data.followUp !== s.last_checkin) {
          let sentFu = false;
          if (t && validEmail(t.email) && room > 0) {
            const gate = await spend(s.owner, 'email');
            if (gate.ok) {
              const mail = buildCheckin({ site, gmail, ship: s, transporter: t, profile: p });
              try { await sendMail({ from: mail.from, to: mail.to, replyTo: mail.replyTo, subject: 'Reminder: ' + mail.subject, text: 'Just a polite reminder, we have not heard back yet.\n\n' + mail.text, html: mail.html }); sentFu = true; room--; }
              catch (e) { await unspend(s.owner, 'email', gate.src); throw e; }
              await addMsg(s, 'sent', `Sent a polite follow-up to ${name}, no reply after ${agoText(el)}`);
            }
          }
          try { await db.rpc('ship_flag', { sid: s.id, patch: { followUp: s.last_checkin } }); } catch (e) { /* schema20 not run yet */ }
          if (sentFu) stat.followups = (stat.followups || 0) + 1;
        }
        if (el >= ur * HR && !(data.unresponsive && data.unresponsive.since === s.last_checkin)) {
          try { await db.rpc('ship_flag', { sid: s.id, patch: { unresponsive: { since: s.last_checkin, ts: iso(now) } } }); } catch (e) { /* schema20 not run yet */ }
          const sent = await alertOwner(s, 'silent', 'asked-' + s.last_checkin, `Manifest: ${name} is not responding about ${s.ref}`, `${name} has not replied about ${s.ref} for ${agoText(el)}, even after a follow-up.\n\nWe marked this shipment as an unresponsive carrier. You may want to call them.`);
          if (sent) { await addMsg(s, 'warn', `Unresponsive carrier: no reply from ${name} for ${agoText(el)}. You may want to call them.`); stat.silent++; }
        }
      } catch (e) { stat.errors++; log('silence error:', e.message); }
    }
  } catch (e) { stat.errors++; log('silence check failed:', e.message); }

  /* 3. check-ins that are due */
  try {
    const due = (await db.get(`shipments?select=*&archived=eq.false&status=not.in.(delivered,cancelled)&next_checkin=lte.${encodeURIComponent(iso(now))}&order=next_checkin.asc&limit=60`)) || [];
    if (due.length) {
      const tids = [...new Set(due.map(s => s.transporter_id).filter(Boolean))], oids = [...new Set(due.map(s => s.owner))];
      const trs = tids.length ? await db.get(`transporters?select=*&id=in.${inList(tids)}`) : [];
      const prs = await db.get(`profiles?select=id,business_name,settings&id=in.${inList(oids)}`);
      for (const s of due) {
        try {
          const t = trs.find(x => x.id === s.transporter_id), p = prs.find(x => x.id === s.owner) || {};
          const canMail = !!(t && validEmail(t.email));
          let to = '';
          if (s.channel === 'both' && deps.wa && t) {
            to = normPhone(t.phone);
            const pl = await planOf(s.owner);
            if (pl && capOf(pl, 'wa', (deps && deps.limits) || LIMITS) <= 0) to = ''; // WhatsApp is not in this plan
          }
          if (!canMail && !to) { await db.patch(`shipments?id=eq.${s.id}`, { next_checkin: nextCheckin(now, s.freq_hours) }); continue; }
          let did = false, mailLang = '';
          if (canMail && room > 0) {
            const mail = buildCheckin({ site, gmail, ship: s, transporter: t, profile: p });
            const gate = await spend(s.owner, 'email');
            if (gate.ok) { // over the plan's monthly emails and no pack left means it waits
              try { await sendMail({ from: mail.from, to: mail.to, replyTo: mail.replyTo, subject: mail.subject, text: mail.text, html: mail.html }); }
              catch (e) { await unspend(s.owner, 'email', gate.src); throw e; }
              room--; did = true; mailLang = mail.lang;
              await addMsg(s, 'sent', `Asked for an update by email to ${t.name}${mail.lang !== 'English' ? ' in ' + mail.lang : ''}`);
            }
          } else if (canMail) log('daily email limit reached, waiting');
          if (to) {
            const gate = await spend(s.owner, 'wa');
            if (gate.ok) {
              const lang = LCODE[t.language || (p.settings && p.settings.settings && p.settings.settings.lang) || 'English'] || 'en';
              const send = l => deps.wa.sendCheckin({ to, lang: l, vars: [t.name, s.ref, identOf(s.data || {})], tag: replyTag(s.reply_token) });
              try {
                let wamid;
                try { wamid = await send(lang); } catch (e) { if (lang !== 'en' && /132001|does not exist|translation/i.test(e.message)) wamid = await send('en'); else throw e; }
                await db.post('wa_sent', { owner: s.owner, shipment_id: s.id, phone: to, wamid: wamid || '' });
                await addMsg(s, 'sent', `Asked for an update by WhatsApp to ${t.name}`, 'out', 'whatsapp');
                did = true; stat.wa++;
              } catch (e) { await unspend(s.owner, 'wa', gate.src); stat.errors++; log('WhatsApp send error:', s.ref, e.message); }
            }
          }
          if (!did) continue;
          await db.patch(`shipments?id=eq.${s.id}`, { last_checkin: iso(now), next_checkin: nextCheckin(now, s.freq_hours), ...(s.status === 'in_transit' ? { status: 'pending' } : {}) });
          stat.sent++;
        } catch (e) { stat.errors++; log('send error:', s.ref, e.message); }
      }
    }
  } catch (e) { stat.errors++; log('check-in step failed:', e.message); }

  /* 4. support messages go to the founder */
  try {
    const ts = (await db.get('tickets?select=*&notified=eq.false&order=created_at.asc&limit=30')) || [];
    for (const k of ts) {
      try {
        const who = await ownerEmail(k.owner);
        await sendMail({ from: { name: 'Manifest support', address: gmail }, to: admin, replyTo: who || undefined, subject: `Manifest support: ${clean(k.subject)}`, text: `From: ${who || k.owner}\nCategory: ${k.category}\nUrgency: ${k.urgency}\n\n${k.body || ''}` });
        await db.patch(`tickets?id=eq.${k.id}`, { notified: true }); stat.tickets++;
      } catch (e) { stat.errors++; log('ticket error:', e.message); }
    }
  } catch (e) { stat.errors++; log('ticket step failed:', e.message); }

  // heartbeat for the public status page: proves the worker is alive and when it last ran
  try { await db.post('system_status?on_conflict=key', { key: 'worker', ts: new Date(now).toISOString(), errors: stat.errors }, 'resolution=merge-duplicates,return=minimal'); } catch (e) { /* the status page just shows an older time */ }
  log('done', JSON.stringify(stat));
  return stat;
}

/* run for real when started from the command line */
if (process.argv[1] && process.argv[1].endsWith('run.mjs')) {
  const env = process.env;
  const need = ['SUPABASE_URL', 'SUPABASE_SECRET_KEY', 'GMAIL_USER', 'GMAIL_APP_PASSWORD'].filter(k => !env[k]);
  if (need.length) { console.error('Missing settings: ' + need.join(', ') + '. Add them in GitHub: Settings, Secrets and variables, Actions.'); process.exit(1); }
  const { makeMailer, makeInbox } = await import('./mail.mjs');
  const db = makeDb(env.SUPABASE_URL, env.SUPABASE_SECRET_KEY);
  let mailer = null, inbox = null;
  try { mailer = await makeMailer(env.GMAIL_USER, env.GMAIL_APP_PASSWORD); } catch (e) { console.error('Could not set up sending:', e.message); }
  try { inbox = await makeInbox(env.GMAIL_USER, env.GMAIL_APP_PASSWORD); } catch (e) { console.error('Could not open the inbox:', e.message); }
  let wa = null;
  if (env.WHATSAPP_TOKEN && env.WHATSAPP_PHONE_ID) { const { makeWA } = await import('./wa.mjs'); wa = makeWA({ token: env.WHATSAPP_TOKEN, phoneId: env.WHATSAPP_PHONE_ID, wabaId: env.WHATSAPP_WABA_ID }); }
  try { const s = await main(env, { db, mailer, inbox, wa }); if (!inbox && !mailer) process.exitCode = 1; }
  finally { try { inbox && await inbox.close(); } catch (e) {} try { mailer && mailer.close(); } catch (e) {} }
}
