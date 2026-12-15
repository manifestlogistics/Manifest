// Submit the WhatsApp check-in template to Meta (all languages) or list where each one stands.
//   node wa-templates.mjs submit [lang]    node wa-templates.mjs status
import { makeWA } from './wa.mjs';
const env = process.env;
const miss = ['WHATSAPP_TOKEN', 'WHATSAPP_WABA_ID'].filter(k => !env[k]);
if (miss.length) { console.error('Missing: ' + miss.join(', ') + '. Add it in GitHub: Settings, Secrets and variables, Actions.'); process.exit(1); }
const wa = makeWA({ token: env.WHATSAPP_TOKEN, phoneId: env.WHATSAPP_PHONE_ID, wabaId: env.WHATSAPP_WABA_ID });
const [cmd = 'status', arg] = process.argv.slice(2);
if (cmd === 'subscribe') { const apps = await wa.subscribe(); console.log('OK    connected apps: ' + (apps.join(', ') || '(none)')); }
else if (cmd === 'submit') { for (const r of await wa.submitTemplates(arg)) console.log((r.ok ? 'OK    ' : 'FAIL  ') + r.code + '  ' + r.msg); }
else for (const r of await wa.templateStatus()) console.log(r.status.padEnd(10) + r.code + (r.why && r.why !== 'NONE' ? '  ' + r.why : ''));
