// a consumer that sets fields against a bridge older than v0.40.0 gets
// exit 4 and {"reason":"unsupported-by-bridge"}: documented as ignorable.
// The fake bridge answers an unknown route the way a real old one does.
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

let fails = 0;
const check = (label, cond, got) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `  → ${JSON.stringify(got)}`}`);
  if (!cond) fails++;
};

const server = http.createServer((req, res) => {
  if (req.url.startsWith('/ping')) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}'); return; }
  res.writeHead(404); res.end('Not found');
});
server.listen(0, '127.0.0.1', () => {
  const port = server.address().port;
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'fields-cli-'));
  fs.writeFileSync(path.join(cwd, '.vscode-bridge-port'), String(port));
  const env = { ...process.env };
  delete env.VSCODE_BRIDGE_PORT;
  const cli = path.join(__dirname, '..', 'bin', 'bridgectl.sh');
  const run = (...args) => new Promise(resolve => {
    execFile('bash', [cli, ...args], { cwd, env }, (err, stdout, stderr) =>
      resolve({ code: err ? err.code : 0, out: stdout + stderr }));
  });
  (async () => {
    let r = await run('fields', 'x', 'done=1');
    check('an older bridge → exit 4', r.code === 4, r);
    check('…with the unsupported-by-bridge reason', r.out.includes('unsupported-by-bridge'), r);
    r = await run('fields', 'x', '--clear');
    check('--clear against an older bridge → exit 4 too', r.code === 4, r);
    server.close();
    fs.rmSync(cwd, { recursive: true, force: true });
    console.log(fails ? `\n${fails} FAILURE(S)` : '\nall green');
    process.exit(fails ? 1 : 0);
  })();
});
