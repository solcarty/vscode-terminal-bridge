// house.health#18271 — the merge:sol hold reads the issue a PR closes, which is
// often in another (private) repo. No hold merges, a hold stops, and a read
// that fails never merges. `gh` is a fake; the script and jq are real.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

let fails = 0;
const check = (label, cond, got) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `  → ${JSON.stringify(got)}`}`);
  if (!cond) fails++;
};

const dir = path.join(process.env.HOME, 'fake-gh');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'gh'), `#!/usr/bin/env node
const fs = require('fs');
const a = process.argv.slice(2), cmd = a[0] + ' ' + a[1], merged = process.env.FAKE_DIR + '/merged';
const out = v => console.log(typeof v === 'string' ? v : JSON.stringify(v));
if (cmd === 'pr view') {
  if (a.includes('state,mergeCommit')) out('cafe123');
  else out({ state: 'OPEN', isDraft: false, isCrossRepository: false, headRefOid: 'abc1234def',
    headRefName: 'issue-7-thing', baseRefName: 'main', body: 'Closes owner/tracker#7',
    url: 'https://example.test/pr/1', labels: [{ name: 'integrate:ready' }], mergeCommit: null });
} else if (cmd === 'pr merge') fs.writeFileSync(merged, '');
else if (cmd === 'issue view') {
  const repo = a[a.indexOf('-R') + 1];
  if (repo !== 'owner/tracker') {
    console.error('GraphQL: Could not resolve to an issue or pull request with the number of 7.');
    process.exit(1);
  }
  if (process.env.HOLD === 'unreadable') {
    console.error("GraphQL: Could not resolve to a Repository with the name 'owner/tracker'.");
    process.exit(1);
  }
  out({ labels: process.env.HOLD === 'held' ? [{ name: 'merge:sol' }] : [] });
} else if (a[0] === 'api' && a[1].includes('check-runs')) {
  for (const name of ['test', 'version'])
    out({ name, status: 'completed', conclusion: 'success', started_at: '2026-01-01T00:00:00Z' });
} else if (a[0] === 'api') out('none');
`, { mode: 0o755 });

const script = path.join(__dirname, '..', '.github', 'scripts', 'pr-merge.sh');
const run = hold => {
  fs.rmSync(path.join(dir, 'merged'), { force: true });
  const r = spawnSync('bash', [script, '1'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE_DIR: dir, HOLD: hold, GH_REPO: 'owner/bridge' },
  });
  return { code: r.status, out: r.stdout, err: r.stderr, merged: fs.existsSync(path.join(dir, 'merged')) };
};

let r = run('none');
check('a readable issue without merge:sol merges', r.code === 0 && r.merged && r.out.startsWith('merged cafe123'), r);
r = run('held');
check('merge:sol on the closed issue holds', r.code === 2 && !r.merged && r.out.startsWith('stopped held-for-sol'), r);
r = run('unreadable');
check('a failed hold read blocks the merge', r.code === 1 && !r.merged, r);
check('the failure shows what gh said', r.err.includes("Could not resolve to a Repository"), r.err);
check('the failure names the permission', r.err.includes('Issues: read'), r.err);

process.exit(fails ? 1 : 0);
