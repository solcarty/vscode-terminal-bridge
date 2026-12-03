// #113 — Claude Code fires no TaskCreated for a `run_in_background` shell, so a
// worker that ended its turn on one (a pre-pr gate, a CI watch) read `stopped`,
// red on the factory page, while it was only waiting. At Stop the hook now
// counts its Claude process's live Bash-tool children and holds that many in
// the bg-task dimension; the next hook releases them.
//
// A fake `claude` (a script by that name, so ps reports it as `claude`) runs
// the hook as Claude Code does, with or without a background shell child.
const { spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

const SH = path.join(__dirname, '..', 'bin', 'vscode-bridge.sh');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bgshell-'));
const home = path.join(dir, 'home');
fs.mkdirSync(path.join(dir, 'shell-snapshots'), { recursive: true });
fs.writeFileSync(path.join(dir, 'shell-snapshots', 'snapshot-bash-1.sh'), ':\n');
const log = path.join(dir, 'bg.log');

// One hook call: bg-task ops go to the log, the pending count is read back from it.
const hookBody = state => `source ${JSON.stringify(SH)}
bridge_bg_task() { echo "$1" >> ${JSON.stringify(log)}; }
_bridge_pending_tasks() { local s e; s=$(grep -c '^start$' ${JSON.stringify(log)} 2>/dev/null); e=$(grep -c '^end$' ${JSON.stringify(log)} 2>/dev/null); echo $(( \${s:-0} - \${e:-0} )); }
_bridge_idle_needs_note() { return 1; }
bridge_status() { echo "STATE:$2"; }
bridge_hook_status ${state} --name=bgtab </dev/null`;

// The fake must really be named claude for ps: a copy of bash under that name
// runs the script (a shebang script reports its interpreter on some systems).
const claude = path.join(dir, 'claude');
fs.copyFileSync(fs.realpathSync(spawnSync('bash', ['-c', 'command -v bash'], { encoding: 'utf8' }).stdout.trim()), claude);
fs.chmodSync(claude, 0o755);
const script = path.join(dir, 'claude.sh');
fs.writeFileSync(script, `
# $1 = with|without a background shell, $2 = hook state
if [ "$1" = with ]; then
  bash -c "source ${path.join(dir, 'shell-snapshots', 'snapshot-bash-1.sh')} && sleep 20; pwd -P >/dev/null" &
  BG=$!
  sleep 0.3
fi
bash -c "$HOOK_BODY"
[ -n "\${BG:-}" ] && kill $BG 2>/dev/null
exit 0
`);

const run = (shell, state) => {
  const r = spawnSync(claude, [script, shell, state], {
    encoding: 'utf8', env: { ...process.env, HOME: home, HOOK_BODY: hookBody(state) },
  });
  const m = (r.stdout || '').match(/STATE:(\S+)/);
  return m ? m[1] : `<no decision: ${(r.stderr || '').trim()}>`;
};
const ops = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []);

let fails = 0;
const check = (label, cond, got) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `  → ${JSON.stringify(got)}`}`);
  if (!cond) fails++;
};

let got = run('without', 'idle');
check('Stop with no background shell is stopped', got === 'stopped', got);
check('…and touches no bg-task count', ops().length === 0, ops());

got = run('with', 'idle');
check('Stop with a background shell is waiting', got === 'waiting', got);
check('…and holds one bg-task', ops().join() === 'start', ops());

got = run('without', 'working');
check('the next hook releases what the Stop held', ops().join() === 'start,end', ops());
check('…and its own status is untouched', got === 'working', got);

got = run('without', 'working');
check('nothing is released twice', ops().join() === 'start,end', ops());

fs.rmSync(dir, { recursive: true, force: true });
if (fails) { console.error(`${fails} failed`); process.exit(1); }
