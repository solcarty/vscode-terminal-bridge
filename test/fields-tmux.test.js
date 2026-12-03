// caller-set fields through a headless bridge, driven with the bundled CLI:
// set, list, clear, and fields surviving a bridge restart (the headless
// registry is a file, so a restart is a real metadata reload).
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const { requireTmux, startHeadless, killTmuxServer, wait } = require('./headless-helpers');

requireTmux();

const get = (port, p) => new Promise((resolve, reject) => {
  http.get(`http://127.0.0.1:${port}${p}`, r => {
    let b = ''; r.on('data', c => { b += c; });
    r.on('end', () => { try { resolve(JSON.parse(b)); } catch { resolve(null); } });
  }).on('error', reject);
});
function bridgectl(cwd, ...args) {
  return new Promise(resolve => {
    const env = { ...process.env };
    delete env.TERM_PROGRAM;
    delete env.VSCODE_BRIDGE_PORT;
    const child = spawn('bash', [path.join(process.env.HOME, '.vscode-terminal-bridge', 'bin', 'bridgectl.sh'), ...args], { cwd, env });
    let out = '';
    child.stdout.on('data', c => { out += c; });
    child.stderr.on('data', c => { out += c; });
    child.on('close', code => resolve({ code, out }));
  });
}

let fails = 0;
const check = (label, cond, got) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `  → ${JSON.stringify(got)}`}`);
  if (!cond) fails++;
};

(async () => {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(process.env.HOME, 'ws-fields-')));
  let bridge = await startHeadless({ folders: [folder] });
  const row = async n => (await get(bridge.port, '/list')).terminals.find(t => t.name === n);
  try {
    await bridgectl(folder, 'open', 'imp', folder, 'sleep 120');
    for (let i = 0; i < 50 && !(await row('imp')); i++) await wait(100);

    let t = await row('imp');
    check('a row that never set fields lists fields: null', t && t.fields === null && t.fieldsChangedAt === null, t);

    let r = await bridgectl(folder, 'fields', 'imp', 'done=45', 'total=120', 'eta=14:30');
    check('fields set exits 0', r.code === 0, r);
    r = await bridgectl(folder, 'list');
    t = JSON.parse(r.out).terminals.find(x => x.name === 'imp');
    check('bridgectl list shows them', t.fields && t.fields.done === '45' && t.fields.eta === '14:30' && !!t.fieldsChangedAt, t);

    r = await bridgectl(folder, 'fields', 'imp', 'done=46', 'eta=');
    t = await row('imp');
    check('a second call merges and removes', JSON.stringify(t.fields) === JSON.stringify({ done: '46', total: '120' }), t);

    const before = await row('imp');
    await bridge.stop();
    bridge = await startHeadless({ folders: [folder] });
    t = await row('imp');
    check('after a restart the fields are back unchanged',
      t && JSON.stringify(t.fields) === JSON.stringify(before.fields) && t.fieldsChangedAt === before.fieldsChangedAt, t);

    r = await bridgectl(folder, 'fields', 'imp', '--clear');
    t = await row('imp');
    check('fields --clear nulls them', r.code === 0 && t.fields === null, [r, t]);

    r = await bridgectl(folder, 'fields', 'ghost', 'done=1');
    check('an unknown terminal exits 1', r.code === 1, r);
    r = await bridgectl(folder, 'fields', 'imp', 'Done=1');
    check('a bad key exits 1', r.code === 1, r);
  } finally {
    await bridge.stop();
    killTmuxServer();
  }
  console.log(fails ? `\n${fails} FAILURE(S)` : '\nall green');
  process.exit(fails ? 1 : 0);
})();
