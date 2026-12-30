// The bridge itself: the registry, the HTTP server and every route, shared by
// both entry points (#77). extension.js runs it on VS Code terminals and
// headless.js runs it on tmux sessions; nothing in this file requires `vscode`,
// so the contract can't drift between the two.
//
// Everything that differs per backend goes through `host`, set by startBridge():
//
//   kind                      'vscode' | 'tmux', reported as `backend`
//   terminals                 live terminal objects, read synchronously
//   createTerminal(opts)      { name, cwd, color, icon } → terminal
//   whenShellReady(t, ms)     resolves to how the shell was seen ready:
//                             'shell-integration' | 'prompt' | 'timeout' | 'no-shell'
//   onDidCloseTerminal(cb)    a terminal went away
//   onShouldReindex(cb)       something worth a re-index happened
//   workspaceFolders()        absolute paths
//   workspaceName()           display name or null
//   getSetting(key, def)      a terminalBridge.* setting
//   addFolder(p, i, name)     → bool       removeFolder(p) → bool
//   onDidChangeWorkspaceFolders(cb)
//   pid                       the pid the presence entry is judged by
//   pingFields()              extra /ping fields
//   rowFields(name, t)        extra /list fields per row
//   capturePane?(t, lines)    the pane's visible text (tmux only)
//   repairIntervalMs?         re-check the discovery files this often (#83)
//
// A terminal keeps the shape of a vscode.Terminal: name, processId (a
// promise of the shell pid), sendText(text, addNewline), show(), dispose().
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { exec } = require('child_process');
const { promisify } = require('util');

const execAsync = promisify(exec);

// Reported on /ping and in the presence entry, so a window deferring to a
// headless bridge can tell when the two are different builds (#83).
const VERSION = (() => {
  try { return require('./package.json').version; } catch { return null; }
})();

let server;
let host = null;

// ---------------------------------------------------------------------------
// Bundled CLI distribution — write the version-matched bin/*.sh scripts to a
// fixed, repo-independent path on every activation so consuming repos call
// one canonical copy instead of vendoring their own. Bumping the extension
// version re-syncs every repo automatically; no per-repo copy-paste.
// ---------------------------------------------------------------------------

const CLI_INSTALL_DIR = path.join(require('os').homedir(), '.vscode-terminal-bridge', 'bin');

// User-level port file — the cwd-independent discovery path for callers that
// can't find a workspace `.vscode-bridge-port` by walking up from $PWD.
const PORT_FALLBACK_DIR = path.join(require('os').homedir(), '.vscode-terminal-bridge');
const PORT_FALLBACK_PATH = path.join(PORT_FALLBACK_DIR, 'port');

// Every workspace folder gets `.vscode-bridge-port`, the walk-up discovery
// path. Module level because a window that defers to a headless bridge (#77)
// writes the headless port into its own folders without serving anything.
//
// #91 — `stamps`, when given, records which file this caller wrote (inode and
// mtime in ns). The port is not an identity: a restarted headless bridge binds
// the same port as the instance it replaces, so "the file holds my port" can't
// tell the old instance's files from the new one's. Shutdown removes a file
// only while its stamp is still the one recorded here.
function stampOf(p) {
  try { const st = fs.statSync(p, { bigint: true }); return `${st.ino}:${st.mtimeNs}`; } catch { return null; }
}

function writePortFiles(folders, port, stamps) {
  const wrote = p => { if (stamps) { const st = stampOf(p); if (st) stamps.set(p, st); } };
  for (const folder of folders) {
    try {
      const p = path.join(folder, '.vscode-bridge-port');
      fs.writeFileSync(p, String(port), 'utf8');
      wrote(p);
    } catch { /* ignore read-only folders */ }
  }
  // User-level fallback, so callers whose cwd sits outside every workspace
  // folder (agent shells that cd'd to /tmp or a scratch dir, hooks with a
  // stripped environment) can still discover the port. Without this, the
  // shell helper's walk-up from $PWD is the only discovery path and it
  // concludes "no bridge" purely because of where the caller happens to
  // stand — see bin/vscode-bridge.sh's _bridge_active.
  try {
    fs.mkdirSync(PORT_FALLBACK_DIR, { recursive: true });
    fs.writeFileSync(PORT_FALLBACK_PATH, String(port), 'utf8');
    wrote(PORT_FALLBACK_PATH);
  } catch { /* non-fatal — workspace port files remain the primary path */ }
}

function writeBundledCli(context) {
  try {
    fs.mkdirSync(CLI_INSTALL_DIR, { recursive: true });
    for (const name of ['vscode-bridge.sh', 'bridgectl.sh', 'bridge-tail.sh', 'bridge-worker.js']) {
      const src = path.join(context.extensionPath, 'bin', name);
      const dest = path.join(CLI_INSTALL_DIR, name);
      fs.copyFileSync(src, dest);
      fs.chmodSync(dest, 0o755);
    }
  } catch (err) {
    console.error('[terminal-bridge] failed to write bundled CLI:', err.message);
  }
}

// POSIX single-quote a string for safe use as one shell argument.
function shQuote(str) {
  return `'${String(str).replace(/'/g, `'\\''`)}'`;
}

// Stable registry: creation key → terminal instance.
// Survives display name changes within a session.
const terminals = new Map();

// #6944 — names an /open-terminal has claimed but not yet finished recording:
// name → promise that settles when that open is done. `terminals` only learns a
// name after createTerminal, and an open can await (a node= round-trip) before
// that, so a second open in the gap used to create a second tab. It waits on
// the claim instead, then reuses whatever the first one made.
const pendingOpens = new Map();

// A ThemeIcon id: a codicon name, optionally animated. Anything else (an emoji,
// a `$(…)` string) is rendered by VS Code as literal `$(…)` text in the tab.
const CODICON_ID = /^[a-z0-9-]+(~spin)?$/;

// workspaceState key for persisted terminal metadata.
const METADATA_KEY = 'terminalBridgeMetadata';

// ---------------------------------------------------------------------------
// Canonical lifecycle status → codicon + color mapping.
// Lives here so every caller (hooks, skills, ad-hoc curls) gets a consistent
// look without copy-pasting the mapping.
// ---------------------------------------------------------------------------

const STATUS_MAP = {
  // ── Lifecycle ──────────────────────────────────────────────────────────────
  'working':     { codicon: 'loading~spin',   color: 'terminal.ansiCyan' },
  'needs-you':   { codicon: 'bell-dot',       color: 'terminal.ansiYellow' },
  'blocked':     { codicon: 'circle-slash',   color: 'terminal.ansiRed' },
  'waiting':     { codicon: 'watch',          color: 'terminal.ansiBlue' },
  'stopped':     { codicon: 'debug-stop',     color: 'terminal.ansiGreen' },
  // Deprecated alias of `needs-you` (#98), kept one release: a write of it is
  // stored as `needs-you`, and this entry only renders rows stored before.
  'needs-input': { codicon: 'bell-dot',       color: 'terminal.ansiYellow' },
  'idle':        { codicon: 'debug-pause',    color: 'terminal.ansiGreen' },
  // ── Blocking / error states ────────────────────────────────────────────────
  'permission':  { codicon: 'shield',         color: 'terminal.ansiBlue' },
  'error':       { codicon: 'error',          color: 'terminal.ansiRed' },
  // ── Background / parallel work ─────────────────────────────────────────────
  'compacting':  { codicon: 'archive',        color: 'terminal.ansiBlue' },
  'subagent':    { codicon: 'symbol-array',   color: 'terminal.ansiMagenta' },
  'bg-task':     { codicon: 'server-process', color: 'terminal.ansiBlue' },
  'task-done':   { codicon: 'check-all',      color: 'terminal.ansiGreen' },
  // ── Completion badges ──────────────────────────────────────────────────────
  'pr-open':     { codicon: 'pass-filled',    color: 'terminal.ansiGreen' },
  'merged':      { codicon: 'git-merge',      color: 'terminal.ansiMagenta' },
};

// ---------------------------------------------------------------------------
// Metadata helpers — keep workspaceState in sync with the in-memory map.
// Stored shape: { [name]: { cwd?, label?, baseLabel?, status?, color? } }
//   label         — full display label (the effective label with codicon prefix if any)
//   baseLabel     — the clean base label without a status codicon prefix
//   status        — last known status= value (null if none)
// ---------------------------------------------------------------------------

function loadMetadata(context) {
  return context.workspaceState.get(METADATA_KEY) || {};
}

// Every registry write goes through here, so the side panel refreshes on all of
// them — a new writer can't forget to notify it.
const metadataListeners = new Set();

function onDidWriteMetadata(listener) {
  metadataListeners.add(listener);
  return { dispose: () => metadataListeners.delete(listener) };
}

async function saveMetadata(context, meta) {
  await context.workspaceState.update(METADATA_KEY, meta);
  for (const listener of metadataListeners) {
    try { listener(); } catch { /* a listener must never fail a registry write */ }
  }
}

// Every metadata write is stamped here rather than at the call sites, so a new
// caller can't forget to and quietly produce an entry with no age.
//
// The distinction that matters: `updatedAt` moves on any write, but
// `statusChangedAt` moves only when the status VALUE changes. A PreToolUse
// hook firing `status=working` every few seconds must not keep resetting it,
// or "how long has this been working" — the question the field exists to
// answer — becomes unanswerable.
//
// `createdAt` is set only when the entry is genuinely new. An entry persisted
// before v0.18.0 keeps a null createdAt forever instead of being stamped with
// the time of its next write, which would be a fabrication: the terminal was
// created earlier, and "unknown" is the honest answer.
async function persistMetadata(context, name, update) {
  const meta = loadMetadata(context);
  if (update === null) {
    delete meta[name];
  } else {
    const prev  = meta[name];
    const isNew = prev === undefined;
    const now   = new Date().toISOString();
    const next  = { ...prev, ...update, updatedAt: now };

    if (isNew) next.createdAt = now;

    if ('status' in update && update.status !== canonicalStatus(prev?.status ?? null)) {
      next.statusChangedAt = now;
      // The source describes the CURRENT value only. A change of value drops it
      // (unless this write names one), so a later real prompt is never read
      // through a stale source.
      if (!('statusSource' in update)) next.statusSource = null;
    } else if ('statusSource' in update && prev?.statusSource === 'notification') {
      // Same value re-written: a pending prompt's source is never downgraded.
      next.statusSource = 'notification';
    }

    meta[name] = next;
  }
  await saveMetadata(context, meta);
}

// Record that we heard from the agent inside this terminal, independent of
// whether anything about its state changed.
//
// `status` is self-reported: it says what the agent last announced, not what's
// true now. A subagent spinning on no-op calls and a subagent making progress
// both report `working` forever, and there's no way to tell them apart from
// the outside. `live` doesn't help — it only asserts the VS Code terminal
// object exists, which stays true around a crashed or hung process.
//
// So this stamps on EVERY /rename-terminal call, including the idempotent
// no-ops that the hook plumbing generates during sustained work. Those repeat
// calls are precisely the liveness signal: a `working` terminal whose last
// heartbeat is 40 minutes old is wedged, not busy. Only the caller can say
// where that threshold sits, so the bridge reports the timestamp and never
// derives status from it — a build legitimately runs quiet for 20 minutes.
async function touchHeartbeat(context, name) {
  const meta = loadMetadata(context);
  if (!meta[name]) return;  // never conjure an entry for an untracked name
  meta[name] = { ...meta[name], lastHeartbeatAt: new Date().toISOString() };
  await saveMetadata(context, meta);
}

// Record that we injected text into this terminal (issue #39).
//
// /send-text's exit status says the text was WRITTEN, not that the agent read
// it — sendText queues in the terminal buffer, so a success is a delivery
// receipt, not an acknowledgment. The docs used to suggest confirming pickup
// by watching for a status transition, which doesn't survive contact: hooks
// fire on tool calls, so an agent that reasons before acting still reads
// `needs-input` well after your text landed, and a transition that does happen
// can't be attributed to your send rather than to the agent acting on its own.
//
// A timestamp makes acknowledgment a comparison the CALLER makes:
//
//   lastHeartbeatAt < lastSendAt   delivered, not yet picked up
//   lastHeartbeatAt > lastSendAt   picked up — the agent has acted since
//   lastSendAt === null            nothing was ever sent
//
// Deliberately NOT a status mutation. Optimistically flipping needs-input to
// working on send would be the bridge asserting a transition it hasn't
// observed, and it breaks exactly where it matters most: text injected at a
// permission dialog is consumed as an answer to that dialog, and if the answer
// doesn't unblock the agent the terminal is still waiting while the registry
// claims otherwise. Facts, not verdicts.
//
// `delivery` (v0.24.0+) records HOW the last write ended, because the three
// outcomes are not equally trustworthy and an orchestrator can only act on the
// difference if it's stored: see DELIVERY_* below.
async function touchLastSend(context, name, delivery = null) {
  const meta = loadMetadata(context);
  if (!meta[name]) return null;  // never conjure an entry for an untracked name
  const now = new Date().toISOString();
  meta[name] = { ...meta[name], lastSendAt: now, lastSendDelivery: delivery, lastSendDeliveredAt: null };
  await saveMetadata(context, meta);
  return now;
}

// Is the tracked process still there? `process.kill(pid, 0)` sends no signal —
// it just tests for existence (and our permission to signal it).
//
// Read this for what it is: the pid is the terminal's SHELL, not the agent
// running inside it. A crashed `claude` usually drops back to a live shell
// prompt, so pidAlive stays true — which is the whole reason lastHeartbeatAt
// exists. It's a cheap fact that catches the tab-is-gone case, not a
// process-supervision answer.
function isPidAlive(pid) {
  if (!pid) return null;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to someone else — still alive.
    return err.code === 'EPERM';
  }
}

// #4589 — pidAlive proves the SHELL is there, and by this file's own design
// that's never enough: a crashed agent leaves a live shell prompt behind, so
// a finished worker, a worker stuck on a question, and a bare dead-agent
// shell all read pidAlive:true. Every caller was reimplementing the same
// `pgrep -P <pid>` triage step by hand (and the batch skill got it wrong —
// see house.health#4589) to answer "is there actually an agent under this
// shell". Answer it once, here.
//
// The agent is not always the shell's direct child: on the headless hosts the
// tree is bash → bash → claude (house.health#18259), so descendants are searched
// to AGENT_DEPTH levels.
//
// Same fail-closed contract as isPidAlive: null means unknown, never dead,
// and the read is time-boxed so a hung ps can't block /list. Only meaningful
// for a pid already confirmed alive — callers pass null/false straight through
// rather than invoking this.
const AGENT_DEPTH = 3;

// One snapshot of every process, shared by all rows of a /list: ppid → children.
// null when unreadable.
async function processSnapshot() {
  try {
    // -ww: never clip a command. The buffer is for hosts with long argv.
    const { stdout } = await execAsync('ps -A -ww -o pid=,ppid=,command=',
      { timeout: 250, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024 });
    const pids = new Set();
    const children = new Map();
    for (const line of stdout.split('\n')) {
      const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
      if (!m) continue;
      const proc = { pid: Number(m[1]), command: m[3] };
      const ppid = Number(m[2]);
      pids.add(proc.pid);
      if (!children.has(ppid)) children.set(ppid, []);
      children.get(ppid).push(proc);
    }
    return { pids, children };
  } catch {
    // ps missing, timed out, or otherwise unreadable — unknown, not dead.
    return null;
  }
}

function hasAgentDescendant(snapshot, pid) {
  // A snapshot without the shell itself cannot say anything about its children.
  if (!snapshot || !snapshot.pids.has(pid)) return null;
  let level = [pid];
  for (let depth = 0; depth < AGENT_DEPTH && level.length; depth++) {
    const procs = level.flatMap(p => snapshot.children.get(p) || []);
    if (procs.some(p => /claude/i.test(p.command))) return true;
    level = procs.map(p => p.pid);
  }
  return false;
}

// ---------------------------------------------------------------------------
// Remote node registry — laptop-side config for offloading jobs to workers
// (bin/worker.js, running headless on e.g. a Mac Mini). Lives outside any
// workspace folder since it's a per-machine, not per-repo, credential store.
// ---------------------------------------------------------------------------

const NODES_REGISTRY_PATH = path.join(require('os').homedir(), '.vscode-terminal-bridge', 'nodes.json');

// ---------------------------------------------------------------------------
// Presence registry (#55) — one file per live window, so a main agent in one
// VS Code window can discover another window's bridge without either side
// knowing the other's port ahead of time. Replaces nothing: the legacy single
// `~/.vscode-terminal-bridge/port` file (PORT_FALLBACK_PATH above) is still
// written for existing callers — it just collapses to one value across every
// window (last activation wins), which is fine for "find *a* port" but can't
// answer "find window B's port from window A".
// ---------------------------------------------------------------------------
const BRIDGES_DIR = path.join(require('os').homedir(), '.vscode-terminal-bridge', 'bridges');

function loadNodeRegistry() {
  try {
    return JSON.parse(fs.readFileSync(NODES_REGISTRY_PATH, 'utf8'));
  } catch {
    return {};
  }
}

function postJson(host, port, urlPath, token, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({
      host, port, path: urlPath, method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
        'Authorization': `Bearer ${token}`,
      },
    }, res => {
      let resBody = '';
      res.on('data', chunk => { resBody += chunk; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(resBody) }); }
        catch { resolve({ status: res.statusCode, json: null }); }
      });
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

function getJson(host, port, urlPath, token) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host, port, path: urlPath, method: 'GET',
      headers: { 'Authorization': `Bearer ${token}` },
    }, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(body) }); }
        catch { resolve({ status: res.statusCode, json: null }); }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// Reattach proxy tabs for remote jobs still running on a worker node after a
// window reload — the remote analog of reindexTerminals()/sweepTerminals()
// above, since a remote job's ground truth lives on the worker, not in
// host.terminals.
// ---------------------------------------------------------------------------

async function reattachRemoteJobs(context) {
  const metadata = loadMetadata(context);
  const registry = loadNodeRegistry();
  let reattached = 0;

  for (const [name, meta] of Object.entries(metadata)) {
    if (!meta.node || !meta.jobId) continue;
    if (terminals.has(name)) continue; // already tracked this session

    const nodeCfg = registry[meta.node];
    if (!nodeCfg) continue; // node no longer configured — nothing we can do

    let stillRunning;
    try {
      const { json } = await getJson(
        nodeCfg.host, nodeCfg.port,
        `/job-status?id=${encodeURIComponent(meta.jobId)}&offset=0`,
        nodeCfg.token
      );
      stillRunning = !!(json && !json.done);
    } catch {
      // Worker unreachable right now — don't assume it's done; recreate the
      // tab so bridge-tail.sh's own polling can resolve the real state once
      // the worker is reachable again.
      stillRunning = true;
    }

    if (!stillRunning) {
      await persistMetadata(context, name, null);
      continue;
    }

    const terminal = host.createTerminal({ name, color: meta.color });
    terminal.show(true);
    terminal.sendText(`bash ${CLI_INSTALL_DIR}/bridge-tail.sh ${meta.node} ${meta.jobId}`);
    terminals.set(name, terminal);
    reattached++;
  }

  if (reattached > 0) {
    console.log(`[terminal-bridge] reattached ${reattached} remote job(s)`);
  }
  return reattached;
}

// ---------------------------------------------------------------------------
// Git worktree discovery
// ---------------------------------------------------------------------------

function normalizePath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

// #87 — the repo a directory belongs to, as its absolute common git dir
// (shared by the main checkout and every linked worktree, so it dedupes
// repos). null when the directory is not inside a git repo.
async function gitCommonDir(dir) {
  try {
    const { stdout } = await execAsync('git rev-parse --git-common-dir', { cwd: dir, timeout: 5000 });
    const out = stdout.trim();
    return out ? normalizePath(path.resolve(dir, out)) : null;
  } catch {
    return null;
  }
}

async function parseWorktrees(extraDirs = []) {
  // Returns Map<absolutePath, name> where name is the last path segment.
  // e.g. '/Users/…/worktrees/vscode-terminal-bridge/issue-11' → 'issue-11'
  //
  // #87 — the union over EVERY repo the bridge can see, not just the first
  // workspace folder's. Reading one repo made every terminal in another
  // repo's worktree look stale, and the startup sweep killed it. Candidates:
  // every workspace folder, the sibling repo of a `<repo>-worktrees` folder
  // (the headless layout, where that root is not itself a repo), and any
  // directory the caller passes (sweep passes every tracked cwd). Each is
  // resolved to its repo with `git rev-parse --git-common-dir` and every repo
  // is listed once. The extension host's process.cwd() isn't guaranteed to be
  // inside any repo, so nothing is resolved relative to it.
  const candidates = [];
  for (const folder of host.workspaceFolders()) {
    candidates.push(folder);
    const m = /^(.*)-worktrees\/?$/.exec(folder);
    if (m) candidates.push(m[1]);
  }
  candidates.push(...extraDirs);

  const repos = new Map();   // common dir → a directory inside that repo
  const seen = new Set();
  for (const dir of candidates) {
    if (!dir || seen.has(dir) || !fs.existsSync(dir)) continue;
    seen.add(dir);
    const common = await gitCommonDir(dir);
    if (common && !repos.has(common)) repos.set(common, dir);
  }

  const worktrees = new Map();
  for (const cwd of repos.values()) {
    try {
      const { stdout } = await execAsync('git worktree list --porcelain', { cwd, timeout: 5000 });
      for (const line of stdout.split('\n')) {
        if (line.startsWith('worktree ')) {
          const p = normalizePath(line.slice(9).trim());
          worktrees.set(p, p.split('/').pop());
        }
      }
    } catch { /* one unreadable repo doesn't hide the others */ }
  }
  return worktrees;
}

// ---------------------------------------------------------------------------
// Notes: let a worker publish a short handoff its orchestrator can read.
//
// The tractable subset of "read a terminal's output" (#32): most of what an
// orchestrator needs from a worker isn't the raw buffer, it's a handful of
// facts — am I done, what did I ship, what needs deciding, what did I touch.
// That doesn't require reading output at all, only the worker being able to
// publish it.
//
// Stored server-side in the registry next to `status`, never on the caller's
// disk, for the same reason `status` works that way: a worker may be running
// on another machine, where there is no shared filesystem with the
// orchestrating session.
//
// The bridge does NOT validate note contents — same principle as never
// deriving status from staleness. A note is a self-report, and one that reads
// like a report carries more authority than a status colour does; the README
// recommends a receipts format (pointers the orchestrator can independently
// check) rather than the bridge trying to police prose.
const MAX_NOTE_BYTES = 4096;

async function setNote(context, name, text) {
  const meta = loadMetadata(context);
  if (!meta[name]) return null;  // never conjure an entry for an untracked name

  // Truncate rather than reject: a handoff arriving clipped still carries the
  // state/shipped lines at its head, where the recommended format puts the
  // facts. Rejecting would lose the whole thing over a detail at the end.
  // Cut on a character boundary so the stored note stays valid UTF-8.
  const raw = String(text ?? '');
  let body = raw;
  let truncated = false;
  if (Buffer.byteLength(raw, 'utf8') > MAX_NOTE_BYTES) {
    const buf = Buffer.from(raw, 'utf8').subarray(0, MAX_NOTE_BYTES);
    body = buf.toString('utf8').replace(/\uFFFD$/, '');
    truncated = true;
  }

  const now = new Date().toISOString();
  meta[name] = {
    ...meta[name],
    note: body,
    noteUpdatedAt: now,
    noteTruncated: truncated,
    noteBytes: Buffer.byteLength(body, 'utf8'),
  };
  await saveMetadata(context, meta);
  return { noteUpdatedAt: now, truncated, bytes: meta[name].noteBytes };
}

async function clearNote(context, name) {
  const meta = loadMetadata(context);
  if (!meta[name]) return null;
  meta[name] = {
    ...meta[name],
    note: null, noteUpdatedAt: null, noteTruncated: false, noteBytes: 0,
  };
  await saveMetadata(context, meta);
  return { cleared: true };
}

// ---------------------------------------------------------------------------
// stage (v0.34.0+): a consumer-defined step label per terminal. The
// bridge ships no stages; the ordered list is config (`terminalBridge.stages`
// or the headless config file). A key that isn't in the list is still stored
// and shown, never rejected, so a consumer can run ahead of its config.
function normalizeStages(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const s of raw) {
    if (!s || typeof s.key !== 'string' || !s.key || seen.has(s.key)) continue;
    seen.add(s.key);
    const stage = { key: s.key, label: typeof s.label === 'string' && s.label ? s.label : s.key };
    if (typeof s.codicon === 'string' && /^[a-z0-9-]+(~spin)?$/.test(s.codicon)) stage.codicon = s.codicon;
    if (s.terminal === true) stage.terminal = true;
    // color: a theme color id (charts.orange, terminal.ansiRed); attention:
    // sort with the rows that need a person. Both must survive /list so a
    // window deferring to a headless bridge draws the same row.
    if (typeof s.color === 'string' && /^[A-Za-z0-9]+(\.[A-Za-z0-9-]+)*$/.test(s.color)) stage.color = s.color;
    if (s.attention === true) stage.attention = true;
    out.push(stage);
  }
  return out;
}

async function setStage(context, name, key, detail) {
  const meta = loadMetadata(context);
  if (!meta[name]) return null;  // never conjure an entry for an untracked name
  if (key === null) {
    await persistMetadata(context, name, { stage: null, stageDetail: null, stageChangedAt: null });
    return { stage: null, stageDetail: null, stageChangedAt: null };
  }
  const now = new Date().toISOString();
  // Like statusChangedAt: only a change of key moves the age; re-announcing
  // the same stage (or updating its detail) keeps "for <age>" honest.
  const changedAt = meta[name].stage === key && meta[name].stageChangedAt ? meta[name].stageChangedAt : now;
  const fields = { stage: key, stageDetail: detail || null, stageChangedAt: changedAt };
  await persistMetadata(context, name, fields);
  return fields;
}

// ---------------------------------------------------------------------------
// fields (v0.40.0+): a caller-owned key/value map per terminal. The bridge
// stores it and hands it back on /list and never reads a key: what `done` or
// `total` means is the consumer's business, the same rule as `stage`. Values
// are strings as written. The caps keep a row small, because /list is polled
// constantly and every row carries its map.
const MAX_FIELDS = 16;
const FIELD_KEY_RE = /^[a-z][A-Za-z0-9_]{0,31}$/;
const MAX_FIELD_VALUE_CHARS = 256;
// The route's own params, so never field keys.
const FIELD_RESERVED = new Set(['name', 'clear']);

// Validates one /set-fields call's key=value pairs. Returns an error string,
// or null when every pair is acceptable on its own (the key-count cap is
// checked after the merge, in setFields).
function fieldUpdateError(updates) {
  for (const [k, v] of updates) {
    if (FIELD_RESERVED.has(k)) return `"${k}" is reserved and cannot be a field key`;
    if (!FIELD_KEY_RE.test(k)) return `bad field key "${k.slice(0, 40)}": keys match ${FIELD_KEY_RE.source}`;
    if (Array.from(v).length > MAX_FIELD_VALUE_CHARS) return `value of "${k}" is over ${MAX_FIELD_VALUE_CHARS} characters`;
  }
  return null;
}

// Merges `updates` ([key, value] pairs, an empty value removing its key) into
// the row's fields; `clear` empties them first. Returns null for an unknown
// name, { error } when the result would break a cap (nothing is written), or
// the stored { fields, fieldsChangedAt }. An empty map is stored as null, the
// same as never set. fieldsChangedAt moves only when the map's contents change.
async function setFields(context, name, updates, clear) {
  const meta = loadMetadata(context);
  if (!meta[name]) return null;  // never conjure an entry for an untracked name
  const error = fieldUpdateError(updates);
  if (error) return { error };
  const prev = meta[name].fields && typeof meta[name].fields === 'object' ? meta[name].fields : {};
  const next = clear ? {} : { ...prev };
  for (const [k, v] of updates) {
    if (v === '') delete next[k];
    else next[k] = v;
  }
  const count = Object.keys(next).length;
  if (count > MAX_FIELDS) return { error: `a row holds at most ${MAX_FIELDS} fields; this would make ${count}` };
  const fields = count ? next : null;
  const prevKeys = Object.keys(prev);
  const same = prevKeys.length === count && prevKeys.every(k => next[k] === prev[k]);
  const fieldsChangedAt = same ? (meta[name].fieldsChangedAt ?? null) : new Date().toISOString();
  await persistMetadata(context, name, { fields, fieldsChangedAt });
  return { fields, fieldsChangedAt };
}

// ---------------------------------------------------------------------------
// prUrl (#50, v0.25.0+): data plumbing only. The bridge stores a URL a caller
// hands it and hands it back — no polling, no GitHub credentials, no CI
// knowledge inside the extension. Whoever wants to know if that PR merged,
// closed, or got force-pushed stays outside and checks; this is advisory.
// Idempotent by construction: persistMetadata is last-write-wins, same as
// every other field on the record, so a second /set-pr just overwrites.
async function setPrUrl(context, name, prUrl) {
  const meta = loadMetadata(context);
  if (!meta[name]) return null;  // never conjure an entry for an untracked name
  const now = new Date().toISOString();
  await persistMetadata(context, name, { prUrl, prSetAt: now });
  return { prUrl, prSetAt: now };
}

// ---------------------------------------------------------------------------
// Read-back: what the agent last SAID, pushed in by its own Stop hook (#32).
//
// The blocker on reading a terminal was never the wanting — it's that VS Code
// has no stable API for it. onDidWriteTerminalData is proposed-only, and the
// shell-integration APIs model discrete shell commands rather than a
// long-running TUI like a `claude` session.
//
// So this doesn't read the terminal at all: it reuses the hook plumbing that
// already populates `status`. Claude Code's Stop and SubagentStop hooks carry
// `last_assistant_message` in their payload, so the hook posts that text here
// and /output hands it back. The bridge stores an opaque string and never
// parses a transcript — deliberately, because transcript tailing would couple
// this extension to Claude Code's on-disk format, which is not ours and can
// change under us.
//
// What this cannot do, and #38's notes can't either: capture what the agent
// did rather than what it said. Both are self-reports. The difference is that
// a note is written for the orchestrator while this is the agent's own words
// verbatim, which is what catches the case where a worker's summary is wrong.
const MAX_OUTPUT_BYTES = 4096;
const MAX_OUTPUT_ENTRIES = 3;

function capText(raw, max) {
  const text = String(raw ?? '');
  if (Buffer.byteLength(text, 'utf8') <= max) return { text, truncated: false };
  // Cut on a character boundary so the stored text stays valid UTF-8. Keep the
  // TAIL, not the head: the conclusion of a message is the part an orchestrator
  // is asking about ("so, PR or split?"), where a note's facts sit at its head.
  const buf = Buffer.from(text, 'utf8').subarray(-max);
  return { text: buf.toString('utf8').replace(/^\uFFFD/, ''), truncated: true };
}

async function pushOutput(context, name, text) {
  const meta = loadMetadata(context);
  if (!meta[name]) return null;  // never conjure an entry for an untracked name

  const { text: body, truncated } = capText(text, MAX_OUTPUT_BYTES);
  if (!body.trim()) return { skipped: true };  // nothing said — not an error

  const now = new Date().toISOString();
  const entry = { at: now, text: body, truncated };
  const prev = Array.isArray(meta[name].outputs) ? meta[name].outputs : [];

  // Bounded ring, oldest evicted. An unbounded buffer is exactly what the
  // issue asks this NOT to be, and workspaceState is not a log store.
  const outputs = [...prev, entry].slice(-MAX_OUTPUT_ENTRIES);

  meta[name] = { ...meta[name], outputs, lastOutputAt: now };
  await saveMetadata(context, meta);
  return { lastOutputAt: now, truncated, bytes: Buffer.byteLength(body, 'utf8'), count: outputs.length };
}

// ---------------------------------------------------------------------------
// Background work is a SECOND dimension, not a status value (issue #40).
//
// `status` is a last-writer-wins scalar, but the things written into it aren't
// mutually exclusive. At least two independent dimensions were sharing it:
//
//   turn state           working / idle / needs-input   (PreToolUse, Notification, Stop)
//   outstanding bg work  bg-task / subagent             (TaskCreated, SubagentStart)
//
// An agent that starts a background task and then ends its turn writes
// `bg-task`, and `Notification`/`Stop` immediately overwrites it. Both writes
// are correct about their own dimension; collapsing them means the later one
// silently erases the earlier, and the tab reads `needs-input` — the one
// status that asserts a human is required — for exactly the interval the work
// is actually in flight.
//
// So the count lives in its own field. No precedence rules to get wrong, and
// the both-at-once case (genuinely blocked on a human WHILE a task runs) is
// representable, which no single scalar can express.
async function setBgTask(context, name, op) {
  const meta = loadMetadata(context);
  if (!meta[name]) return null;  // never conjure an entry for an untracked name

  const prev = Math.max(0, Number(meta[name].pendingTasks) || 0);
  let next;
  if (op === 'start')      next = prev + 1;
  else if (op === 'end')   next = Math.max(0, prev - 1);
  else if (op === 'clear') next = 0;
  else return null;

  const now = new Date().toISOString();
  const entry = { ...meta[name], pendingTasks: next };

  // bgTaskStartedAt marks when this terminal went from "nothing outstanding"
  // to "something outstanding" — the age a caller wants is the age of the
  // work, not of the most recent increment. Cleared when the count returns
  // to zero so a stale start time can't outlive the work it described.
  if (next > 0 && prev === 0) entry.bgTaskStartedAt = now;
  if (next === 0)             entry.bgTaskStartedAt = null;
  if (next !== prev)          entry.bgTaskChangedAt = now;

  meta[name] = entry;
  await saveMetadata(context, meta);
  return { pendingTasks: next, previous: prev, bgTaskStartedAt: entry.bgTaskStartedAt ?? null };
}

// Which STATUS_MAP key the tab should *render*. The data stays orthogonal —
// this is a display decision only, and /list reports both dimensions raw.
//
// A human being required outranks a machine being busy, so prompt and error
// states keep the tab. Below that, outstanding background work outranks the
// turn state, because "idle" on a terminal with a job in flight is the reading
// that sent an orchestrator to a tab that needed nothing.
const DISPLAY_PRIORITY_STATES = new Set(['needs-you', 'needs-input', 'blocked', 'permission', 'error']);

function displayStatusKey(meta = {}) {
  const status = meta.status ?? null;
  if (status && DISPLAY_PRIORITY_STATES.has(status)) return status;
  if ((Number(meta.pendingTasks) || 0) > 0) return 'bg-task';
  // `waiting` is written at Stop while work is outstanding, and nothing rewrites
  // it when the count drops to 0, so the display derives it: no work, no wait.
  if (status === 'waiting') return 'stopped';
  return status;
}

// ── Presentation is registry data, never the tab ────────────────────────────
// A terminal's title is the name it was created with, and the bridge never
// renames it. VS Code can only rename the ACTIVE terminal
// (`workbench.action.terminal.renameWithArg`), so every rename was
// show(target) → rename → restore, and with a dozen agents changing status at
// once a rename landed on whichever tab was active when it ran — tabs ended up
// wearing each other's titles. Nor can a terminal's icon or color be changed
// after creation: the `vscode.Terminal` an extension holds has no `iconPath`
// or `color` member, so assigning one reaches nothing (see README, "Tab
// titles, icons and colors are fixed at open").
//
// So rename and status write the registry — baseLabel, label, color — and
// /list reports them. `label` keeps its `$(<codicon>) <baseLabel>` shape so
// readers of /list see exactly what they did before.
async function recordPresentation(context, name, opts = {}) {
  const { baseLabelOverride, explicitColor, explicitLabel } = opts;
  const meta = loadMetadata(context)[name] ?? {};
  const key  = displayStatusKey(meta);
  const cfg  = (key && key !== 'none') ? (STATUS_MAP[key] ?? null) : null;

  const baseLabel = explicitLabel
    ?? baseLabelOverride
    ?? meta.baseLabel
    ?? meta.label
    ?? name;

  const label = explicitLabel
    ? explicitLabel                                   // legacy label= mode: caller owns the whole string
    : (cfg ? `$(${cfg.codicon}) ${baseLabel}` : baseLabel);

  const color = explicitColor ?? cfg?.color ?? undefined;

  if (label === meta.label && baseLabel === meta.baseLabel && color === meta.color) {
    return { label, baseLabel, color, displayStatus: key, noOp: true };
  }
  await persistMetadata(context, name, { label, baseLabel, color });
  return { label, baseLabel, color, displayStatus: key, noOp: false };
}

// ---------------------------------------------------------------------------
// Re-index: match open VS Code terminals back into the `terminals` Map.
// ---------------------------------------------------------------------------

async function reindexTerminals(context) {
  const metadata  = loadMetadata(context);       // name → { cwd, label, color, … }
  const worktrees = await parseWorktrees();       // path → name
  const open      = new Set(host.terminals);

  // Reverse map: cwd → every persisted name recorded at that cwd. A list, not a
  // single name: tabs opened at a repo root (feature loops, the main session)
  // share one cwd, and collapsing them to one entry made the pick arbitrary.
  const cwdToNames = new Map();
  for (const [name, m] of Object.entries(metadata)) {
    if (!m.cwd) continue;
    if (!cwdToNames.has(m.cwd)) cwdToNames.set(m.cwd, []);
    cwdToNames.get(m.cwd).push(name);
  }

  // #64 — a name is only fillable when nothing live holds it. Reindex runs on
  // every focus, every shell-integration event and before open/close/send, so
  // any new terminal at a tracked cwd (a VS Code task, a fresh shell) used to
  // take the name over from the tab that still owned it. Reindex exists to
  // recover a binding lost to a reload, never to replace one that works.
  const isBoundLive = name => {
    const t = terminals.get(name);
    return !!t && open.has(t);
  };

  let reindexed = 0;

  for (const terminal of host.terminals) {
    // Skip terminals already tracked in this session.
    if ([...terminals.values()].includes(terminal)) continue;

    let name = null;

    // Strategy A — terminal.name matches a persisted key directly.
    // (VS Code preserves creation names across reloads for non-renamed terminals.)
    if (metadata[terminal.name] && !isBoundLive(terminal.name)
        && !(await pidContradicts(metadata[terminal.name], terminal))) {
      name = terminal.name;
    }

    // Strategy B — shell-integration CWD lookup.
    const cwd = !name && terminal.shellIntegration?.cwd?.fsPath;
    if (cwd) {
      // Persisted metadata first (most precise), then git worktree basename.
      const persisted = cwdToNames.get(cwd) ?? [];
      if (persisted.length === 1) {
        const only = persisted[0];
        if (!isBoundLive(only) && !(await pidContradicts(metadata[only], terminal))) name = only;
      } else if (persisted.length > 1) {
        // Several names share this cwd, so the cwd alone is a guess. Bind only
        // when the terminal's own shell pid picks out exactly one of them.
        const pid = await resolvePid(terminal);
        const hits = pid ? persisted.filter(n => metadata[n].pid === pid && !isBoundLive(n)) : [];
        if (hits.length === 1) name = hits[0];
      } else {
        const wt = worktrees.get(normalizePath(cwd));
        if (wt && !isBoundLive(wt)) name = wt;
      }
    }

    if (name) {
      // The name's previous terminal, if any, is gone (isBoundLive said so), so
      // this replaces a dead binding, never a live one.
      terminals.set(name, terminal);
      reindexed++;
    }
  }

  if (reindexed > 0) {
    console.log(`[terminal-bridge] re-indexed ${reindexed} terminal(s)`);
  }
  return reindexed;
}

// Best-effort, time-boxed shell pid for a terminal. undefined when processId
// doesn't settle in time or the terminal was disposed mid-read (see #54).
async function resolvePid(terminal) {
  try {
    return await Promise.race([
      terminal.processId,
      new Promise(resolve => setTimeout(() => resolve(undefined), 250)),
    ]);
  } catch {
    return undefined;
  }
}

// #64 — true when the persisted row provably belongs to a different process:
// its recorded pid is still alive and is not this terminal's shell. A dead or
// missing recorded pid proves nothing (a full restart revives tabs under new
// pids, and #54 showed the recorded pid can be a transient child), so those
// fall through to the name/cwd match as before.
async function pidContradicts(meta, terminal) {
  if (!meta?.pid || isPidAlive(meta.pid) !== true) return false;
  const pid = await resolvePid(terminal);
  return !!pid && pid !== meta.pid;
}

// ---------------------------------------------------------------------------
// Sweep: dispose terminals whose worktree is gone, falling back to a PID kill
// when the terminal object itself can't be found (registry desync).
//
// #87 — fail closed per terminal. A row is swept only when ALL hold:
//   - no repo the bridge can see lists its cwd as a worktree,
//   - the cwd no longer exists on disk, and
//   - its process is confirmed dead (#90: alive or unknown is kept).
// Reading one repo's worktrees used to be the whole test, so every worker in
// another repo's worktree was swept on each bridge start. A directory that
// still exists is never swept: being unlisted proves nothing about whether
// someone is working in it.
//
// `dryRun` decides and logs, but closes nothing. The startup sweep is always a
// dry run, so a bridge restart is never what kills a worker.
// ---------------------------------------------------------------------------

async function terminalPid(terminal, fallback) {
  if (!terminal) return fallback;
  try {
    const pid = await Promise.race([
      Promise.resolve(terminal.processId),
      new Promise(resolve => setTimeout(() => resolve(undefined), 250)),
    ]);
    return pid || fallback;
  } catch {
    return fallback;
  }
}

async function sweepTerminals(context, { dryRun = false } = {}) {
  const metadata  = loadMetadata(context);
  const worktrees = await parseWorktrees(          // path → name
    Object.values(metadata).map(m => m.cwd).filter(Boolean));
  const closed = [];
  const tag = dryRun ? 'sweep (dry run)' : 'sweep';

  // Fail closed: an empty worktree map almost always means we couldn't
  // determine ground truth (no repo resolvable, git not found, etc.),
  // not that zero worktrees exist (see issue #22).
  if (worktrees.size === 0) {
    console.log(`[terminal-bridge] ${tag} skipped: could not determine live worktrees`);
    return closed;
  }

  for (const [name, meta] of Object.entries(metadata)) {
    if (!meta.cwd || worktrees.has(normalizePath(meta.cwd))) continue;
    if (fs.existsSync(meta.cwd)) continue;

    const terminal = terminals.get(name) ?? host.terminals.find(t => t.name === name);
    const pid = await terminalPid(terminal, meta.pid);
    // #90 — a live process is never a leftover, whatever its cwd. Only a
    // confirmed-dead pid is swept; an unresolvable one is unknown, not dead.
    const alive = isPidAlive(pid);
    if (alive !== false) {
      console.log(`[terminal-bridge] ${tag} kept ${name}: cwd ${meta.cwd} is gone, but pid ${pid ?? 'unknown'} ${
        alive ? 'is still alive' : 'could not be resolved'}`);
      continue;
    }

    console.log(`[terminal-bridge] ${tag} ${dryRun ? 'would close' : 'closing'} ${name}: cwd ${meta.cwd} no longer exists and no repo lists it`);
    closed.push(name);
    if (dryRun) continue;
    if (terminal) {
      terminal.dispose();
    } else if (meta.pid) {
      try { process.kill(meta.pid, 'SIGTERM'); } catch { /* already dead */ }
    }
    terminals.delete(name);
    await persistMetadata(context, name, null);
  }

  if (closed.length > 0) {
    console.log(`[terminal-bridge] ${dryRun ? 'sweep (dry run) would close' : 'swept'} ${closed.length} stale terminal(s): ${closed.join(', ')}`);
  }
  return closed;
}

// ---------------------------------------------------------------------------
// Close a terminal by name, falling back to a live-window name search and
// then a PID kill when the in-memory registry has desynced from reality.
//
// close is idempotent on the REGISTRY, not just on the terminal object
// (issue #41). The caller named a specific terminal and asked for it to be
// gone; if the VS Code object and the process have both already vanished, the
// registry row is the only part still observable, and leaving it behind means
// the row can never be removed by any targeted verb — `sweep` was the sole
// escape, and sweep takes no target (issue #22).
//
// So a missing terminal object is not "nothing to do", it's "reconcile". The
// outcome says which case we hit, because they mean different things to a
// caller: `closed` disposed something live, `row-removed` cleaned up after
// something that was already gone, `not-tracked` means there was never a row.
async function closeTerminalByName(context, name) {
  let terminal = terminals.get(name);
  if (!terminal) {
    await reindexTerminals(context);
    terminal = terminals.get(name) ?? host.terminals.find(t => t.name === name);
  }

  if (terminal) {
    terminal.dispose();
    terminals.delete(name);
    await persistMetadata(context, name, null);
    return { outcome: 'closed', method: 'dispose' };
  }

  // No live terminal object. Anything left is registry state — reconcile it.
  const meta = loadMetadata(context)[name];
  if (!meta) {
    terminals.delete(name);
    return { outcome: 'not-tracked', method: null };
  }

  // Fall back to killing by persisted PID when we still have one. A failure
  // here means the process is already dead, which is the same end state we
  // were asked for — so it drops through to the row removal below rather than
  // aborting.
  let method = 'registry';
  if (meta.pid) {
    try {
      process.kill(meta.pid, 'SIGTERM');
      method = 'pid-kill';
    } catch { /* already dead */ }
  }

  terminals.delete(name);
  await persistMetadata(context, name, null);
  return {
    outcome: method === 'pid-kill' ? 'closed' : 'row-removed',
    method,
  };
}

// ---------------------------------------------------------------------------
// Forget: drop a registry row and nothing else.
//
// The companion to close for the case where you know the process is gone and
// only want the bookkeeping cleared — never signals a PID, never disposes a
// terminal object. Safe to hand to an orchestrator in a way `sweep` is not,
// because it takes a target.
// ---------------------------------------------------------------------------

async function forgetTerminal(context, name) {
  const meta = loadMetadata(context)[name];
  const wasLive = terminals.has(name) || host.terminals.some(t => t.name === name);
  terminals.delete(name);
  if (!meta) return { outcome: 'not-tracked', wasLive };
  await persistMetadata(context, name, null);
  return { outcome: 'row-removed', wasLive };
}

// ---------------------------------------------------------------------------
// Send: inject text into a running tracked terminal.
//
// The counterpart to /open-terminal's startup `cmd`, for a session that's
// already running: deliver a message to the agent at its prompt without a
// close+reopen (which restarts the session and loses its context).
//
// Two things make this more than a bare sendText() call:
//
//   1. Newlines. sendText writes text as though typed, so in a TUI every
//      embedded \n acts as Enter — a three-paragraph message would submit
//      paragraph 1 as a complete turn and the rest as separate ones. We wrap
//      multi-line payloads in bracketed paste (ESC[200~ … ESC[201~) so the
//      receiving app takes them as one paste, then submit once. This is the
//      same mechanism that makes pasting multi-line text by hand work today.
//      Single-line payloads skip the wrapper entirely — nothing to protect
//      against, and no escape sequences to leak if the target doesn't honour
//      bracketed paste.
//
//   2. Prompt state. Text injected while the target is showing a permission
//      dialog or a numbered question is consumed as an answer to that menu,
//      not read as a message. We refuse when the last known status says the
//      terminal is waiting on input, unless force=1.
//
//   3. Submit timing (v0.24.0+, issue #48). A TUI collapses a large paste into
//      a `[Pasted text #N +M lines]` placeholder, and registering that
//      placeholder is asynchronous. An Enter written in the same tick races it
//      and — against a target that's mid-turn — gets discarded rather than
//      buffered, so the message parks in the input box forever and no amount
//      of waiting consumes it. We separate the submit from the paste by
//      SUBMIT_DELAY_MS (overridable per call) to let the placeholder land.
//
// What we still cannot do is OBSERVE the submit. VS Code exposes no read side
// for a terminal, so `submitted: true` only ever meant "an Enter was written"
// — and against the paste path that was a claim strong enough to be read as
// "the agent has it". So the outcome is reported as `delivery` instead, which
// distinguishes the reliable path from the racy one, and is persisted so
// /list can carry it. The honest reading of `submit-unverified` + a heartbeat
// older than lastSendAt is "possibly stranded" — /nudge-terminal is the fix.
// ---------------------------------------------------------------------------

// Statuses where injected text would be eaten by an interactive prompt rather
// than read as a message. Refused without force=1.
const PROMPT_STATES = new Set(['needs-you', 'permission']);

// #98 — `needs-input` is the old name of `needs-you`. Accepted on write for
// one release (removed in v0.38.0) and stored under the new name.
const STATUS_ALIASES = { 'needs-input': 'needs-you' };
const canonicalStatus = s => (s && STATUS_ALIASES[s]) || s;

// #68 — where a `needs-input` came from. Only a Notification hook means a
// prompt is on screen. `manual` (bridgectl status) and `stop-promotion` (a turn
// end with no handoff) are flags for the orchestrator, not prompts. Anything
// else, including a missing source (row from an older version), is refused:
// fail-safe, since injected text at a real menu is read as its answer.
const STATUS_SOURCES = new Set(['notification', 'manual', 'stop-promotion']);
const PROMPT_FREE_SOURCES = new Set(['manual', 'stop-promotion']);
function isPendingPrompt(meta) {
  const status = meta?.status ?? null;
  if (status === 'permission') return true;
  if (status === 'needs-you' || status === 'needs-input') return !PROMPT_FREE_SOURCES.has(meta.statusSource);
  return false;
}

const PASTE_START = '\x1b[200~';
const PASTE_END   = '\x1b[201~';

// #52 — how long to wait for a shell to report ready before writing the startup
// command blind. Only reached when shell integration never fires; when it does,
// the write happens immediately and this is cancelled.
//
// Was 1500ms, which demonstrably lost under load: five observed launches created
// the tab and never ran the command, always with other builds and terminals
// already running. A longer blind wait costs nothing in the common case and
// gives a loaded machine room to finish starting the shell.
const CMD_BLIND_FALLBACK_MS = Number(process.env.VSCODE_BRIDGE_CMD_FALLBACK_MS) || 5000;

// How long to wait between a bracketed paste and its submit keystroke. Long
// enough for a TUI to register the paste placeholder, short enough that a
// caller doesn't notice; overridable per call via submitDelayMs=.
const SUBMIT_DELAY_MS = 250;
const MAX_SUBMIT_DELAY_MS = 10000;

// Delivery outcomes, in descending order of how much a caller may trust them:
//   submitted         — text and Enter written back to back on the direct
//                       (single-line / literal / join) path. No placeholder,
//                       no race; the target consumes it as typed input.
//   submit-unverified — bracketed paste plus a delayed Enter. The Enter was
//                       written, but the bridge cannot see whether the input
//                       widget took it. This is the #48 failure mode's home.
//   staged            — submit=0. Text is in the box by request; nothing was
//                       submitted and nothing is expected to be.
//   nudge             — a bare Enter with no text (see /nudge-terminal).
const DELIVERY_SUBMITTED   = 'submitted';
const DELIVERY_UNVERIFIED  = 'submit-unverified';
const DELIVERY_STAGED      = 'staged';
const DELIVERY_NUDGE       = 'nudge';
//   inbox             — a whole message handed to a headless worker's inbox
//                       (#59). The wrapper wrote it to the agent's stdin as a
//                       structured message; there is no input box to strand in.
const DELIVERY_INBOX       = 'inbox';
//   delivered         — (#6561) a UserPromptSubmit hook fired for this tab after
//                       lastSendAt. The only delivery value the bridge has
//                       *observed*: every other one is a statement about what
//                       was written, this one is the agent starting a turn. It
//                       cannot tell your send from a person typing into the tab
//                       in the same window; either way a turn began after it.
const DELIVERY_DELIVERED   = 'delivered';
// Writes a prompt hook can promote. Staged text was never submitted, and an
// inbox message has no hooks (the worker wrapper reports from its event stream).
const PROMOTABLE_DELIVERIES = new Set([DELIVERY_SUBMITTED, DELIVERY_UNVERIFIED, DELIVERY_NUDGE]);

// A prompt was submitted in this tab (UserPromptSubmit). Moves the last send to
// `delivered` iff one is outstanding and the prompt is not older than it.
async function notePromptSubmitted(context, name) {
  const meta = loadMetadata(context);
  const row = meta[name];
  if (!row) return null;
  const now = new Date().toISOString();
  const promotes = row.lastSendAt && PROMOTABLE_DELIVERIES.has(row.lastSendDelivery)
    && now >= row.lastSendAt;
  meta[name] = {
    ...row,
    lastPromptAt: now,
    ...(promotes ? { lastSendDelivery: DELIVERY_DELIVERED, lastSendDeliveredAt: now } : {}),
  };
  await saveMetadata(context, meta);
  return { lastPromptAt: now, promoted: !!promotes };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Headless workers (#59)
//
// `bridgectl worker` runs an agent over stream-json inside a tracked terminal
// and owns an inbox at <cwd>/.bridge-worker/inbox.sock. A terminal whose cwd
// holds a live worker lock is headless: text goes to the inbox as a message,
// never typed into the tab — the wrapper doesn't read typed input, and it is
// the only writer to the agent's stdin.
//
// Detection reads the lock, not a registration call, so it holds even when
// the wrapper's reporting never reached the bridge. A lock whose pid is gone
// is stale and the terminal reads as an ordinary one again.
// ---------------------------------------------------------------------------
const net = require('net');
const WORKER_DIR = '.bridge-worker';
const WORKER_REQUEST_TIMEOUT_MS = 3000;

function readWorker(cwd) {
  if (!cwd) return null;
  try {
    const lock = JSON.parse(fs.readFileSync(path.join(cwd, WORKER_DIR, 'lock'), 'utf8'));
    if (isPidAlive(lock.pid) !== true || !lock.socket || !fs.existsSync(lock.socket)) return null;
    return lock;
  } catch {
    return null;
  }
}

// One newline-terminated JSON request, one JSON reply — the inbox protocol in
// bin/bridge-worker.js. Rejects on connect failure or timeout.
function workerRequest(socket, payload) {
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(socket);
    let buf = '';
    const timer = setTimeout(() => { conn.destroy(); reject(new Error('timed out')); }, WORKER_REQUEST_TIMEOUT_MS);
    conn.setEncoding('utf8');
    conn.on('connect', () => conn.write(`${JSON.stringify(payload)}\n`));
    conn.on('data', chunk => { buf += chunk; });
    conn.on('end', () => {
      clearTimeout(timer);
      try { resolve(JSON.parse(buf)); } catch { reject(new Error('malformed reply')); }
    });
    conn.on('error', err => { clearTimeout(timer); reject(err); });
  });
}

function workerFields(cwd) {
  const worker = readWorker(cwd);
  return {
    mode: worker ? 'headless' : 'terminal',
    workerPid: worker?.pid ?? null,
    sessionId: worker?.sessionId ?? null,
  };
}

// The inbox half of /send-text. No 409 on status: nothing typed can be read
// as an answer to a menu here. The one refusal left is the worker's own — a
// permission request it escalated and is still waiting on, which the caller
// should answer (/worker-permission) before piling more work behind it.
async function sendToWorkerInbox(context, name, worker, text, { submit, force, status }) {
  if (!submit) {
    return { ok: false, code: 400, name, status, mode: 'headless',
      error: 'submit=0 has no meaning for a headless worker: its inbox takes whole messages, there is no input box to stage into.' };
  }
  const payload = text.replace(/\n+$/, '');
  let reply;
  try {
    reply = await workerRequest(worker.socket, { op: 'send', text: payload, force });
  } catch (err) {
    // Not falling back to paste: the tab is running the wrapper, and typed
    // text would go nowhere while this response claimed it was delivered.
    return { ok: false, code: 503, name, status, mode: 'headless',
      error: `Headless worker inbox unreachable (${err.message})` };
  }
  if (!reply.ok) {
    return { ok: false, code: reply.code || 502, name, status, mode: 'headless', error: reply.reason,
      ...(reply.pending ? { pending: reply.pending } : {}) };
  }
  const lastSendAt = await touchLastSend(context, name, DELIVERY_INBOX);
  return {
    ok: true, name, status,
    submitted: true,
    delivery: DELIVERY_INBOX,
    mode: 'inbox',
    // true when the agent was mid-turn: the message waits in the agent's own
    // input queue and is read without interrupting the running tool.
    queued: !!reply.queued,
    bytes: Buffer.byteLength(payload, 'utf8'),
    lastSendAt,
  };
}

async function sendTextToTerminal(context, name, text, opts = {}) {
  const { submit = true, force = false, mode = 'auto', submitDelayMs } = opts;

  let terminal = terminals.get(name);
  if (!terminal || !host.terminals.includes(terminal)) {
    await reindexTerminals(context);
    terminal = terminals.get(name) ?? host.terminals.find(t => t.name === name);
  }
  // A terminal object that VS Code no longer lists has been disposed — the
  // registry is stale, and sending into it would silently go nowhere.
  if (!terminal || !host.terminals.includes(terminal)) {
    return { ok: false, code: 404, error: 'Terminal not found or not live', name };
  }

  const meta = loadMetadata(context)[name] ?? {};
  const status = meta.status ?? null;

  const worker = readWorker(meta.cwd);
  if (worker) return sendToWorkerInbox(context, name, worker, text, { submit, force, status });

  if (!force && isPendingPrompt(meta)) {
    return {
      ok: false, code: 409, name, status,
      error: `Terminal is at an interactive prompt (status=${status}); text would be read as an answer to it. Re-send with force=1 if that's intended.`,
    };
  }

  // Trailing newlines in the payload (every text file has one) would submit
  // before we do, so strip them and let `submit` be the only thing that sends.
  const payload = text.replace(/\n+$/, '');
  const multiline = payload.includes('\n');
  const usePaste = mode === 'paste' || (mode === 'auto' && multiline);

  let delivered;
  if (mode === 'join') {
    delivered = payload.replace(/\s*\n\s*/g, ' ');
    terminal.sendText(delivered, false);
  } else if (usePaste) {
    delivered = payload;
    terminal.sendText(PASTE_START + payload + PASTE_END, false);
  } else {
    delivered = payload;
    terminal.sendText(payload, false);
  }

  // Submit as a separate write so the newline lands outside the paste bracket —
  // inside it, it's just pasted content and never submits. On the paste path
  // the gap is also a real wait, not just a separate call: see #48 above.
  const delay = usePaste
    ? Math.min(MAX_SUBMIT_DELAY_MS, Math.max(0, Number(submitDelayMs ?? SUBMIT_DELAY_MS) || 0))
    : Math.min(MAX_SUBMIT_DELAY_MS, Math.max(0, Number(submitDelayMs ?? 0) || 0));
  if (submit) {
    if (delay > 0) await sleep(delay);
    terminal.sendText('', true);
  }

  const delivery = !submit ? DELIVERY_STAGED
    : usePaste ? DELIVERY_UNVERIFIED
    : DELIVERY_SUBMITTED;

  // Stamp only on an actual submit. Staged-but-unsent text (submit=0) hasn't
  // been delivered to the agent, so recording it as a send would manufacture
  // the exact false positive lastSendAt exists to remove — a caller would
  // compare a heartbeat against a send that never happened.
  const lastSendAt = submit ? await touchLastSend(context, name, delivery) : null;

  return {
    ok: true, name, status,
    // Kept for callers written against v0.17.0–v0.23.0, but read `delivery`:
    // this only ever meant "an Enter was written", which on the paste path is
    // not the same as "the input was consumed".
    submitted: submit,
    delivery,
    submitDelayMs: submit ? delay : null,
    mode: mode === 'join' ? 'join' : (usePaste ? 'paste' : 'literal'),
    bytes: Buffer.byteLength(delivered, 'utf8'),
    lastSendAt,
  };
}

// ---------------------------------------------------------------------------
// Nudge: a bare Enter into a tracked terminal, no text.
//
// The escape hatch for #48's stranded paste. When a caller sees
// lastSendDelivery=submit-unverified with a heartbeat older than lastSendAt,
// the message may be sitting in the input box needing one keystroke — and
// re-sending the text would duplicate it if the paste actually did land.
//
// Deliberately not automatic. A blind second Enter on a target that consumed
// the first one is an empty submit, which most TUIs ignore but none promise
// to; whether that risk is worth taking depends on what was sent, which is the
// caller's knowledge, not the bridge's. Refused at a prompt state like a send,
// for the same reason: Enter at a menu picks the highlighted option.
// ---------------------------------------------------------------------------
async function nudgeTerminal(context, name, opts = {}) {
  const { force = false } = opts;

  let terminal = terminals.get(name);
  if (!terminal || !host.terminals.includes(terminal)) {
    await reindexTerminals(context);
    terminal = terminals.get(name) ?? host.terminals.find(t => t.name === name);
  }
  if (!terminal || !host.terminals.includes(terminal)) {
    return { ok: false, code: 404, error: 'Terminal not found or not live', name };
  }

  const meta = loadMetadata(context)[name] ?? {};
  const status = meta.status ?? null;
  // Refused rather than reported as delivered: a headless worker has no input
  // box, so an Enter releases nothing, and inbox sends never strand.
  if (readWorker(meta.cwd)) {
    return { ok: false, code: 400, name, status, mode: 'headless',
      error: 'Headless worker: there is no input box to nudge. Inbox sends are delivered whole (delivery=inbox) and never strand.' };
  }
  if (!force && isPendingPrompt(meta)) {
    return {
      ok: false, code: 409, name, status,
      error: `Terminal is at an interactive prompt (status=${status}); a bare Enter would select whatever it has highlighted. Re-send with force=1 if that's intended.`,
    };
  }

  terminal.sendText('', true);
  const lastSendAt = await touchLastSend(context, name, DELIVERY_NUDGE);
  return { ok: true, name, status, delivery: DELIVERY_NUDGE, lastSendAt };
}

// ---------------------------------------------------------------------------
// Entry point: extension.js and headless.js both call startBridge()
// ---------------------------------------------------------------------------

// `context` supplies extensionPath (where bin/ is), subscriptions (disposed on
// stop) and workspaceState (the registry's store) — VS Code's own extension
// context, or headless.js's file-backed stand-in.
function startBridge(bridgeHost, context) {
  host = bridgeHost;

  // ── Sync the bundled CLI scripts to a fixed, version-matched path so every ──
  // ── consuming repo calls one canonical copy instead of vendoring its own. ───
  writeBundledCli(context);

  // ── Keep registry clean when the user closes a terminal manually ──────────
  // Only the name whose bound terminal IS the closed one is dropped. Closing an
  // untracked or foreign tab must never delete another name's row (#64: a task
  // terminal that had been mis-bound took a live loop's metadata with it).
  context.subscriptions.push(
    host.onDidCloseTerminal(async closed => {
      for (const [key, t] of terminals) {
        if (t === closed) {
          terminals.delete(key);
          await persistMetadata(context, key, null);
          break;
        }
      }
    })
  );

  // ── Re-index when the host says it's worth it (window focus, shell ────────
  // ── integration activating, a session appearing). ─────────────────────────
  context.subscriptions.push(host.onShouldReindex(() => reindexTerminals(context)));

  // ── Attempt re-index immediately (name-based matches) and after a short ──
  // ── delay so shell integration has time to become available. ─────────────
  reindexTerminals(context);
  const deferred = setTimeout(() => reindexTerminals(context), 2000);
  context.subscriptions.push({ dispose: () => clearTimeout(deferred) });

  // ── Sweep stale terminals left over from a crash/restart before anyone ───
  // ── notices (e.g. extension host restart under resource pressure). ───────
  // #87 — a dry run only: it logs what a sweep would close and closes nothing.
  // A restart must never be what kills a worker; only an explicit /sweep does.
  setTimeout(() => sweepTerminals(context, { dryRun: true }), 2500);

  // ── Reattach proxy tabs for remote jobs still running on a worker node ───
  // ── (ground truth lives on the worker, so this can't run as part of the ──
  // ── local reindex above). ─────────────────────────────────────────────────
  setTimeout(() => reattachRemoteJobs(context), 2500);

  // ── HTTP server ───────────────────────────────────────────────────────────
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');

    if (req.method === 'POST' && url.pathname === '/api/status') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        let payload;
        try {
          payload = JSON.parse(body);
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Invalid JSON' }));
          return;
        }

        // `repo` names the repo root a status line belongs to. Without it this fanned out
        // to every workspace folder, so in a multi-root workspace one project's CI status was
        // appended to `.sdo/pipeline-state.json` in unrelated sibling repos — including ones
        // the caller does not own. Match it when given; fall back to the first folder, and
        // never write to all of them.
        const { repo, ...rest } = payload;
        const entry = JSON.stringify({ ...rest, ts: new Date().toISOString() });
        const allFolders = host.workspaceFolders();
        const norm = (p) => path.resolve(p).replace(/\/+$/, '');
        const matched = repo ? allFolders.filter((f) => norm(f) === norm(repo)) : [];
        const folders = matched.length ? matched : allFolders.slice(0, 1);
        // #57 — `.sdo` was a hardcoded private consumer's directory name. Now a
        // setting (`terminalBridge.pipelineStateDir`, default unchanged) so
        // nothing breaks today and other consumers aren't stuck writing into a
        // directory named after someone else's project.
        const pipelineStateDir = host.getSetting('pipelineStateDir', '.sdo');
        const written = [];
        for (const folder of folders) {
          try {
            const stateDir = path.join(folder, pipelineStateDir);
            if (!fs.existsSync(stateDir)) fs.mkdirSync(stateDir, { recursive: true });
            fs.appendFileSync(path.join(stateDir, 'pipeline-state.json'), entry + '\n', 'utf8');
            written.push(folder);
          } catch { /* ignore read-only folders */ }
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, written }));
      });
      return;
    }

    if (url.pathname === '/open-terminal') {
      const cwd     = url.searchParams.get('cwd')   || undefined;
      const name    = url.searchParams.get('name')  || undefined;
      let cmd       = url.searchParams.get('cmd')   || undefined;
      const colorId = url.searchParams.get('color') || undefined;
      const iconParam = url.searchParams.get('icon') || undefined;
      // #6944 — only a codicon id becomes the tab's icon. Anything else is
      // dropped and reported back as iconIgnored, never shown as `$(…)` text.
      const iconId      = iconParam && CODICON_ID.test(iconParam) ? iconParam : undefined;
      const iconIgnored = iconParam && !iconId ? iconParam : undefined;
      // focus=1 steals keyboard focus (old default); omit or focus=0 to preserve focus.
      const stealFocus = url.searchParams.get('focus') === '1';
      // node= offloads cmd to a worker (bin/worker.js) registered in
      // ~/.vscode-terminal-bridge/nodes.json instead of running it locally.
      const node    = url.searchParams.get('node') || undefined;
      const ref     = url.searchParams.get('ref')  || undefined;
      // cmdFile= carries a long/quote-heavy command out of band: the caller
      // writes it to disk and we `bash` the file directly, instead of the
      // command surviving shell-quoting at the call site, URL-encoding, AND
      // re-parsing by the terminal's shell as a single inline string.
      const cmdFile = url.searchParams.get('cmdFile') || undefined;
      if (cmdFile && !cmd) {
        cmd = `bash ${shQuote(cmdFile)}`;
      }

      // effectiveCmd is what actually runs in the local terminal tab — either
      // cmd itself (local job) or a tail script proxying a remote job's
      // status/log back into this tab (remote job).
      let effectiveCmd = cmd;
      let jobId;

      // #6944 — claim the name before anything that can await (the node=
      // round-trip below) and before createTerminal. A second open for a name
      // another open is still creating waits here, then falls into the #53
      // reuse check below and gets that terminal back with reused: true. The
      // claim is released when this response closes, whichever path ends it;
      // if the first open failed and made nothing, the waiter creates.
      if (name) {
        while (pendingOpens.has(name)) await pendingOpens.get(name);
        let release;
        const claim = new Promise(r => { release = r; });
        pendingOpens.set(name, claim);
        res.once('close', () => {
          if (pendingOpens.get(name) === claim) pendingOpens.delete(name);
          release();
        });
      }

      // #53 — open is idempotent by name. A client that times out (curl gave up
      // at ~2s while the server went on to create the tab) retries, and an
      // unconditional createTerminal then leaves TWO tabs against ONE registry
      // row: the first is an orphan `list` cannot see, `close` cannot target and
      // `sweep` will not reap. Worse, if the timed-out attempt also ran the
      // command, the retry produces two agents on one worktree branch.
      //
      // So if the name is already tracked AND its terminal is still present in
      // the window, hand back the existing one and run nothing further.
      if (name && terminals.has(name)) {
        const existing = terminals.get(name);
        if (host.terminals.includes(existing)) {
          existing.show(!stealFocus);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: true, name, cwd, cmd, color: colorId, icon: iconId, node, jobId,
            ...(iconIgnored ? { iconIgnored } : {}),
            reused: true,
            // The command is NOT re-run against a reused tab: an agent may
            // already be working in it, and relaunching over the top is the
            // destructive shape this guard exists to prevent.
            delivery: effectiveCmd ? 'skipped-reused' : 'none',
          }));
          return;
        }
        // Tracked but the terminal is gone — a stale row. Fall through and
        // create, which is the existing reuse-the-name behaviour.
        //
        // #6944 — this check runs before the node= block, not after it: a
        // reused open runs nothing further, and that includes not starting a
        // second remote job whose tail no tab would ever show.
        terminals.delete(name);
      }

      if (node) {
        const nodeCfg = loadNodeRegistry()[node];
        if (!nodeCfg) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: `Unknown node "${node}" — check ~/.vscode-terminal-bridge/nodes.json` }));
          return;
        }
        if (!cmd) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'cmd is required when node= is set' }));
          return;
        }

        jobId = `${name || 'job'}-${Date.now()}`;
        try {
          const { status, json } = await postJson(nodeCfg.host, nodeCfg.port, '/run-job', nodeCfg.token, { jobId, cmd, ref });
          if (status !== 200 || !json || !json.ok) {
            res.writeHead(502, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: `Failed to start job on node "${node}"`, detail: json }));
            return;
          }
        } catch (err) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: `Could not reach node "${node}": ${err.message}` }));
          return;
        }

        effectiveCmd = `bash ${CLI_INSTALL_DIR}/bridge-tail.sh ${node} ${jobId}`;
      }

      const terminal = host.createTerminal({ cwd, name, color: colorId, icon: iconId });
      // preserveFocus=true by default so spawning a terminal never yanks the
      // cursor out of the editor. Pass focus=1 to explicitly steal focus.
      terminal.show(!stealFocus);

      // Send CLAUDE_TAB_NAME + cmd only after the shell is ready so .zshrc
      // has sourced PATH entries (e.g. claude). Use shell integration event
      // when available; fall back to a 1500ms timeout.
      const sendDeferred = () => {
        if (name) terminal.sendText(`export CLAUDE_TAB_NAME=${JSON.stringify(name)}`);
        // Inject orchestrator env vars so status hooks work inside the terminal.
        //
        // #57 — these were HH_ORCHESTRATOR_ID / HH_BRIDGE_STATUS_URL, named after
        // house.health, one private consumer, even though every hook and script
        // that talks to the bridge reads them. Renamed to the VSCODE_BRIDGE_
        // prefix this extension already uses for VSCODE_BRIDGE_PORT below.
        //
        // Expand/contract: this release sets BOTH names so nothing downstream
        // breaks before it migrates. The HH_ names are deprecated and will be
        // dropped in a future release once known callers (agent-workflows,
        // house.health) have moved to the new names — see CLAUDE.md.
        terminal.sendText(`export VSCODE_BRIDGE_ORCHESTRATOR_ID=${JSON.stringify(name || '')}`);
        terminal.sendText(`export VSCODE_BRIDGE_STATUS_URL="http://127.0.0.1:${activePort}/api/status"`);
        terminal.sendText(`export HH_ORCHESTRATOR_ID=${JSON.stringify(name || '')}`);
        terminal.sendText(`export HH_BRIDGE_STATUS_URL="http://127.0.0.1:${activePort}/api/status"`);
        // Pin this terminal (and any subshells it spawns) to the exact port of
        // the window that created it. When the same multi-root workspace is
        // open in several windows, .vscode-bridge-port gets overwritten by
        // whichever window activated last — this env var, inherited down the
        // process tree, lets bridge scripts skip that shared, racy file.
        terminal.sendText(`export VSCODE_BRIDGE_PORT=${activePort}`);
        if (effectiveCmd) terminal.sendText(effectiveCmd);
      };
      // #52 — open used to answer ok:true before sendDeferred had even been
      // attempted, so a caller could not tell a launch that ran its command from
      // one that left a bare shell. The tab is healthy by every field list
      // exposes (live, pidAlive) because the shell really is running; only the
      // command is missing, and an unattended agent that never launched is
      // silently stranded.
      //
      // Delivery is now recorded on the terminal record as it happens, and
      // surfaced by /list as cmdDelivery/cmdDeliveredAt:
      //
      //   shell-integration  the shell reported ready, then we wrote. Confirmed.
      //   prompt             (tmux) the pane drew a prompt, then we wrote.
      //   timeout            the ready signal never came; written blind after
      //                      the fallback. This is the #52 shape — the write
      //                      happened, whether the shell consumed it is unknown.
      //   none               nothing to send.
      //
      // open still answers immediately rather than waiting for delivery: the
      // blind fallback is longer than the 2s client timeout that caused #53, so
      // blocking on it would trade one bug for the other. Callers that need
      // certainty poll /list.
      // #6561 — `timeout` says the ready signal never came; `no-shell` says
      // that AND no process id ever resolved, i.e. there is no evidence a shell
      // exists at all. The command was still written, to nothing.
      let shellPid = null;
      terminal.processId.then(pid => { if (pid) shellPid = pid; }, () => {});
      const noteDelivery = (how) => {
        if (how === 'timeout' && !shellPid) how = 'no-shell';
        // Only onto this terminal's own row: one that closed while its shell
        // was starting has no row left, and must not get one back.
        if (name && terminals.get(name) === terminal) persistMetadata(context, name, {
          cmdDelivery: how, cmdDeliveredAt: new Date().toISOString(),
        });
      };
      if (name || effectiveCmd) {
        host.whenShellReady(terminal, CMD_BLIND_FALLBACK_MS).then(how => {
          sendDeferred();
          noteDelivery(effectiveCmd ? how : 'none');
        });
      }

      if (name) {
        terminals.set(name, terminal);
        await persistMetadata(context, name, {
          cwd, label: name, baseLabel: name, color: colorId,
          ...(node ? { node, jobId } : {}),
          // Reset the lifecycle stamps explicitly: this is a new terminal even
          // when it reuses the name of one that was never cleanly closed, and
          // inheriting the old entry's createdAt would date it to a session
          // that's gone.
          createdAt: new Date().toISOString(),
          statusChangedAt: null,
          lastHeartbeatAt: null,
        });
        // Persist the real shell PID as an OS-level fallback for cleanup —
        // independent of VS Code's own (sometimes-stale) terminal bookkeeping.
        // Same guard as noteDelivery: a pid that resolves after the row was
        // closed or forgotten must not write the row back.
        terminal.processId.then(pid => {
          if (pid && terminals.get(name) === terminal) persistMetadata(context, name, { pid });
        });
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true, name, cwd, cmd, color: colorId, icon: iconId, node, jobId,
        ...(iconIgnored ? { iconIgnored } : {}),
        reused: false,
        // Not a claim that the command ran — see noteDelivery above. Poll
        // /list's cmdDelivery for the outcome.
        delivery: effectiveCmd ? 'pending' : 'none',
      }));

    } else if (url.pathname === '/rename-terminal') {
      // Records a terminal's label and status in the registry. The tab itself
      // is never touched: its title, icon and color are what /open-terminal
      // created it with (see recordPresentation).
      //
      // Modes:
      //   status=<key>  — Stores the status, and a label prefixed with its
      //                   canonical codicon plus its canonical color.
      //                   Idempotent: repeated calls with the same status are
      //                   no-ops if the label and color are already stored.
      //   quiet=1       — Stores status and/or color only; label is not changed.
      //   label=        — Full label override (legacy). Required unless quiet=1
      //                   or status= is provided.
      //   icon=         — Accepted and echoed for compatibility; has no effect.
      const name    = url.searchParams.get('name');
      const label   = url.searchParams.get('label') || undefined;
      const colorId = url.searchParams.get('color') || undefined;
      const iconId  = url.searchParams.get('icon')  || undefined;
      const quiet   = url.searchParams.get('quiet') === '1';
      // status= is present in the query string but may be empty string → treat as undefined
      const srcRaw  = url.searchParams.get('source');
      const statusSource = STATUS_SOURCES.has(srcRaw) ? srcRaw : null;
      const statusRaw = url.searchParams.has('status') ? url.searchParams.get('status') : undefined;
      const status  = canonicalStatus(statusRaw || undefined);  // coerce empty string to undefined

      const terminal = name && terminals.get(name);

      if (!terminal) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Terminal not found', name }));
        return;
      }

      // Stamp liveness before any of the paths below can return early — the
      // idempotent no-op return is the most common one during sustained work,
      // and skipping it there would leave a busy agent looking silent.
      await touchHeartbeat(context, name);

      // Validation: need at least one of label, quiet, or status
      if (!quiet && status === undefined && !label) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Provide label=, status=, or quiet=1' }));
        return;
      }

      // ── Route the background-work dimension out of `status` (issue #40) ────
      // Existing hook wiring sends these as status values, and that wiring is
      // in users' settings.json — so the routing happens here rather than
      // demanding everyone rewrite their hooks. `bg-task` always counts up.
      // `task-done` only counts down when something is actually outstanding:
      // it doubles as a manual completion badge on a tab with no pending work,
      // and silently swallowing that would be a regression.
      const bgMetaBefore  = loadMetadata(context)[name] ?? {};
      const pendingBefore = Math.max(0, Number(bgMetaBefore.pendingTasks) || 0);
      const bgOp =
        status === 'bg-task'                          ? 'start'
        : (status === 'task-done' && pendingBefore > 0) ? 'end'
        : null;

      if (bgOp) {
        const bg = await setBgTask(context, name, bgOp);
        const shown = await recordPresentation(context, name, {
          baseLabelOverride: label,
          explicitColor: colorId,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true, name,
          label: shown.label, baseLabel: shown.baseLabel,
          icon: iconId, color: shown.color,
          // The turn state is deliberately untouched — this call carried
          // information about a different dimension.
          status: bgMetaBefore.status ?? null,
          displayStatus: shown.displayStatus,
          bgTask: (bg?.pendingTasks ?? 0) > 0,
          pendingTasks: bg?.pendingTasks ?? pendingBefore,
          noOp: shown.noOp,
          // Kept for response-shape compatibility: there is no tab write left
          // to skip, so the registry write is the whole of "applied".
          applied: true,
        }));
        return;
      }

      // ── Quiet mode ──────────────────────────────────────────────────────────
      // Records status and color, leaves the stored label alone. Neither mode
      // touches the tab any more; quiet= survives for callers that pass it.
      if (quiet) {
        if (status !== undefined) {
          await persistMetadata(context, name, { status: status === 'none' ? null : status, ...(statusSource ? { statusSource } : {}) });
        }
        const quietMeta = loadMetadata(context)[name] ?? {};
        const quietCfg  = (() => {
          const key = displayStatusKey(quietMeta);
          return (key && key !== 'none') ? (STATUS_MAP[key] ?? null) : null;
        })();
        const resolvedColor = colorId ?? quietCfg?.color ?? undefined;

        if (resolvedColor) await persistMetadata(context, name, { color: resolvedColor });

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true, name, label: null, icon: iconId,
          color: resolvedColor, status: status ?? null, quiet: true,
        }));
        return;
      }

      // ── Normal (label-updating) mode ────────────────────────────────────────
      // Persist the turn state first, then derive the label from the registry —
      // it's a function of BOTH dimensions (see displayStatusKey), so it has to
      // read the stored state rather than just this call's.
      if (status !== undefined) {
        await persistMetadata(context, name, { status: status === 'none' ? null : status, ...(statusSource ? { statusSource } : {}) });
      }

      const shown = await recordPresentation(context, name, {
        // status= mode derives the base label from the param or persisted
        // state; legacy label= mode (no status=) means the caller owns the
        // whole string.
        baseLabelOverride: status !== undefined ? label : undefined,
        explicitLabel:     status === undefined ? label : undefined,
        explicitColor:     colorId,
      });

      const after = loadMetadata(context)[name] ?? {};

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true, name,
        label: shown.label, baseLabel: shown.baseLabel,
        icon: iconId, color: shown.color,
        status: status ?? null,
        displayStatus: shown.displayStatus,
        bgTask: (Number(after.pendingTasks) || 0) > 0,
        pendingTasks: Math.max(0, Number(after.pendingTasks) || 0),
        ...(shown.noOp ? { noOp: true } : {}),
        // Always true now — kept so the response shape is unchanged.
        applied: true,
      }));

    } else if (url.pathname === '/set-note' || url.pathname === '/clear-note') {
      // Worker → orchestrator handoff. Parameter shape mirrors /send-text:
      //   text=      inline note
      //   textFile=  path whose CONTENTS become the note
      const name = url.searchParams.get('name');
      if (!name) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'name param required' }));
        return;
      }

      if (url.pathname === '/clear-note') {
        const cleared = await clearNote(context, name);
        if (!cleared) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Terminal not found', name }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, name, cleared: true, noteUpdatedAt: null }));
        return;
      }

      const noteFile = url.searchParams.get('textFile') || undefined;
      let text = url.searchParams.get('text');
      if (noteFile) {
        try {
          text = fs.readFileSync(noteFile, 'utf8');
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: `Could not read textFile: ${err.message}`, textFile: noteFile }));
          return;
        }
      }
      if (text === null || text === undefined || text === '') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Provide text= or textFile= (use /clear-note to remove a note)' }));
        return;
      }

      const stored = await setNote(context, name, text);
      if (!stored) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Terminal not found', name }));
        return;
      }

      // Publishing a note is the agent reporting in, so it counts as liveness.
      await touchHeartbeat(context, name);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true, name,
        noteUpdatedAt: stored.noteUpdatedAt,
        bytes: stored.bytes,
        truncated: stored.truncated,
        maxBytes: MAX_NOTE_BYTES,
      }));

    } else if (url.pathname === '/note') {
      // The read half. Deliberately NOT part of /list: an orchestrator polls
      // /list constantly, and inlining N note bodies would make every triage
      // pass expensive. /list carries noteUpdatedAt; bodies are fetched only
      // for the entries that have something new.
      const name = url.searchParams.get('name');
      if (!name) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'name param required' }));
        return;
      }
      const meta = loadMetadata(context)[name];
      if (!meta) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Terminal not found', name }));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true, name,
        note: meta.note ?? null,
        noteUpdatedAt: meta.noteUpdatedAt ?? null,
        pendingTasks: Math.max(0, Number(meta.pendingTasks) || 0),
        truncated: meta.noteTruncated ?? false,
        bytes: meta.noteBytes ?? 0,
      }));

    } else if (url.pathname === '/set-stage') {
      // v0.34.0+ — key=<stage> [detail=<text>] sets it, clear=1 clears it.
      const name = url.searchParams.get('name');
      const key = url.searchParams.get('key');
      const clear = url.searchParams.get('clear') === '1';
      if (!name || (!clear && !key)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'name and key (or clear=1) params required' }));
        return;
      }
      const stored = await setStage(context, name, clear ? null : key, url.searchParams.get('detail'));
      if (!stored) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Terminal not found', name }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, name, ...stored }));

    } else if (url.pathname === '/set-fields') {
      // v0.40.0+ — every param but name/clear is a field: <key>=<value> sets
      // it, <key>= removes it, clear=1 empties the map first. Merges, so
      // separate writers can each own their keys.
      const name = url.searchParams.get('name');
      const clear = url.searchParams.get('clear') === '1';
      const updates = [...url.searchParams].filter(([k]) => k !== 'name' && k !== 'clear');
      if (!name || (!clear && updates.length === 0)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'name and at least one key=value (or clear=1) params required' }));
        return;
      }
      const stored = await setFields(context, name, updates, clear);
      if (!stored) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Terminal not found', name }));
        return;
      }
      if (stored.error) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: stored.error, name }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, name, ...stored }));

    } else if (url.pathname === '/set-pr') {
      // #50 (v0.25.0+) — data plumbing only. Whoever polls the PR's actual
      // state (merged/closed/force-pushed) stays outside the bridge; this
      // just stores the last url a caller told it about.
      const name = url.searchParams.get('name');
      const prUrl = url.searchParams.get('url');
      if (!name) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'name param required' }));
        return;
      }
      if (!prUrl) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'url param required' }));
        return;
      }

      const stored = await setPrUrl(context, name, prUrl);
      if (!stored) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Terminal not found', name }));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true, name,
        prUrl: stored.prUrl,
        prSetAt: stored.prSetAt,
      }));

    } else if (url.pathname === '/set-output' || url.pathname === '/clear-output') {
      // Write path for read-back. Called by a Stop/SubagentStop hook with the
      // turn's final assistant text; same parameter shape as /send-text and
      // /set-note.
      const name = url.searchParams.get('name');
      if (!name) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'name param required' }));
        return;
      }

      if (url.pathname === '/clear-output') {
        const meta = loadMetadata(context);
        if (!meta[name]) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Terminal not found', name }));
          return;
        }
        meta[name] = { ...meta[name], outputs: [], lastOutputAt: null };
        await saveMetadata(context, meta);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, name, cleared: true, lastOutputAt: null }));
        return;
      }

      const outFile = url.searchParams.get('textFile') || undefined;
      let text = url.searchParams.get('text');
      if (outFile) {
        try {
          text = fs.readFileSync(outFile, 'utf8');
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: `Could not read textFile: ${err.message}`, textFile: outFile }));
          return;
        }
      }

      // An empty payload is a turn that said nothing, not a failure — a hook
      // firing on every Stop must not start erroring on quiet turns.
      const pushed = await pushOutput(context, name, text ?? '');
      if (!pushed) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Terminal not found', name }));
        return;
      }
      if (pushed.skipped) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, name, stored: false, reason: 'empty' }));
        return;
      }

      await touchHeartbeat(context, name);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true, name, stored: true,
        lastOutputAt: pushed.lastOutputAt,
        bytes: pushed.bytes, truncated: pushed.truncated,
        count: pushed.count, maxBytes: MAX_OUTPUT_BYTES, maxEntries: MAX_OUTPUT_ENTRIES,
      }));

    } else if (url.pathname === '/output') {
      // Read path. Bounded by construction: at most MAX_OUTPUT_ENTRIES are
      // kept, and n= asks for fewer. Like /note, bodies live here rather than
      // in /list so a triage poll stays cheap.
      const name = url.searchParams.get('name');
      if (!name) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'name param required' }));
        return;
      }
      const meta = loadMetadata(context)[name];
      if (!meta) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Terminal not found', name }));
        return;
      }

      // #77 — pane=1 reads what the terminal is showing right now, which only
      // a backend that can see its terminals offers (tmux's capture-pane). VS
      // Code has no read side, so there it's a 501, never an empty success.
      if (url.searchParams.get('pane') === '1') {
        const terminal = terminals.get(name);
        if (typeof host.capturePane !== 'function') {
          res.writeHead(501, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, name, backend: host.kind, error: 'pane=1 needs a backend that can read its terminals (headless/tmux)' }));
          return;
        }
        if (!terminal || !host.terminals.includes(terminal)) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, name, error: 'Terminal not found or not live' }));
          return;
        }
        const linesRaw = parseInt(url.searchParams.get('lines') ?? '50', 10);
        const lines = Number.isFinite(linesRaw) ? Math.min(Math.max(linesRaw, 1), 2000) : 50;
        let pane;
        try {
          pane = await host.capturePane(terminal, lines);
        } catch (err) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, name, error: `capture-pane failed: ${err.message}` }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, name, lines, pane }));
        return;
      }

      const nRaw = parseInt(url.searchParams.get('n') ?? '1', 10);
      const n = Number.isFinite(nRaw) ? Math.min(Math.max(nRaw, 1), MAX_OUTPUT_ENTRIES) : 1;
      const all = Array.isArray(meta.outputs) ? meta.outputs : [];

      // A terminal with nothing to report returns an empty list, not an error:
      // "hasn't said anything yet" is a normal state, and a hook that was
      // never wired should read as silence rather than as a failure.
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true, name,
        outputs: all.slice(-n),
        lastOutputAt: meta.lastOutputAt ?? null,
        available: all.length,
        maxEntries: MAX_OUTPUT_ENTRIES,
      }));

    } else if (url.pathname === '/bg-task') {
      // The explicit write path for the background-work dimension, for hooks
      // that can say what they mean rather than borrowing a status value.
      //
      //   op=start   something is now outstanding (TaskCreated, a spawned job)
      //   op=end     one outstanding thing finished (TaskCompleted)
      //   op=clear   reset the count to zero
      //
      // Never touches `status`. A terminal can be blocked on a human AND have
      // work in flight; that pair is the reason these are separate fields.
      const name = url.searchParams.get('name');
      const op   = url.searchParams.get('op') || 'start';

      if (!name) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'name param required' }));
        return;
      }
      if (!['start', 'end', 'clear'].includes(op)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: `Unknown op "${op}" — use start|end|clear` }));
        return;
      }

      const bg = await setBgTask(context, name, op);
      if (!bg) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Terminal not found', name }));
        return;
      }

      // Same liveness signal as /rename-terminal: this is the agent reporting
      // in, so it counts as a heartbeat.
      await touchHeartbeat(context, name);

      const terminal = terminals.get(name);
      let shown = null;
      if (terminal) shown = await recordPresentation(context, name);

      const meta = loadMetadata(context)[name] ?? {};
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true, name, op,
        pendingTasks: bg.pendingTasks,
        bgTask: bg.pendingTasks > 0,
        bgTaskStartedAt: bg.bgTaskStartedAt,
        status: meta.status ?? null,
        displayStatus: shown ? shown.displayStatus : displayStatusKey(meta),
        label: shown ? shown.label : null,
        ...(shown ? { applied: true } : {}),
      }));

    } else if (url.pathname === '/close-terminal') {
      const name = url.searchParams.get('name');
      if (!name) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'name param required' }));
        return;
      }

      const { outcome, method } = await closeTerminalByName(context, name);

      // not-tracked is a 404 because there was nothing here to act on — but
      // `row-removed` is a 200: the caller asked for the terminal to be gone
      // and it is, even though the process had already exited (issue #41).
      if (outcome === 'not-tracked') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Terminal not found', outcome, name }));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, name, outcome, method }));

    } else if (url.pathname === '/forget-terminal') {
      // Registry-only removal — see forgetTerminal(). Deliberately targeted,
      // unlike /sweep, so clearing one stale row never risks live tabs.
      const name = url.searchParams.get('name');
      if (!name) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'name param required' }));
        return;
      }

      const { outcome, wasLive } = await forgetTerminal(context, name);

      if (outcome === 'not-tracked') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Terminal not found', outcome, name }));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, name, outcome, wasLive }));

    } else if (url.pathname === '/send-text') {
      // Inject text into an already-running tracked terminal — see
      // sendTextToTerminal() above for the newline / prompt-state handling.
      //
      //   text=      inline payload (fine for short nudges)
      //   textFile=  path to a file whose CONTENTS are injected. Note this is
      //              NOT /open-terminal's cmdFile=, which turns into
      //              `bash <file>` — running a script is meaningless against a
      //              live TUI. Use this for anything long, multi-line, or
      //              quote-heavy, and for payloads that would blow the URL
      //              length limit inline.
      //   submit=0   stage the text without sending a newline
      //   force=1    send even when the terminal is at an interactive prompt
      //   mode=      auto (default) | paste | literal | join
      //   submitDelayMs= ms to wait between a paste and its Enter (#48);
      //              defaults to 250 on the paste path, 0 otherwise
      const name     = url.searchParams.get('name');
      const textFile = url.searchParams.get('textFile') || undefined;
      let text       = url.searchParams.get('text');

      if (!name) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'name param required' }));
        return;
      }
      if (textFile) {
        try {
          text = fs.readFileSync(textFile, 'utf8');
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: `Could not read textFile: ${err.message}`, textFile }));
          return;
        }
      }
      if (text === null || text === undefined || text === '') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Provide text= or textFile=' }));
        return;
      }

      const modeParam = url.searchParams.get('mode') || 'auto';
      if (!['auto', 'paste', 'literal', 'join'].includes(modeParam)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: `Unknown mode "${modeParam}" — use auto|paste|literal|join` }));
        return;
      }

      const delayParam = url.searchParams.get('submitDelayMs');
      if (delayParam !== null && !/^\d+$/.test(delayParam)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'submitDelayMs must be a non-negative integer (ms)' }));
        return;
      }

      const result = await sendTextToTerminal(context, name, text, {
        submit: url.searchParams.get('submit') !== '0',
        force:  url.searchParams.get('force') === '1',
        mode:   modeParam,
        submitDelayMs: delayParam === null ? undefined : Number(delayParam),
      });

      const { code, ...body } = result;
      res.writeHead(result.ok ? 200 : code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));

    } else if (url.pathname === '/nudge-terminal') {
      // A bare Enter into a tracked terminal — the recovery path for a paste
      // that never got submitted (#48). See nudgeTerminal() for why this is a
      // separate, caller-initiated verb rather than an automatic retry.
      const name = url.searchParams.get('name');
      if (!name) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'name param required' }));
        return;
      }

      const result = await nudgeTerminal(context, name, {
        force: url.searchParams.get('force') === '1',
      });

      const { code, ...body } = result;
      res.writeHead(result.ok ? 200 : code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));

    } else if (url.pathname === '/prompt-submitted') {
      // #6561 — a UserPromptSubmit hook fired in this tab. Stamps lastPromptAt
      // and, when a send is waiting on it, moves lastSendDelivery to delivered.
      const name = url.searchParams.get('name');
      if (!name) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'name param required' }));
        return;
      }
      const r = await notePromptSubmitted(context, name);
      if (!r) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Terminal not found', name }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, name, ...r }));

    } else if (url.pathname === '/heartbeat') {
      // #59 — liveness with no other side effect. A headless worker stamps it
      // from its agent's event stream: a silent stream is a wedged agent, and
      // unlike /rename-terminal this writes no label or status.
      const name = url.searchParams.get('name');
      if (!name) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'name param required' }));
        return;
      }
      if (!loadMetadata(context)[name]) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Terminal not found', name }));
        return;
      }
      await touchHeartbeat(context, name);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, name, lastHeartbeatAt: loadMetadata(context)[name].lastHeartbeatAt }));

    } else if (url.pathname === '/worker-permission') {
      // #59 — the answer side of a headless worker's escalated permission
      // prompt. Without behavior= it reads what is pending; with it, it answers.
      //   behavior=  allow | deny
      //   message=   reason handed to the agent on deny
      //   requestId= which request, when more than one is pending
      const name = url.searchParams.get('name');
      const behavior = url.searchParams.get('behavior');
      if (!name) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'name param required' }));
        return;
      }
      if (behavior !== null && !['allow', 'deny'].includes(behavior)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'behavior must be allow or deny' }));
        return;
      }
      const meta = loadMetadata(context)[name];
      if (!meta) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Terminal not found', name }));
        return;
      }
      const worker = readWorker(meta.cwd);
      if (!worker) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, name, error: 'Not a headless worker (no live .bridge-worker lock in its cwd)' }));
        return;
      }
      let reply;
      try {
        reply = await workerRequest(worker.socket, behavior === null
          ? { op: 'status' }
          : { op: 'permission', behavior,
              message: url.searchParams.get('message') || undefined,
              requestId: url.searchParams.get('requestId') || undefined });
      } catch (err) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, name, error: `Headless worker inbox unreachable (${err.message})` }));
        return;
      }
      const { code, ...body } = reply;
      res.writeHead(reply.ok ? 200 : (code || 502), { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(behavior === null
        ? { ok: reply.ok, name, pending: reply.pending ?? [], busy: reply.busy ?? null }
        : { ...body, name }));

    } else if (url.pathname === '/sweep') {
      // Cross-reference persisted terminals against ground-truth git worktrees
      // and dispose anything whose worktree no longer exists. Self-healing
      // cleanup for when the in-memory registry has desynced from reality.
      // #87 — `dryRun=1` reports what would close (`wouldClose`) and closes nothing.
      const dryRun = url.searchParams.get('dryRun') === '1';
      const closed = await sweepTerminals(context, { dryRun });

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(dryRun ? { ok: true, dryRun: true, closed: [], wouldClose: closed } : { ok: true, closed }));

    } else if (url.pathname === '/add-folder') {
      // Attach a path to the current VS Code workspace without needing the
      // `code` CLI on $PATH. Idempotent — returns ok:true if already attached.
      const p = url.searchParams.get('path');
      if (!p) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'path param required' }));
        return;
      }

      if (host.workspaceFolders().includes(p)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, path: p, added: false, alreadyAttached: true }));
        return;
      }

      const indexParam = url.searchParams.get('index');
      const folderName = url.searchParams.get('name') || undefined;
      const start = host.workspaceFolders().length;
      const index = indexParam !== null ? parseInt(indexParam, 10) : start;

      const ok = host.addFolder(p, index, folderName);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok, path: p, added: ok, alreadyAttached: false }));

    } else if (url.pathname === '/remove-folder') {
      // Detach a workspace folder by path. Idempotent — returns ok:true if
      // the folder wasn't attached to begin with.
      const p = url.searchParams.get('path');
      if (!p) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'path param required' }));
        return;
      }

      if (!host.workspaceFolders().includes(p)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, path: p, removed: false, wasAttached: false }));
        return;
      }

      const ok = host.removeFolder(p);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok, path: p, removed: ok, wasAttached: true }));

    } else if (url.pathname === '/repaint') {
      // Kept so the route and its CLI verb don't break callers, but there is
      // nothing left to redraw: titles are set once at open and never renamed.
      // Reports every tracked terminal as skipped, with the stored label.
      await reindexTerminals(context);
      const meta = loadMetadata(context);
      const results = [...terminals.keys()]
        .filter(name => host.terminals.includes(terminals.get(name)))
        .map(name => ({ name, label: meta[name]?.label ?? name, applied: false, reason: 'titles-fixed' }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        repainted: 0,
        skipped: results.length,
        terminals: results,
      }));

    } else if (url.pathname === '/reindex') {
      // Explicit re-index trigger — useful right after a window reload before
      // the window has been focused, e.g. from a startup script.
      const count = await reindexTerminals(context);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, reindexed: count }));

    } else if (url.pathname === '/list') {
      // Read path companion to /open-terminal, /close-terminal, /rename-terminal
      // (all write-only): lets a caller check whether a spawn actually landed
      // and what state it's tracked in, instead of guessing from silence.
      const metadata = loadMetadata(context);
      const liveNames = new Set(host.terminals.map(t => t.name));

      // #54 — re-resolve each tracked terminal's own shell pid on read, rather
      // than trusting the one persisted at creation. That pid can be a transient
      // child captured before the shell settled, and once it exits `pidAlive`
      // reports false forever for a terminal whose shell and agent are both fine.
      // That is a false positive for a crash, and the documented reaction to it
      // is to relaunch the agent — which starts a second one on a worktree that
      // already has one (the #53 shape, reached by following the docs).
      //
      // Resolution is best-effort and time-boxed: a slow processId must not hang
      // the read path, and an unresolved pid is reported as unknown, never dead.
      const livePids = new Map();
      await Promise.all([...terminals.entries()].map(async ([name, term]) => {
        try {
          const pid = await Promise.race([
            term.processId,
            new Promise(resolve => setTimeout(() => resolve(undefined), 250)),
          ]);
          if (pid) livePids.set(name, pid);
        } catch { /* terminal disposed mid-read — treated as unresolved */ }
      }));
      // Persist a corrected pid so cleanup paths (close, sweep) stop aiming at a
      // pid that was never the shell's.
      for (const [name, pid] of livePids) {
        if (metadata[name] && metadata[name].pid !== pid) {
          metadata[name].pid = pid;
          persistMetadata(context, name, { pid });
        }
      }
      // #4589 — resolve pidAlive per row first, then only pay for the process
      // snapshot (one ps, up to 250ms) when some shell is actually confirmed
      // alive. A dead or unknown shell can't have a live agent under it, so
      // those pass straight through as false/null.
      const pidAliveByName = new Map();
      for (const name of Object.keys(metadata)) {
        pidAliveByName.set(
          name,
          terminals.has(name) && !livePids.has(name) ? null : isPidAlive(metadata[name].pid)
        );
      }
      const snapshot = [...pidAliveByName.values()].includes(true) ? await processSnapshot() : null;
      const agentAliveByName = new Map();
      for (const [name, alive] of pidAliveByName) {
        agentAliveByName.set(name, alive === true ? hasAgentDescendant(snapshot, Number(metadata[name].pid)) : alive);
      }
      //
      // Timestamps (v0.18.0+) answer the question status alone can't: not
      // "what state is this in" but "does it need me right now". A terminal at
      // needs-input for 2 minutes and one at needs-input for 2 hours are the
      // same row without them. Entries persisted before v0.18.0 report null
      // rather than a fabricated time — treat null as unknown.
      //
      // `now` is returned alongside so a caller computes ages against the
      // bridge's clock rather than its own.
      const list = Object.entries(metadata).map(([name, meta]) => ({
        name,
        cwd: meta.cwd ?? null,
        label: meta.label ?? name,
        status: meta.status ?? null,
        node: meta.node ?? null,
        jobId: meta.jobId ?? null,
        pid: meta.pid ?? null,
        live: terminals.has(name) || liveNames.has(name),
        // null means unknown, not dead. A tracked terminal whose pid would not
        // resolve is exactly the case where asserting death is unsafe, so it
        // fails closed: acting on "unknown" costs a second look, acting on
        // "dead" costs a duplicate agent.
        pidAlive: pidAliveByName.get(name) ?? null,
        // #4589 — whether the tracked shell has a live descendant process
        // whose command matches `claude`. This is what pidAlive cannot tell
        // you: pidAlive is true for a healthy tab AND for one whose agent
        // crashed back to a bare shell prompt. Same null-means-unknown
        // contract as pidAlive — a shell confirmed dead or unresolved makes
        // this null/false without ever running the child-process check, and
        // a hung ps times out to null rather than asserting death.
        // This does NOT prove the agent is doing anything (a wedged agent's
        // process is still alive) — pair it with lastHeartbeatAt for that.
        agentAlive: agentAliveByName.get(name) ?? null,
        createdAt: meta.createdAt ?? null,
        updatedAt: meta.updatedAt ?? null,
        statusChangedAt: meta.statusChangedAt ?? null,
        // #68 — where the current `needs-input` came from (notification |
        // manual | stop-promotion); null when unknown or not applicable.
        statusSource: meta.statusSource ?? null,
        lastHeartbeatAt: meta.lastHeartbeatAt ?? null,
        // v0.20.0+ — set by /send-text on a submitted send. Compare against
        // lastHeartbeatAt to tell "delivered but not picked up" from
        // "picked up"; see touchLastSend().
        // v0.25.0+ (#52) — how the startup command was delivered, and when.
        // `timeout` means it was written blind because the shell never reported
        // ready: the tab may be sitting at a bare prompt. `null` on rows that
        // predate this or that never had a command.
        cmdDelivery: meta.cmdDelivery ?? null,
        cmdDeliveredAt: meta.cmdDeliveredAt ?? null,
        lastSendAt: meta.lastSendAt ?? null,
        // v0.24.0+ — how that last write ended: submitted | submit-unverified
        // | nudge (#48). `submit-unverified` is the paste path, where an Enter
        // was written but the bridge cannot see whether the input widget took
        // it; paired with a heartbeat older than lastSendAt it's the signature
        // of a message stranded in the target's input box, which /nudge-terminal
        // clears. Reported raw — the bridge doesn't call the stranding, the
        // same way it doesn't derive status from staleness. null on rows that
        // predate this or were last written by an older bridge.
        lastSendDelivery: meta.lastSendDelivery ?? null,
        // #6561 — set when lastSendDelivery became `delivered`: the first
        // UserPromptSubmit in this tab after lastSendAt. lastPromptAt is the
        // latest one, whether or not a send was waiting. Both null until a
        // prompt hook has fired (it needs `hook-prompt` wired; see scaffold).
        lastSendDeliveredAt: meta.lastSendDeliveredAt ?? null,
        lastPromptAt: meta.lastPromptAt ?? null,
        // v0.21.0+ — the background-work dimension, tracked separately from
        // status so "waiting on a job I started" stops being reported as
        // "waiting on a human" (issue #40). displayStatus is the derived state
        // the stored label's codicon reflects; status is still the raw turn state.
        pendingTasks: Math.max(0, Number(meta.pendingTasks) || 0),
        bgTask: (Number(meta.pendingTasks) || 0) > 0,
        bgTaskStartedAt: meta.bgTaskStartedAt ?? null,
        displayStatus: displayStatusKey(meta),
        // v0.22.0+ — the note's TIMESTAMP only. Bodies are fetched per-entry
        // via /note; inlining them here would make the poll an orchestrator
        // runs constantly proportional to how much everyone has written.
        noteUpdatedAt: meta.noteUpdatedAt ?? null,
        noteBytes: meta.noteBytes ?? 0,
        noteTruncated: meta.noteTruncated ?? false,
        // v0.23.0+ — read-back timestamp only, bodies via /output. Same
        // reasoning as noteUpdatedAt: a triage poll must not carry payloads.
        lastOutputAt: meta.lastOutputAt ?? null,
        outputCount: Array.isArray(meta.outputs) ? meta.outputs.length : 0,
        // v0.25.0+ (#50) — set by /set-pr, last-write-wins. Advisory: the
        // bridge never checks whether the PR is still open, merged, closed,
        // or force-pushed since this was set — it only remembers what it
        // was told.
        prUrl: meta.prUrl ?? null,
        prSetAt: meta.prSetAt ?? null,
        // v0.34.0+ — consumer-defined stage; null when never set.
        stage: meta.stage ?? null,
        stageDetail: meta.stageDetail ?? null,
        stageChangedAt: meta.stageChangedAt ?? null,
        // v0.40.0+ — the caller's key/value map, uninterpreted; null when unset.
        fields: meta.fields ?? null,
        fieldsChangedAt: meta.fieldsChangedAt ?? null,
        // #59 — `headless` when a live `bridgectl worker` holds the lock in
        // this row's cwd: send goes to its inbox, status comes from the
        // agent's event stream, and sessionId is what a takeover resumes.
        // `terminal` otherwise. workerPid is the wrapper's, not the agent's.
        ...workerFields(meta.cwd),
        // #77 — what the backend knows about the row's terminal (tmux: the
        // session to attach to).
        ...host.rowFields(name, terminals.get(name)),
      }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, now: new Date().toISOString(), backend: host.kind, stages: normalizeStages(host.getSetting('stages', [])), terminals: list }));

    } else if (url.pathname === '/ping') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        port: activePort,
        backend: host.kind,
        version: VERSION,
        workspaceFolders: host.workspaceFolders(),
        ...host.pingFields(),
      }));

    } else if (url.pathname === '/announce') {
      // #55 — the main agent driving a window is not one of the bridge-managed
      // terminals (it's the session the user talks to, which spawns those), so
      // it can't be observed the way a tab is. It has to announce itself, with
      // the same self-reported-status caveat every other status field in this
      // file carries: this says what was last announced, not what's true now.
      const status = url.searchParams.get('status');
      if (!status) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'status param required' }));
        return;
      }
      const now = new Date().toISOString();
      // Same statusChangedAt discipline as persistMetadata: only a VALUE
      // change moves it, so a repeated announce of the same status doesn't
      // reset "how long has this agent been in this state".
      if (status !== bridgeStatus) bridgeStatusChangedAt = now;
      bridgeStatus = status;
      bridgeLastHeartbeatAt = now;
      writeBridgeRegistry(activePort);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true, id: bridgeId, status: bridgeStatus,
        statusChangedAt: bridgeStatusChangedAt, lastHeartbeatAt: bridgeLastHeartbeatAt,
      }));

    } else if (url.pathname === '/api/bridges') {
      // Every live window writes into the same directory, so any one bridge
      // can answer for the whole network — no cross-window RPC needed.
      let files = [];
      try { files = fs.readdirSync(BRIDGES_DIR).filter(f => f.endsWith('.json')); } catch { /* none yet */ }
      const bridges = [];
      for (const f of files) {
        let entry;
        try { entry = JSON.parse(fs.readFileSync(path.join(BRIDGES_DIR, f), 'utf8')); } catch { continue; }
        const pidAlive = isPidAlive(entry.pid);
        // Reap only a DEFINITIVE death (pidAlive === false). Never reap on a
        // stale heartbeat alone — this file's own rule (see CLAUDE.md) is that
        // the bridge never derives a verdict from staleness, only reports the
        // timestamp and lets the reader pick a threshold. The tradeoff this
        // leaves on the table (a recycled pid reads as still-alive) is the
        // same one pidAlive already accepts for terminals.
        if (pidAlive === false) {
          try { fs.unlinkSync(path.join(BRIDGES_DIR, f)); } catch { /* ignore */ }
          continue;
        }
        bridges.push({ ...entry, pidAlive, self: entry.id === bridgeId });
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, now: new Date().toISOString(), bridges }));

    } else {
      res.writeHead(404);
      res.end('Not found');
    }
  });

  // ── Presence registry (#55) ────────────────────────────────────────────────
  // Identity is a fresh id per activation (this process, this window, this
  // run) — not persisted across reloads, because a reloaded window is a new
  // process with a new pid, and reusing an old id would let a stale entry's
  // pid check pass by accident.
  const bridgeId = crypto.randomUUID();
  const bridgeStartedAt = new Date().toISOString();
  let bridgeStatus = null;
  let bridgeStatusChangedAt = null;
  let bridgeLastHeartbeatAt = null;

  // Agent identity: a per-window setting first (explicit, survives a
  // workspace with a generic folder name), falling back to the workspace name
  // VS Code already shows in its title bar, and finally the first folder's
  // basename for a workspace with no explicit name. `null` when none of those
  // resolve (e.g. an empty window) — never fabricated.
  function bridgeAgentId() {
    const configured = host.getSetting('agentId');
    if (configured) return configured;
    if (host.workspaceName()) return host.workspaceName();
    const folders = host.workspaceFolders();
    return folders.length ? path.basename(folders[0]) : null;
  }

  const bridgeEntryPath = () => path.join(BRIDGES_DIR, `${bridgeId}.json`);

  function writeBridgeRegistry(port) {
    try {
      fs.mkdirSync(BRIDGES_DIR, { recursive: true });
      fs.writeFileSync(bridgeEntryPath(), JSON.stringify({
        id: bridgeId,
        port,
        pid: host.pid,
        // #77 — how a window finds a headless bridge to defer to.
        backend: host.kind,
        version: VERSION,
        startedAt: bridgeStartedAt,
        workspaceFolders: host.workspaceFolders(),
        workspaceName: host.workspaceName() || null,
        agentId: bridgeAgentId(),
        // Self-reported, via /announce — same honesty caveat as every other
        // status field in this file: this is what was last announced, not
        // what's true right now.
        status: bridgeStatus,
        statusChangedAt: bridgeStatusChangedAt,
        lastHeartbeatAt: bridgeLastHeartbeatAt,
      }, null, 2), 'utf8');
    } catch { /* non-fatal — presence is best-effort, like the port files */ }
  }

  function removeBridgeRegistry() {
    try {
      if (fs.existsSync(bridgeEntryPath())) fs.unlinkSync(bridgeEntryPath());
    } catch { /* ignore */ }
  }

  // ── Dynamic port binding — try the base port, increment on EADDRINUSE ────
  // VSCODE_BRIDGE_BASE_PORT moves the whole search range (used by the test
  // harness so a headless run never collides with real editor windows).
  let activePort = Number(process.env.VSCODE_BRIDGE_BASE_PORT) || 31415;

  // #83 — only a file that still holds this bridge's port is ours to remove.
  // Another bridge may have written it since (a headless one on the same
  // host, another window), and deleting its file leaves it undiscoverable.
  const readPort = p => { try { return fs.readFileSync(p, 'utf8').trim(); } catch { return null; } };

  // #91 — and only a file this instance wrote and nobody has rewritten since.
  // The port alone can't say: a restarted headless bridge listens on the same
  // one, and the old instance's cleanup deleted the files its replacement had
  // just written.
  const portStamps = new Map();

  function removePortFiles() {
    const own = String(activePort);
    for (const p of [...portStamps.keys()]) {
      try {
        if (readPort(p) === own && stampOf(p) === portStamps.get(p)) fs.unlinkSync(p);
      } catch { /* ignore */ }
    }
  }

  // #83 — the headless bridge is the one bridge on its host, so a discovery
  // file that is missing or names another port (an older window removed it,
  // or wrote its own) is put back. Silent on a healthy tick; one line per
  // repair, naming what it rewrote.
  let listening = false;
  function repairDiscovery() {
    if (!listening) return [];
    const own = String(activePort);
    const repaired = [];
    const folderFiles = host.workspaceFolders().map(f => path.join(f, '.vscode-bridge-port'));
    for (const p of [...folderFiles, PORT_FALLBACK_PATH]) {
      if (readPort(p) !== own) repaired.push(p);
    }
    if (repaired.length) writePortFiles(host.workspaceFolders(), activePort, portStamps);
    let entry = null;
    try { entry = JSON.parse(fs.readFileSync(bridgeEntryPath(), 'utf8')); } catch { /* missing or unreadable */ }
    if (!entry || String(entry.port) !== own) {
      writeBridgeRegistry(activePort);
      repaired.push(bridgeEntryPath());
    }
    if (repaired.length) {
      console.log(`[terminal-bridge] repaired discovery for port ${own}: ${repaired.join(', ')}`);
    }
    return repaired;
  }
  if (host.repairIntervalMs) {
    const repairTimer = setInterval(repairDiscovery, host.repairIntervalMs);
    repairTimer.unref?.();
    context.subscriptions.push({ dispose: () => clearInterval(repairTimer) });
  }

  // Re-write port files when the workspace changes (e.g. /add-folder adds a worktree folder)
  context.subscriptions.push(
    host.onDidChangeWorkspaceFolders(() => {
      writePortFiles(host.workspaceFolders(), activePort, portStamps);
      writeBridgeRegistry(activePort);
    })
  );

  // The port we're currently trying to bind. Distinct from activePort, which
  // is only assigned once a bind SUCCEEDS: retrying from activePort meant every
  // EADDRINUSE re-tried the same port forever, so a third window (31415 and
  // 31416 already taken) never bound at all and never wrote a port file.
  let candidatePort = activePort;
  const MAX_PORT_ATTEMPTS = 32;
  let portAttempts = 0;

  // One persistent 'listening' handler rather than a per-attempt callback:
  // server.listen(port, cb) registers cb as a one-shot listener that never
  // fires if that attempt hits EADDRINUSE, so a retry loop accumulates dead
  // listeners which then ALL fire together on the eventual success — each
  // logging and writing a port file for a port we aren't actually bound to.
  server.on('listening', () => {
    activePort = server.address().port;
    console.log(`[terminal-bridge] listening on 127.0.0.1:${activePort}`);
    listening = true;
    writePortFiles(host.workspaceFolders(), activePort, portStamps);
    writeBridgeRegistry(activePort);
  });

  function startServer(port) {
    candidatePort = port;
    server.listen(port, '127.0.0.1');
  }

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      if (++portAttempts > MAX_PORT_ATTEMPTS) {
        console.error(
          `[terminal-bridge] no free port in ${activePort}–${candidatePort}; bridge not listening`
        );
        return;
      }
      startServer(candidatePort + 1);
    } else {
      console.error('[terminal-bridge] server error:', err.message);
    }
  });

  startServer(candidatePort);

  context.subscriptions.push({ dispose: () => { removePortFiles(); removeBridgeRegistry(); server && server.close(); } });

  return { server, get port() { return activePort; }, repairDiscovery };
}

function stopBridge() {
  if (server) server.close();
}

module.exports = {
  startBridge, stopBridge, writePortFiles, isPidAlive,   loadMetadata, onDidWriteMetadata, displayStatusKey, terminals,
  STATUS_MAP, canonicalStatus, BRIDGES_DIR, PORT_FALLBACK_PATH, VERSION, normalizeStages,
};
