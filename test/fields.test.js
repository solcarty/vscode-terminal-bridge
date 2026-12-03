// caller-set fields on a terminal row (v0.40.0): set, merge across calls,
// remove one key with an empty value, clear=1, every cap answering 400, an
// unknown tab answering 404, fields surviving a reload, and /list returning
// fields: null for a row that never set any. Then the same through the CLI.
const h = require('./harness');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const KEY = 'terminalBridgeMetadata';
h.ext.activate(h.context);

const get = (port, p) => new Promise(res => {
  http.get(`http://127.0.0.1:${port}${p}`, r => {
    let b = ''; r.on('data', c => b += c); r.on('end', () => res({ code: r.statusCode, body: b }));
  });
});
const wait = ms => new Promise(r => setTimeout(r, ms));
const q = encodeURIComponent;

async function waitForPort(previous = null) {
  for (let i = 0; i < 100; i++) {
    try {
      const p = fs.readFileSync(h.portFile, 'utf8').trim();
      if (p && p !== previous) return p;
    } catch { /* not up yet */ }
    await wait(100);
  }
  return null;
}

(async () => {
  let port = await waitForPort();
  if (!port) { console.log('FAIL  bridge never wrote a port file'); process.exit(1); }

  let fails = 0;
  const check = (label, cond, got) => {
    console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `  → ${JSON.stringify(got)}`}`);
    if (!cond) fails++;
  };
  const list = async () => JSON.parse((await get(port, '/list')).body);
  const row = async n => (await list()).terminals.find(t => t.name === n);
  const call = async p => { const r = await get(port, p); return { code: r.code, ...JSON.parse(r.body) }; };

  await get(port, '/open-terminal?name=imp&cwd=/tmp/imp');
  await get(port, '/open-terminal?name=plain&cwd=/tmp/plain');
  await wait(50);

  // ── never set ────────────────────────────────────────────────────────────
  let r = await row('plain');
  check('a row that never set fields reports fields: null and fieldsChangedAt: null',
    r && 'fields' in r && r.fields === null && r.fieldsChangedAt === null, r);

  // ── set ──────────────────────────────────────────────────────────────────
  let j = await call('/set-fields?name=imp&done=45&total=120');
  check('set-fields returns ok, the name, the map and fieldsChangedAt',
    j.code === 200 && j.ok && j.name === 'imp' && j.fields.done === '45' && j.fields.total === '120' && !!j.fieldsChangedAt, j);
  r = await row('imp');
  check('/list returns the fields as strings, as written',
    r.fields && r.fields.done === '45' && r.fields.total === '120' && r.fieldsChangedAt === j.fieldsChangedAt, r);
  const firstChange = j.fieldsChangedAt;

  // ── merge ────────────────────────────────────────────────────────────────
  await wait(20);
  j = await call(`/set-fields?name=imp&eta=${q('14:30')}&done=46`);
  check('a second call merges: new key added, existing key updated, others kept',
    j.ok && JSON.stringify(j.fields) === JSON.stringify({ done: '46', total: '120', eta: '14:30' }), j);
  check('a change moves fieldsChangedAt', j.fieldsChangedAt !== firstChange, j);
  const secondChange = j.fieldsChangedAt;

  await wait(20);
  j = await call('/set-fields?name=imp&done=46');
  check('re-writing the same value leaves fieldsChangedAt alone', j.ok && j.fieldsChangedAt === secondChange, j);

  // ── remove one key ───────────────────────────────────────────────────────
  j = await call('/set-fields?name=imp&eta=');
  check('an empty value removes that key only',
    j.ok && !('eta' in j.fields) && j.fields.done === '46' && j.fields.total === '120', j);
  j = await call('/set-fields?name=imp&missing=');
  check('removing a key that is not there is not an error', j.ok && Object.keys(j.fields).length === 2, j);

  // ── stage and fields are independent ─────────────────────────────────────
  await call('/set-stage?name=imp&key=load&detail=batch%202');
  r = await row('imp');
  check('setting a stage leaves the fields alone', r.stage === 'load' && r.fields.done === '46', r);

  // ── caps → 400, nothing written ──────────────────────────────────────────
  const before = JSON.stringify((await row('imp')).fields);
  j = await call('/set-fields?name=imp&Done=1');
  check('a key starting with a capital → 400', j.code === 400 && j.ok === false, j);
  j = await call('/set-fields?name=imp&1x=1');
  check('a key starting with a digit → 400', j.code === 400, j);
  j = await call(`/set-fields?name=imp&${q('bad-key')}=1`);
  check('a key with a hyphen → 400', j.code === 400, j);
  j = await call(`/set-fields?name=imp&a${'b'.repeat(32)}=1`);
  check('a 33-character key → 400', j.code === 400, j);
  j = await call(`/set-fields?name=imp&a${'b'.repeat(31)}=1`);
  check('a 32-character key is accepted', j.code === 200 && j.ok, j);
  await call(`/set-fields?name=imp&a${'b'.repeat(31)}=`);
  j = await call(`/set-fields?name=imp&note=${'x'.repeat(257)}`);
  check('a 257-character value → 400', j.code === 400, j);
  j = await call(`/set-fields?name=imp&note=${q('é'.repeat(256))}`);
  check('a 256-character value is accepted (characters, not bytes)', j.code === 200 && j.fields.note.length === 256, j);
  await call('/set-fields?name=imp&note=');
  j = await call('/set-fields?name=imp&ok=1&Bad=2');
  check('one bad key fails the whole call', j.code === 400, j);
  check('…and writes nothing', JSON.stringify((await row('imp')).fields) === before, await row('imp'));

  const sixteen = Array.from({ length: 16 }, (_, i) => `k${i}=v`).join('&');
  j = await call(`/set-fields?name=plain&${sixteen}`);
  check('16 keys are accepted', j.code === 200 && Object.keys(j.fields).length === 16, j);
  j = await call('/set-fields?name=plain&k16=v');
  check('a 17th key → 400', j.code === 400, j);
  j = await call('/set-fields?name=plain&k16=v&k0=');
  check('a call that removes one and adds one stays at 16 and is accepted',
    j.code === 200 && Object.keys(j.fields).length === 16 && j.fields.k16 === 'v' && !('k0' in j.fields), j);

  j = await call('/set-fields?name=imp&name2=x&clear=0');
  check('clear=0 is not a field and not a clear', j.ok && j.fields.name2 === 'x' && j.fields.done === '46', j);
  await call('/set-fields?name=imp&name2=');

  // ── 404 and usage ────────────────────────────────────────────────────────
  j = await call('/set-fields?name=nope&done=1');
  check('unknown tab → 404', j.code === 404 && j.ok === false, j);
  j = await call('/set-fields?name=imp');
  check('no fields and no clear → 400', j.code === 400, j);
  j = await call('/set-fields?done=1');
  check('no name → 400', j.code === 400, j);

  // ── survives a reload ────────────────────────────────────────────────────
  const persisted = h.state.get(KEY).imp;
  check('fields are written to the persisted registry',
    persisted.fields && persisted.fields.done === '46' && typeof persisted.fieldsChangedAt === 'string', persisted);
  const preReload = await row('imp');
  // A reload is a deactivate and a fresh activate over the same workspaceState.
  h.ext.deactivate();
  fs.rmSync(h.portFile, { force: true });
  h.ext.activate(h.context);
  port = await waitForPort();
  if (!port) { console.log('FAIL  the reloaded bridge never wrote a port file'); process.exit(1); }
  r = await row('imp');
  check('after a reload /list returns the same fields and fieldsChangedAt',
    r && JSON.stringify(r.fields) === JSON.stringify(preReload.fields) && r.fieldsChangedAt === preReload.fieldsChangedAt, r);

  // ── clear ────────────────────────────────────────────────────────────────
  j = await call('/set-fields?name=imp&clear=1');
  r = await row('imp');
  check('clear=1 removes every field: fields is null again', j.ok && j.fields === null && r.fields === null, [j, r]);
  check('…and fieldsChangedAt records when', typeof r.fieldsChangedAt === 'string', r);
  j = await call('/set-fields?name=imp&clear=1&total=9');
  check('clear=1 with pairs replaces the map', j.ok && JSON.stringify(j.fields) === JSON.stringify({ total: '9' }), j);
  j = await call('/set-fields?name=imp&total=');
  check('removing the last key leaves fields null', j.ok && j.fields === null, j);

  // ── the CLI ──────────────────────────────────────────────────────────────
  // Spawned asynchronously: the bridge answers from this process's event loop.
  const cli = path.join(__dirname, '..', 'bin', 'bridgectl.sh');
  const env = { ...process.env, VSCODE_BRIDGE_PORT: port };
  delete env.TERM_PROGRAM;
  const run = (...args) => new Promise(resolve => {
    execFile('bash', [cli, ...args], { env }, (err, stdout, stderr) =>
      resolve({ code: err ? err.code : 0, out: stdout, err: stderr }));
  });

  let c = await run('fields', 'imp', 'done=45', 'total=120', `eta=${'14:30'}`);
  check('bridgectl fields sets fields, exit 0', c.code === 0 && JSON.parse(c.out).fields.eta === '14:30', c);
  c = await run('list');
  const listed = JSON.parse(c.out).terminals.find(t => t.name === 'imp');
  check('bridgectl list shows them', c.code === 0 && listed.fields.done === '45' && listed.fields.total === '120', listed);
  c = await run('fields', 'imp', 'msg=two words & a=sign');
  check('a value with spaces, & and = is sent intact', c.code === 0 && JSON.parse(c.out).fields.msg === 'two words & a=sign', c);
  c = await run('fields', 'imp', 'eta=');
  check('key= removes one key through the CLI', c.code === 0 && !('eta' in JSON.parse(c.out).fields), c);
  c = await run('fields', 'imp', 'Bad=1');
  check('a bad key → exit 1 with the bridge\'s refusal', c.code === 1 && JSON.parse(c.out).ok === false, c);
  c = await run('fields', 'ghost', 'done=1');
  check('an unknown tab → exit 1', c.code === 1, c);
  c = await run('fields', 'imp', '--clear');
  check('bridgectl fields --clear clears them', c.code === 0 && (await row('imp')).fields === null, c);
  c = await run('fields', 'imp');
  check('no pairs and no --clear → usage, exit 2', c.code === 2, c);
  c = await run('fields', 'imp', 'notapair');
  check('an argument without = → usage, exit 2', c.code === 2, c);

  console.log(fails ? `\n${fails} FAILURE(S)` : '\nall green');
  process.exit(fails ? 1 : 0);
})();
