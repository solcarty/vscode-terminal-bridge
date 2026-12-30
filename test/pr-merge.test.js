// house.health#18271 — a green, reviewed PR merges without reading the issue it
// closes, which is often in a private repo the merge token cannot see. `merge:sol`
// holds nothing. `gh` is a fake; the script and jq are real.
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
    url: 'https://example.test/pr/1', labels: (process.env.LABELS || 'integrate:ready').split(',').map(name => ({ name })), mergeCommit: null });
} else if (cmd === 'pr merge') fs.writeFileSync(merged, '');
else if (cmd === 'issue view') {
  fs.writeFileSync(process.env.FAKE_DIR + '/issue-read', '');
  console.error("GraphQL: Could not resolve to a Repository with the name 'owner/tracker'.");
  process.exit(1);
} else if (a[0] === 'api' && a[1].includes('check-runs')) {
  for (const name of ['test', 'version'])
    out({ name, status: 'completed', conclusion: 'success', started_at: '2026-01-01T00:00:00Z' });
} else if (a[0] === 'api') out(process.env.REVIEW || 'success');
`, { mode: 0o755 });

const script = path.join(__dirname, '..', '.github', 'scripts', 'pr-merge.sh');
const run = (extra = {}) => {
  for (const f of ['merged', 'issue-read']) fs.rmSync(path.join(dir, f), { force: true });
  const r = spawnSync('bash', [script, '1'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE_DIR: dir, GH_REPO: 'owner/bridge', ...extra },
  });
  const has = f => fs.existsSync(path.join(dir, f));
  return { code: r.status, out: r.stdout, err: r.stderr, merged: has('merged'), issueRead: has('issue-read') };
};

let r = run();
check('a green, reviewed PR closing an issue in another repo merges', r.code === 0 && r.merged && r.out.startsWith('merged cafe123'), r);
check('the issue it closes is not read', !r.issueRead, r);
r = run({ LABELS: 'integrate:ready,merge:sol' });
check('merge:sol holds nothing', r.code === 0 && r.merged, r);
r = run({ REVIEW: 'failure' });
check('a failed review still blocks', r.code === 2 && !r.merged && r.out.startsWith('stopped review-open'), r);

process.exit(fails ? 1 : 0);
