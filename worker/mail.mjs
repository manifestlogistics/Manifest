// The real mailbox connections. Kept small, because they cannot be tested without a mailbox.
// Gmail addresses use Gmail's servers; any other address (for example Namecheap Private Email) uses privateemail.com.
// MAIL_SMTP_HOST and MAIL_IMAP_HOST can override either.
const isGmail = u => /@(gmail|googlemail)\.com$/i.test(String(u || ''));
export const smtpHost = u => process.env.MAIL_SMTP_HOST || (isGmail(u) ? 'smtp.gmail.com' : 'smtp.privateemail.com');
export const imapHost = u => process.env.MAIL_IMAP_HOST || (isGmail(u) ? 'imap.gmail.com' : 'imap.privateemail.com');

const FILE_TYPES = /^(audio\/|image\/|application\/pdf$)/i;
/** Voice notes, PDFs and photos attached to a reply (small ones only), ready to hand to the AI reader. */
function filesOf(p, maxBytes = 6e6) {
  return (p.attachments || []).filter(a => FILE_TYPES.test(a.contentType || '') && a.content && a.content.length <= maxBytes).slice(0, 3)
    .map(a => ({ name: a.filename || '', mime: String(a.contentType).toLowerCase(), data: a.content.toString('base64') }));
}
export async function makeMailer(user, pass) {
  const nodemailer = (await import('nodemailer')).default;
  const t = nodemailer.createTransport({ host: smtpHost(user), port: 465, secure: true, auth: { user, pass } });
  return { send: m => t.sendMail(m), close: () => t.close() };
}

/** A customer's own mail server (their email, their login). Used for the check-ins they send "from their own address". */
export const smtp = {
  async make({ host, port, user, pass }) {
    const nodemailer = (await import('nodemailer')).default;
    const t = nodemailer.createTransport({ host, port: Number(port) || 465, secure: Number(port) === 465, requireTLS: Number(port) !== 465, auth: { user, pass }, connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 25000 });
    return { send: m => t.sendMail(m), verify: () => t.verify(), close: () => t.close() };
  },
};

export async function makeInbox(user, pass) {
  const { ImapFlow } = await import('imapflow');
  const { simpleParser } = await import('mailparser');
  const c = new ImapFlow({ host: imapHost(user), port: 993, secure: true, auth: { user, pass }, logger: false });
  await c.connect();
  const lock = await c.getMailboxLock('INBOX');
  return {
    async unread(days = 3, max = 60) {
      const uids = (await c.search({ seen: false, since: new Date(Date.now() - days * 864e5) })) || [];
      const out = [];
      for (const uid of uids.slice(0, max)) {
        const msg = await c.fetchOne(uid, { source: true }, { uid: true });
        if (!msg || !msg.source) continue;
        const p = await simpleParser(msg.source);
        const addrs = v => (v ? [].concat(v).flatMap(x => x.value || []).map(a => a.address || '') : []);
        const headers = {}; if (p.headers) for (const [k, v] of p.headers) headers[k] = typeof v === 'string' ? v : (v && v.text) || '';
        out.push({
          uid, messageId: p.messageId || '', subject: p.subject || '',
          from: addrs(p.from).join(' '), to: addrs(p.to), cc: addrs(p.cc),
          text: p.text || (p.html ? String(p.html).replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ') : ''),
          headers, files: filesOf(p),
        });
      }
      return out;
    },
    /** A light list of every mail from the last few days (id, read or not, date). The full mail is fetched only when needed, with load(). */
    async recent(days = 3, max = 200) {
      const uids = ((await c.search({ since: new Date(Date.now() - days * 864e5) })) || []).slice(-max);
      const out = [];
      if (!uids.length) return out;
      for await (const msg of c.fetch(uids, { envelope: true, flags: true, internalDate: true }, { uid: true })) {
        out.push({ uid: msg.uid, messageId: (msg.envelope && msg.envelope.messageId) || '', seen: !!(msg.flags && msg.flags.has && msg.flags.has('\\Seen')), date: msg.internalDate ? new Date(msg.internalDate).toISOString() : '' });
      }
      return out;
    },
    async load(uid) {
      const msg = await c.fetchOne(uid, { source: true }, { uid: true });
      if (!msg || !msg.source) return null;
      const p = await simpleParser(msg.source);
      const addrs = v => (v ? [].concat(v).flatMap(x => x.value || []).map(a => a.address || '') : []);
      const headers = {}; if (p.headers) for (const [k, v] of p.headers) headers[k] = typeof v === 'string' ? v : (v && v.text) || '';
      return {
        uid, messageId: p.messageId || '', subject: p.subject || '',
        from: addrs(p.from).join(' '), to: addrs(p.to), cc: addrs(p.cc),
        text: p.text || (p.html ? String(p.html).replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ') : ''),
        headers, files: filesOf(p),
      };
    },
    async seen(uid) { await c.messageFlagsAdd(uid, ['\\Seen'], { uid: true }); },
    async close() { lock.release(); await c.logout(); },
  };
}
