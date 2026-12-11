// WhatsApp Cloud API helpers: send the check-in template, download a voice note, and the language codes Meta uses.
import { TR } from './i18n.mjs';

export const API = 'https://graph.facebook.com/v23.0';
export const TEMPLATE = 'manifest_checkin';
/** Manifest language code -> WhatsApp template language code. */
export const WA_LANG = { en: 'en', ur: 'ur', ar: 'ar', hi: 'hi', bn: 'bn', zh: 'zh_CN', es: 'es', fr: 'fr', de: 'de', pt: 'pt_BR', it: 'it', tr: 'tr', ru: 'ru', ja: 'ja', ko: 'ko', id: 'id', vi: 'vi', th: 'th', fa: 'fa', pl: 'pl', nl: 'nl', sw: 'sw' };
/** The four quick-reply buttons: the key travels back to us in the button payload. */
export const WA_BUTTONS = [['moving', 'On the way', 'in_transit'], ['customs', 'Held at customs', 'customs_hold'], ['delayed', 'Delayed', 'delayed'], ['delivered', 'Delivered', 'delivered']];

/** digits only, or '' if it does not look like an international number */
export const normPhone = p => { const d = String(p || '').replace(/[^\d]/g, '').replace(/^00/, ''); return d.length >= 8 && d.length <= 15 ? d : ''; };

/** The template wording for a language, with WhatsApp's numbered variables. Variables may not start or end the text. */
export function bodyFor(code) {
  let t = (TR[code] || '').replace('{{transporter_name}}', '{{1}}').replace('{{shipment_id}}', '{{2}}').replace('{{container_id}}', '{{3}}');
  t = t.replace(/\s*\(\{\{3\}\}\)/, ' ({{3}})'); // keep the brackets tidy
  if (/^\{\{/.test(t)) t = '*Manifest*\n' + t;
  if (/\}\}[\s.!?]*$/.test(t)) t = t + ' .';
  return t;
}
const SAMPLE = ['Ali', 'PO-1042', 'MSKU4829174'];

export function makeWA({ token, phoneId, wabaId, fetch: f = globalThis.fetch }) {
  const call = async (path, { method = 'GET', body, raw } = {}) => {
    const r = await f(raw || API + '/' + path, { method, headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    if (raw) { if (!r.ok) throw new Error('media download failed (' + r.status + ')'); return Buffer.from(await r.arrayBuffer()); }
    const t = await r.text(); let j = null; try { j = t ? JSON.parse(t) : null; } catch (e) { /* not json */ }
    if (!r.ok) throw new Error(`WhatsApp ${method} ${path.split('?')[0]} failed (${r.status}): ${((j && j.error && (j.error.error_user_msg || j.error.message)) || t).slice(0, 220)}`);
    return j;
  };
  return {
    /** Send the check-in. vars = [name, shipment, container]; payloads are the 4 button keys. Returns the message id. */
    async sendCheckin({ to, lang = 'en', vars, tag }) {
      const code = WA_LANG[lang] ? lang : 'en';
      const p = (vars || []).map(v => ({ type: 'text', text: String(v || '-').replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, 60) || '-' }));
      const r = await call(`${phoneId}/messages`, { method: 'POST', body: {
        messaging_product: 'whatsapp', to, type: 'template',
        template: { name: TEMPLATE, language: { code: WA_LANG[code] }, components: [
          { type: 'body', parameters: p },
          ...WA_BUTTONS.map(([k], i) => ({ type: 'button', sub_type: 'quick_reply', index: String(i), parameters: [{ type: 'payload', payload: `s:${k}:${tag}` }] })),
        ] },
      } });
      return (r && r.messages && r.messages[0] && r.messages[0].id) || '';
    },
    /** A voice note or photo a transporter sent: returns { mime, data(base64) } */
    async media(id) {
      const m = await call(id);
      const buf = await call('', { raw: m.url });
      if (buf.length > 12e6) throw new Error('media too large');
      return { mime: m.mime_type || 'application/octet-stream', data: buf.toString('base64') };
    },
    /** Submit the check-in wording to Meta in every language. Returns [{code, ok, msg}] */
    async submitTemplates(only) {
      const out = [];
      for (const [mf, code] of Object.entries(WA_LANG)) {
        if (only && only !== mf && only !== code) continue;
        const body = bodyFor(mf); if (!body) continue;
        try {
          await call(`${wabaId}/message_templates`, { method: 'POST', body: { name: TEMPLATE, category: 'UTILITY', language: code, components: [
            { type: 'BODY', text: body, example: { body_text: [SAMPLE] } },
            { type: 'BUTTONS', buttons: WA_BUTTONS.map(([, label]) => ({ type: 'QUICK_REPLY', text: label })) },
          ] } });
          out.push({ code, ok: true, msg: 'submitted' });
        } catch (e) { out.push({ code, ok: false, msg: e.message.replace(/^WhatsApp POST [^ ]+ failed /, '') }); }
      }
      return out;
    },
    /** What Meta says about our templates right now. */
    async templateStatus() {
      const r = await call(`${wabaId}/message_templates?name=${TEMPLATE}&fields=language,status,rejected_reason&limit=100`);
      return ((r && r.data) || []).map(x => ({ code: x.language, status: x.status, why: x.rejected_reason || '' }));
    },
  };
}
