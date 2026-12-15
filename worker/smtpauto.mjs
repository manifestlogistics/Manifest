// Works out a customer's mail server from their email address, so they only type an address and a password.
// Order: well-known providers by domain, then the domain's MX record, then common guesses (mail.<domain>, smtp.<domain>).
const BY_DOMAIN = [
  [/^(gmail|googlemail)\.com$/i, 'smtp.gmail.com', 465],
  [/^(outlook|hotmail|live|msn)\.[a-z.]+$/i, 'smtp-mail.outlook.com', 587],
  [/^(yahoo|ymail|rocketmail)\.[a-z.]+$/i, 'smtp.mail.yahoo.com', 465],
  [/^(icloud|me|mac)\.com$/i, 'smtp.mail.me.com', 587],
  [/^zoho\.(com|eu|in)$/i, 'smtp.zoho.com', 465],
  [/^(aol)\.com$/i, 'smtp.aol.com', 465],
];
const BY_MX = [
  [/(^|\.)(google|googlemail)\.com\.?$/i, 'smtp.gmail.com', 465],
  [/(^|\.)(outlook|office365)\.com\.?$/i, 'smtp.office365.com', 587],
  [/(^|\.)protection\.outlook\.com\.?$/i, 'smtp.office365.com', 587],
  [/(^|\.)(privateemail|registrar-servers)\.com\.?$/i, 'mail.privateemail.com', 465],
  [/(^|\.)zoho\.(com|eu|in)\.?$/i, 'smtp.zoho.com', 465],
  [/(^|\.)secureserver\.net\.?$/i, 'smtpout.secureserver.net', 465],
  [/(^|\.)yahoodns\.net\.?$/i, 'smtp.mail.yahoo.com', 465],
  [/(^|\.)titan\.email\.?$/i, 'smtp.titan.email', 465],
  [/(^|\.)hostinger\.com\.?$/i, 'smtp.hostinger.com', 465],
];
export const domainOf = e => String(e || '').split('@')[1]?.trim().toLowerCase() || '';
export function guessHost(email) {
  const d = domainOf(email); if (!d) return null;
  const hit = BY_DOMAIN.find(r => r[0].test(d));
  return hit ? { host: hit[1], port: hit[2] } : { host: 'mail.' + d, port: 465 };
}
/** Servers to try, best first. `mx` is a function(domain) -> list of mail server names (may throw). */
export async function candidates({ email, host, port, mx }) {
  const out = [], add = (h, p) => { h = String(h || '').toLowerCase(); if (h && !out.some(o => o.host === h && o.port === +p)) out.push({ host: h, port: +p }); };
  if (host) add(host, port || 465);
  const d = domainOf(email);
  const dom = BY_DOMAIN.find(r => r[0].test(d)); if (dom) add(dom[1], dom[2]);
  if (!dom && mx) { try { for (const m of (await mx(d)) || []) { const r = BY_MX.find(x => x[0].test(m)); if (r) { add(r[1], r[2]); break; } } } catch (e) { /* no MX answer, use guesses */ } }
  if (d) { add('mail.' + d, 465); add('mail.' + d, 587); add('smtp.' + d, 465); add('smtp.' + d, 587); }
  return out.slice(0, 7);
}
export const isLoginError = e => /EAUTH|535|534|Invalid login|Username and Password|authentication/i.test(String((e && (e.message || '')) + ((e && e.code) || '')));
