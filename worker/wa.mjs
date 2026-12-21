// WhatsApp Cloud API helpers: send the check-in template, download a voice note, and the language codes Meta uses.
import { TR } from './i18n.mjs';

export const API = 'https://graph.facebook.com/v23.0';
export const TEMPLATE = 'manifest_checkin'; // the first (four-button) wording, kept so nothing already sent breaks
/** Two 3-button check-ins: one for sea imports, one for local deliveries. The key in a button travels back to us in its payload. */
export const WA_SETS = {
  sea: { template: 'manifest_checkin_sea', buttons: [['moving', 'In Transit', 'in_transit'], ['port', 'At Port / Customs', 'customs_hold'], ['delivered', 'Delivered', 'delivered']] },
  local: { template: 'manifest_checkin_local', buttons: [['moving', 'On the Way', 'in_transit'], ['delayed', 'Delayed', 'delayed'], ['delivered', 'Delivered', 'delivered']] },
};
export const BRIEF_TEMPLATE = 'manifest_briefing';
export const ALERT_TEMPLATE = 'manifest_alert';
export const CUST_TEMPLATE = 'manifest_customer_update';
export const SITE = 'https://manifestlogistics.app';
/** Manifest language code -> WhatsApp template language code. */
export const WA_LANG = { en: 'en', ur: 'ur', ar: 'ar', hi: 'hi', bn: 'bn', zh: 'zh_CN', es: 'es', fr: 'fr', de: 'de', pt: 'pt_BR', it: 'it', tr: 'tr', ru: 'ru', ja: 'ja', ko: 'ko', id: 'id', vi: 'vi', th: 'th', fa: 'fa', pl: 'pl', nl: 'nl', sw: 'sw' };
/** The four quick-reply buttons: the key travels back to us in the button payload. */
export const WA_BUTTONS = [['moving', 'On the way', 'in_transit'], ['customs', 'Held at customs', 'customs_hold'], ['port', 'At Port / Customs', 'customs_hold'], ['delayed', 'Delayed', 'delayed'], ['delivered', 'Delivered', 'delivered']];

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
    async sendCheckin({ to, lang = 'en', vars, tag, kind = 'sea' }) {
      const set = WA_SETS[kind] || WA_SETS.sea;
      const code = WA_LANG[lang] ? lang : 'en';
      const p = (vars || []).map(v => ({ type: 'text', text: String(v || '-').replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, 60) || '-' }));
      const r = await call(`${phoneId}/messages`, { method: 'POST', body: {
        messaging_product: 'whatsapp', to, type: 'template',
        template: { name: set.template, language: { code: WA_LANG[code] }, components: [
          { type: 'body', parameters: p },
          ...set.buttons.map(([k], i) => ({ type: 'button', sub_type: 'quick_reply', index: String(i), parameters: [{ type: 'payload', payload: `s:${k}:${tag}` }] })),
        ] },
      } });
      return (r && r.messages && r.messages[0] && r.messages[0].id) || '';
    },
    /** A plain message inside the 24 hours after the transporter wrote to us (free of charge for them, no template needed). */
    async sendText({ to, body }) {
      const r = await call(`${phoneId}/messages`, { method: 'POST', body: { messaging_product: 'whatsapp', to, type: 'text', text: { body: String(body).slice(0, 1000) } } });
      return (r && r.messages && r.messages[0] && r.messages[0].id) || '';
    },
    /** Up to three tap-to-answer buttons inside the 24-hour window (no template needed). Button ids come back through the webhook like template buttons. */
    async sendButtons({ to, body, buttons }) {
      const r = await call(`${phoneId}/messages`, { method: 'POST', body: { messaging_product: 'whatsapp', to, type: 'interactive', interactive: { type: 'button', body: { text: String(body).slice(0, 1000) }, action: { buttons: buttons.slice(0, 3).map(([id, title]) => ({ type: 'reply', reply: { id: String(id).slice(0, 256), title: String(title).slice(0, 20) } })) } } } });
      return (r && r.messages && r.messages[0] && r.messages[0].id) || '';
    },
    /** The 8:00 morning briefing (a template with four numbers). */
    async sendBriefing({ to, vars }) {
      const p = vars.map(v => ({ type: 'text', text: String(v) }));
      const r = await call(`${phoneId}/messages`, { method: 'POST', body: { messaging_product: 'whatsapp', to, type: 'template', template: { name: BRIEF_TEMPLATE, language: { code: 'en' }, components: [{ type: 'body', parameters: p }] } } });
      return (r && r.messages && r.messages[0] && r.messages[0].id) || '';
    },
    /** Alert to the owner (delay, silence, demurrage...): one short line, e.g. "PO-1042 is delayed". */
    async sendAlert({ to, text }) {
      const t = String(text || '-').replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, 120) || '-';
      const r = await call(`${phoneId}/messages`, { method: 'POST', body: { messaging_product: 'whatsapp', to, type: 'template', template: { name: ALERT_TEMPLATE, language: { code: 'en' }, components: [{ type: 'body', parameters: [{ type: 'text', text: t }] }] } } });
      return (r && r.messages && r.messages[0] && r.messages[0].id) || '';
    },
    /** Update to the owner's customer with a button that opens the tracking page. */
    async sendCustomer({ to, ref, status, token }) {
      const c = v => String(v || '-').replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, 100) || '-';
      const r = await call(`${phoneId}/messages`, { method: 'POST', body: { messaging_product: 'whatsapp', to, type: 'template', template: { name: CUST_TEMPLATE, language: { code: 'en' }, components: [
        { type: 'body', parameters: [{ type: 'text', text: c(ref) }, { type: 'text', text: c(status) }] },
        { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: String(token || '') }] },
      ] } } });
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
          for (const [kind, set] of Object.entries(WA_SETS)) {
            try {
              await call(`${wabaId}/message_templates`, { method: 'POST', body: { name: set.template, category: 'UTILITY', language: code, components: [
                { type: 'BODY', text: body, example: { body_text: [SAMPLE] } },
                { type: 'BUTTONS', buttons: set.buttons.map(([, label]) => ({ type: 'QUICK_REPLY', text: label })) },
              ] } });
              out.push({ code: code + ' ' + kind, ok: true, msg: 'submitted' });
            } catch (e) { out.push({ code: code + ' ' + kind, ok: false, msg: e.message.replace(/^WhatsApp POST [^ ]+ failed /, '') }); }
          }
        } catch (e) { out.push({ code, ok: false, msg: e.message.replace(/^WhatsApp POST [^ ]+ failed /, '') }); }
      }
      try {
        await call(`${wabaId}/message_templates`, { method: 'POST', body: { name: BRIEF_TEMPLATE, category: 'UTILITY', language: 'en', components: [{ type: 'BODY', text: 'Manifest daily briefing: {{1}} active shipments, {{2}} need attention, {{3}} near demurrage, {{4}} delivered in the last 24 hours. Open Manifest for details.', example: { body_text: [['12', '2', '1', '3']] } }] } });
        out.push({ code: 'briefing', ok: true, msg: 'submitted' });
      } catch (e) { out.push({ code: 'briefing', ok: false, msg: e.message.replace(/^WhatsApp POST [^ ]+ failed /, '') }); }
      try {
        await call(`${wabaId}/message_templates`, { method: 'POST', body: { name: ALERT_TEMPLATE, category: 'UTILITY', language: 'en', components: [{ type: 'BODY', text: 'Manifest alert: {{1}}. Open Manifest to see the details and act.', example: { body_text: [['PO-1042 is delayed']] } }] } });
        out.push({ code: 'alert', ok: true, msg: 'submitted' });
      } catch (e) { out.push({ code: 'alert', ok: false, msg: e.message.replace(/^WhatsApp POST [^ ]+ failed /, '') }); }
      try {
        await call(`${wabaId}/message_templates`, { method: 'POST', body: { name: CUST_TEMPLATE, category: 'UTILITY', language: 'en', components: [
          { type: 'BODY', text: 'Update on your shipment {{1}}: {{2}}. Tap the button to see where it is right now.', example: { body_text: [['PO-1042', 'In transit, ETA 15 Dec']] } },
          { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Track shipment', url: SITE + '/track/?t={{1}}', example: [SITE + '/track/?t=a1b2c3d4'] }] },
        ] } });
        out.push({ code: 'customer', ok: true, msg: 'submitted' });
      } catch (e) { out.push({ code: 'customer', ok: false, msg: e.message.replace(/^WhatsApp POST [^ ]+ failed /, '') }); }
      return out;
    },
    /** Connect this WhatsApp account to our app so Meta sends incoming messages to the webhook. Returns what Meta says. */
    async subscribe() {
      await call(`${wabaId}/subscribed_apps`, { method: 'POST', body: {} });
      const r = await call(`${wabaId}/subscribed_apps`);
      return ((r && r.data) || []).map(x => { const d = x.whatsapp_business_api_data || x; return (d.name || 'app') + ' (app id ' + (d.id || '?') + ')'; });
    },
    /** What Meta says about our templates right now. */
    async templateStatus() {
      const r = await call(`${wabaId}/message_templates?fields=name,language,status,rejected_reason&limit=200`);
      return ((r && r.data) || []).filter(x => /^manifest_/.test(x.name)).map(x => ({ code: x.name.replace('manifest_', '') + ' ' + x.language, status: x.status, why: x.rejected_reason || '' }));
    },
  };
}
