import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { makeHandler, parseMessages } from '../supabase/functions/whatsapp-webhook/index.ts';

const env = { SUPABASE_URL: 'https://x.supabase.co', SB_SECRET_KEY: 'sb_secret_x', WHATSAPP_VERIFY_TOKEN: 'vt', WHATSAPP_APP_SECRET: 'appsecret' };
const payload = { entry: [{ changes: [{ value: { messages: [
  { id: 'w1', from: '923001234567', type: 'text', timestamp: '1790000000', text: { body: 'Truck is late' } },
  { id: 'w2', from: '923001234567', type: 'button', button: { payload: 's:delayed:abc123', text: 'Delayed' } },
  { id: 'w3', from: '923001234567', type: 'audio', audio: { id: 'm9', mime_type: 'audio/ogg; codecs=opus' } },
] } }] }] };
const post = (body, sig) => new Request('https://x/f', { method: 'POST', headers: { 'x-hub-signature-256': sig }, body });
const good = b => 'sha256=' + createHmac('sha256', env.WHATSAPP_APP_SECRET).update(b).digest('hex');

test('webhook check: right token returns the challenge, wrong one is refused', async () => {
  const h = makeHandler(env, async () => { throw new Error('no db'); });
  const ok = await h(new Request('https://x/f?hub.mode=subscribe&hub.verify_token=vt&hub.challenge=12345'));
  assert.equal(ok.status, 200); assert.equal(await ok.text(), '12345');
  assert.equal((await h(new Request('https://x/f?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=1'))).status, 403);
});
test('messages are parsed: text, button and voice note', () => {
  const r = parseMessages(payload);
  assert.equal(r.length, 3);
  assert.deepEqual([r[0].body, r[1].payload, r[2].media_id, r[2].mime], ['Truck is late', 's:delayed:abc123', 'm9', 'audio/ogg; codecs=opus']);
});
test('a signed message is stored once; a forged one is refused and stores nothing', async () => {
  const calls = [];
  const h = makeHandler(env, async (u, o) => { calls.push([String(u), o]); return new Response('', { status: 201 }); });
  const body = JSON.stringify(payload);
  assert.equal((await h(post(body, 'sha256=deadbeef'))).status, 401);
  assert.equal((await h(post(body, ''))).status, 401);
  assert.equal(calls.length, 0);
  assert.equal((await h(post(body, good(body)))).status, 200);
  assert.equal(calls.length, 1);
  assert.match(calls[0][0], /wa_inbox\?on_conflict=wamid/);
  assert.match(calls[0][1].headers.Prefer, /ignore-duplicates/);
  assert.equal(JSON.parse(calls[0][1].body).length, 3);
});
test('if saving fails, Meta is told to retry', async () => {
  const h = makeHandler(env, async () => new Response('boom', { status: 500 }));
  const body = JSON.stringify(payload);
  assert.equal((await h(post(body, good(body)))).status, 500);
});
