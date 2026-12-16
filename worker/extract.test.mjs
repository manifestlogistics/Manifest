import test from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler, cleanDoc, planNow, validContainer } from '../supabase/functions/extract-doc/index.ts';

const OWNER = '11111111-1111-1111-1111-111111111111', MEMBER = '22222222-2222-2222-2222-222222222222';
const env = { SUPABASE_URL: 'https://x.supabase.co', SB_SECRET_KEY: 'sb_secret_x', GEMINI_API_KEY: 'g', SITE_URL: 'https://s.app' };
const PDF = Buffer.from('%PDF-1.4 test').toString('base64');
function world({ uid = OWNER, billing = [], team = [], spend = { src: 'plan', used: 1, cap: 10 }, gem = [200] } = {}) {
  const calls = [];
  let gi = 0;
  const f = async (url, o = {}) => {
    url = String(url); calls.push([url, o]);
    const R = (b, s = 200) => new Response(JSON.stringify(b), { status: s });
    if (url.includes('/auth/v1/user')) return uid ? R({ id: uid }) : R({}, 401);
    if (url.includes('/rest/v1/billing')) return R(billing);
    if (url.includes('/rest/v1/team_members')) return R(team);
    if (url.includes('/rpc/spend')) return R(spend);
    if (url.includes('/rpc/unspend')) return R(null);
    if (url.includes('generativelanguage')) {
      const s = gem[Math.min(gi++, gem.length - 1)];
      return s === 200 ? R({ candidates: [{ content: { parts: [{ text: '{"type":"bill of lading","number":" MSKU 123 ","date":"2026-11-02","ref":"MF-1"}' }] } }] }) : R({}, s);
    }
    throw new Error('unexpected ' + url);
  };
  return { f, calls };
}
const req = (body, auth = 'Bearer tok') => new Request('https://x/functions/v1/extract-doc', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://s.app', ...(auth ? { authorization: auth } : {}) }, body: JSON.stringify(body) });
const run = async (w, body, auth) => { const h = makeHandler(env, w.f, () => Date.parse('2026-12-04T00:00:00Z'), async () => {}); const r = await h(req(body, auth)); return [r.status, await r.json()]; };

test('cleaning keeps only safe values', () => {
  assert.deepEqual(cleanDoc({ type: 'invoice', number: ' A  1 ', date: '2026-13-40', ref: 5 }), { type: 'Invoice', number: 'A 1', date: '', ref: '5', lastFreeDay: '', eta: '', portArrival: '', containers: [], containerUnclear: false, origin: '', dest: '', shipper: '' });
  assert.equal(cleanDoc({ type: 'arrival notice', last_free_day: '2026-12-15' }).lastFreeDay, '2026-12-15');
  assert.equal(cleanDoc({ type: 'weird thing' }).type, 'Other');
  assert.equal(cleanDoc(null).type, '');
  assert.equal(planNow({ plan: 'growth', paid: false, trial_ends: '2026-01-01T00:00:00Z' }, Date.parse('2026-12-04')), 'starter');
});
test('reads a PDF, counts one AI read, returns clean fields', async () => {
  const w = world({ billing: [{ plan: 'starter', paid: false, trial_ends: null }] });
  const [s, j] = await run(w, { mime: 'application/pdf', data: PDF });
  assert.equal(s, 200); assert.deepEqual([j.type, j.number, j.date, j.ref], ['Bill of Lading', 'MSKU 123', '2026-11-02', 'MF-1']);
  const sp = w.calls.find(c => c[0].includes('/rpc/spend')); const sb = JSON.parse(sp[1].body);
  assert.deepEqual([sb.o, sb.k, sb.cap, sb.m], [OWNER, 'ai', 10, '2026-12']);
  const g = w.calls.find(c => c[0].includes('generativelanguage')); assert.equal(g[1].headers['x-goog-api-key'], 'g');
});
test('needs a login, a supported file, and a reasonable size', async () => {
  assert.equal((await run(world({ uid: null }), { mime: 'application/pdf', data: PDF }))[0], 401);
  assert.equal((await run(world(), { mime: 'application/msword', data: PDF }))[0], 415);
  assert.equal((await run(world(), { mime: 'application/pdf', data: 'A'.repeat(9 * 1024 * 1024) }))[0], 413);
});
test('out of AI reads: refuses and calls no AI', async () => {
  const w = world({ spend: { src: 'none', used: 10, cap: 10 } });
  const [s, j] = await run(w, { mime: 'application/pdf', data: PDF });
  assert.equal(s, 402); assert.equal(j.limit, true); assert.ok(!w.calls.some(c => c[0].includes('generativelanguage')));
});
test('AI failure gives the read back; 503 is retried', async () => {
  let w = world({ gem: [500, 500, 500] });
  let [s] = await run(w, { mime: 'image/jpeg', data: PDF });
  assert.equal(s, 502); assert.ok(w.calls.some(c => c[0].includes('/rpc/unspend')));
  w = world({ gem: [503, 200] }); [s] = await run(w, { mime: 'image/jpeg', data: PDF });
  assert.equal(s, 200); assert.ok(!w.calls.some(c => c[0].includes('/rpc/unspend')));
});
test('team members may use the owner\'s reads, strangers and viewers may not', async () => {
  let w = world({ uid: MEMBER, team: [{ role: 'operator' }] });
  let [s] = await run(w, { owner: OWNER, mime: 'application/pdf', data: PDF }); assert.equal(s, 200);
  assert.equal(JSON.parse(w.calls.find(c => c[0].includes('/rpc/spend'))[1].body).o, OWNER);
  [s] = await run(world({ uid: MEMBER, team: [] }), { owner: OWNER, mime: 'application/pdf', data: PDF }); assert.equal(s, 403);
  [s] = await run(world({ uid: MEMBER, team: [{ role: 'viewer' }] }), { owner: OWNER, mime: 'application/pdf', data: PDF }); assert.equal(s, 403);
});

test('container numbers are checked with the ISO 6346 check digit, bad ones are dropped, never guessed', () => {
  assert.equal(validContainer('CSQU3054383'), 'CSQU3054383');
  assert.equal(validContainer('csqu 305438-3'), 'CSQU3054383');
  assert.equal(validContainer('MSCU1234567'), '');
  assert.equal(validContainer('CSQU305438'), '');
  assert.equal(validContainer('CSQX3054383'), '');
  assert.equal(validContainer(null), '');
  let d = cleanDoc({ type: 'Bill of Lading', container_numbers: ['CSQU3054383', 'csqu3054383', 'MSCU1234567'], port_of_loading: ' Singapore ', port_of_discharge: 'Karachi', shipper: 'Lakeview  Electronics Co.' });
  assert.deepEqual([d.containers, d.containerUnclear, d.origin, d.dest, d.shipper], [['CSQU3054383'], false, 'Singapore', 'Karachi', 'Lakeview Electronics Co.']);
  d = cleanDoc({ container_number: 'MSCU1234567' }); assert.deepEqual([d.containers, d.containerUnclear], [[], true]);
  assert.equal(cleanDoc({ container_numbers: 'CSQU3054383' }).containers[0], 'CSQU3054383');
});
