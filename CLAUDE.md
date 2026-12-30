# Claude Code — vscode-terminal-bridge

## What this is

A VS Code extension that exposes a local HTTP API for managing terminal tabs programmatically. Lets external scripts, Claude agents, and shell tools open, rename, close, and set status on named terminals without AppleScript or keystrokes.

Application-agnostic — any repo or process can call it via HTTP. Not coupled to any specific consuming project.

**This file is the design record; [`README.md`](README.md) is the contract.** Endpoints, fields, settings, the CLI surface and the composition patterns belong there — a caller should never have to read this file to use the extension. What belongs here is the *why*: which incident forced a field's shape, what a contract deliberately refuses to do, and which alternative was rejected. A change that alters behaviour updates both — the reference there, the reasoning here. v0.27.0 shipped documented only in this file, which is the failure this note exists to prevent.

## Never work in the main checkout

Do not edit, branch or commit in the repo's main checkout. Feature work goes in a git worktree under
`~/Workspace/vscode-terminal-bridge-worktrees/<branch>`, on its own branch. The main checkout stays
clean on `main`: a sync job fast-forwards it, and skips it while it is dirty, so uncommitted work
there silently stops every update to that host until someone notices.

## How it works

- On activation: starts an HTTP server on `127.0.0.1:31415` (increments port if taken)
- Writes the active port to `.vscode-bridge-port` in every workspace folder, and to `~/.vscode-terminal-bridge/port` as a cwd-independent fallback (v0.16.0+)
- Scripts discover their window's port: `PORT=$(cat "$PWD/.vscode-bridge-port")`
- Or headless (v0.33.0+): `headless.js` serves the same API under systemd with tmux sessions as terminals, and a VS Code window on that host defers to it — see *The headless bridge* below

## `list` is a query — it fails loudly (v0.16.0+)

`open`/`close`/`status`/`rename`/`sweep` no-op silently when the bridge is unreachable, because hooks call them outside VS Code and shouldn't fail under `set -e`. **`list` does not.** It prints `{"ok":false,"reason":"bridge-unreachable"}` and exits non-zero.

The reason: an empty stdout with exit 0 is indistinguishable from "bridge is up, tracking zero terminals". Anything polling `list` to decide whether an agent terminal is still alive reads that silence as fact, so a dead terminal looks exactly like a healthy empty list. If you consume `list`, **check the exit code** — don't treat empty output as "no terminals".

## `list` reports age and liveness, never a verdict (v0.18.0+)

Each row carries `createdAt`, `updatedAt`, `statusChangedAt`, `lastHeartbeatAt`, `pidAlive`, and `agentAlive` (house.health#4589), plus a top-level `now` to compute ages against.

`statusChangedAt` moves only when the status **value** changes — repeat `status=working` calls from hooks don't reset it, so "how long has this been working" stays answerable. `lastHeartbeatAt` moves on *every* `/rename-terminal` call including idempotent no-ops, and that's the point: status is self-reported, so a wedged agent and a busy one both say `working` forever. `working` with a 40-minute-old heartbeat is wedged.

Two things the bridge deliberately does not do: it never derives status from staleness (a build legitimately runs quiet for 20 minutes — pick your own threshold), and it never fabricates a timestamp for an entry that predates v0.18.0. `null` means unknown.

`pidAlive` tracks the terminal's **shell**, not the agent inside it. A crashed `claude` usually leaves a live shell prompt behind, so `pidAlive` stays true — it catches the tab-is-gone case, nothing more.

## `agentAlive` is the answer to the question every caller was reimplementing (house.health#4589)

A finished worker, a worker blocked on a real question, and a bare shell left behind by a crashed
agent all read `pidAlive: true` — that field only ever proved the shell was there, by design (see
above). house.health#4589 recorded a live incident: a session ended mid-turn with the tab reporting
`status=idle live=true pidAlive=true`, and `ps -p <pid> -o command` read `/bin/zsh -il` — which is
exactly what a *healthy* tab also reads, because the tracked pid is the shell either way. Two
orchestrator actions (`send`, `nudge`) were spent on the corpse before a human checked by hand. The
correct check was always `pgrep -P <pid>` for a live `claude` descendant, not the tracked pid's own
name — every caller doing this by hand was one `ps -p` typo away from the same false read.

`agentAlive` runs that check inside `/list` so nobody has to. It reports whether the tracked shell
has a live descendant, to depth 3, whose command matches `claude`. Direct children were not enough
(house.health#18259): on the headless hosts the tree is `bash` → `bash` → `claude`, every live tab
read `false`, and a sweep that trusted it closed a working session. One `ps -A` snapshot serves every
row, so the walk has one time box instead of a `pgrep` per level and a `ps` per child. Same fail-closed contract as `pidAlive`:
`null` means unknown, never dead, and is the only thing an unresolved pid or a timed-out `ps`
read (time-boxed at 250ms) is allowed to report. A snapshot that lacks the shell itself is also `null`. A shell already confirmed
dead (`pidAlive: false`) reports `agentAlive: false` directly without spending a child-process read
on it — a dead shell cannot have a live agent.

`agentAlive` does not prove the agent is *doing* anything — a wedged agent's process is still alive.
Pair it with `lastHeartbeatAt` for that, the same way `pidAlive` always needed to be.

## A Stop hook that refuses to let `idle` lie (house.health#4589)

Two 2026-09-09 sessions ended a turn `idle` with no note — the second one after an explicit
in-prompt instruction not to — and in both cases real findings were nearly lost. That is direct
evidence a prompt-level instruction does not hold under a long turn: it was tried twice, once
explicitly, and failed both times. The fix had to move out of the prompt and into the hook wiring,
which is the one thing that runs unconditionally on every `Stop`.

`bridge_hook_status` (in `bin/vscode-bridge.sh`, called by the same `Stop → hook-status idle` entry
this file has always scaffolded — no settings.json change needed) now tracks, locally and per
terminal, when the current turn actually started: the first transition into `working`/`subagent`
after anything else. When a `Stop` hook then asks for `idle`, that mark is compared against the
terminal's own `noteUpdatedAt` (fetched via `/note`, the same endpoint `note get` uses). A note that
predates the turn — or doesn't exist — means this turn's output was never handed off, and the status
actually written is `needs-input` instead of `idle`: the one status that asserts a human is required,
which is precisely true of a turn that ended without a handoff. A note newer than the mark proves the
turn spoke for itself, and `idle` is left alone.

This is an auto-promotion, not a block. A block (the Stop hook exiting non-zero to force the turn to
keep going) was considered and rejected: it bets the model responds correctly to being forced back
in, which is the same class of failure this fix exists to route around, and risks a loop with no
backstop. Auto-promoting to `needs-input` needs nothing from the model at all — it's a fact the
bridge asserts about what actually happened, the same way `agentAlive` above is a fact rather than a
request.

Fails open, not closed, matching this file's `hook-output` rule that a hook firing on every `Stop`
must never fail the turn: an unreadable local cache, an unreachable bridge, or any other read failure
falls through to the requested state unchanged. This only ever narrows `idle` to `needs-input` — it
never blocks, never errors, and never invents a note that wasn't written. The local turn-start cache
lives at `~/.vscode-terminal-bridge/turn-state/<name>`, one file per tracked terminal name.

## `needs-input` means a human is required — not "quiet for a minute"

Claude Code fires its `Notification` hook for two unrelated things: a real permission/input request,
and the "waiting for your input" nudge that arrives after ~60s of quiet. The hook command is a fixed
string (`hook-status needs-input`), so both landed as `needs-input` — the one status asserting a
human is required, and the one `send`/`nudge` refuse on. Any agent that finished its turn and sat
quiet therefore falsely claimed to need a human, and an orchestrator reading `list` could not tell a
blocked worktree from a finished one.

Observed 2026-09-04: five worktree terminals, all correctly stopped after being told to hold, all
reading `needs-input`; every subsequent `send` needed `--force` to get past a guard that should never
have been armed.

`bridge_hook_status` now disambiguates on the payload it already drains, so the `settings.json`
one-liner is unchanged and no reinstall is needed. The idle nudge is really end-of-turn, which is
exactly `idle` — what the `Stop` hook already writes. **Fail-safe by construction:** only the known
idle phrasings are downgraded, so an unrecognized or absent message still asserts `needs-input`, and
a real permission prompt is never silently demoted. `test/hook-status-notification.test.js` pins all
six cases.

Note this is the same failure shape as the `bg-task` collapse below — a single scalar carrying two
independent meanings — but the fix is different, because here the two meanings genuinely *are*
mutually exclusive turn states. Only the source was ambiguous, so disambiguating at the source is
enough; a new status value would have re-created the collapse.

### It broke again without the match ever failing (#82, v0.33.2+)

On 2026-10-17 on dev-1, tab `6962` stopped, and 60 s later it read `needs-input` with the #51 code
installed. Captured payloads (Claude Code 2.1.302, `test/fixtures/claude-hooks/`) showed the
downgrade still matched. What re-asserted `needs-input` was the #4589 guard. After every turn Claude
Code runs a prompt-suggestion fork, which fires `SubagentStop` (`agent_type: ""`, no
`SubagentStart`) about a second **after** the main `Stop`. `SubagentStop → hook-status working`
then wrote `working` and armed a fresh turn-start mark, so when the nudge arrived the guard saw a
"turn" with no note and promoted it.

A `SubagentStop` now writes only inside a turn that is still running: the last tracked state is
`working` or `subagent`. Otherwise it is a no-op, and the status and turn mark stay as they were. The
same rule stops a background subagent that ends during a permission prompt from overwriting
`permission` with `working`, which the capture also showed. The guard itself is unchanged. A `Stop`
with no handoff still re-asserts `needs-input` on the nudge, which is its job.

The payload now also carries `notification_type` (`idle_prompt`, `permission_prompt`). When it is
present it decides on its own: only `idle_prompt` is downgraded, and an unknown type stays
`needs-input` even when the wording looks idle. The message match is now only the fallback for
payloads that have no type.

## The send guard refuses a pending prompt, not every `needs-input` (#68, v0.35.0+)

`send`/`nudge` refused on any `needs-input`, but a row reaches it three ways and only a Notification hook means a menu is on screen. A worker that hits its attempt cap sets `HUMAN_INTERVENTION` and `needs-input` itself, as its mission says, and that is exactly when the orchestrator must send the next instruction; the guard refused, the orchestrator may not `--force`, and a human had to type into the tab (house.health#5907, tab 5795). Sol chose to change the bridge, not the orchestrator's rule.

`/rename-terminal` takes `source=notification|manual|stop-promotion`; the row stores it as `statusSource` and `/list` reports it. `bridgectl status` sends `manual`, `hook-status` sends `notification` for a `needs-input` and `stop-promotion` for the #4589 promotion. **Fail-safe:** the guard (`isPendingPrompt`) lets only `manual` and `stop-promotion` through, so a missing or unrecognised source — an older `bridgectl` calling a newer bridge, a row from before this version — is still refused. The source is dropped when the status value changes, so a later real prompt is never read through a stale one, and a same-value write never downgrades a `notification` source. The headless worker path returns before the guard and is unchanged.

## Four states instead of one overloaded `needs-input` (#98, v0.37.0+)

`needs-input` was carrying three facts: a prompt is on screen (`Notification`), a turn ended with no handoff (the note-before-exit promotion), and a quiet agent between turns. The first is the only one `send` must refuse. So: `needs-you` (prompt on screen; the new name of `needs-input`), `blocked` (the promotion, and a stuck worker), `waiting` (handed off, background work outstanding) and `stopped` (handed off, nothing outstanding; also the idle-nudge downgrade). `PROMPT_STATES` is `{needs-you, permission}`.

Decisions: `needs-input` is accepted on write and **stored as `needs-you`**, so consumers see one value; legacy rows still render and still guard. The `settings.json` hook commands are unchanged (`hook-status needs-input` / `idle`) because `hook-status` maps them, so no reinstall. `waiting` needs the pending count, which the hook reads from `/note` (now carries `pendingTasks`); an unreadable bridge reads 0, so the hook fails toward `stopped`, never inventing `waiting`. The #68 source rule is kept: a `needs-you` written `manual`/`stop-promotion` is not a pending prompt, so a worker that sets `needs-input` itself stays reachable. `TaskCreated` does not fire for `run_in_background` Bash (README), so `waiting` covers task/subagent work only.

## Background work is a second dimension, not a status (v0.21.0+)

`status` is last-writer-wins, and the states written into it aren't mutually exclusive. Turn state (`working`/`idle`/`needs-input`, from `PreToolUse`/`Notification`/`Stop`) and outstanding background work (`bg-task`, from `TaskCreated`) were sharing one field. An agent that started a background task and then ended its turn wrote `bg-task` and had it overwritten moments later — so the tab read `needs-input`, the one status asserting a human is required, for exactly the interval the work was in flight. An orchestrator reading `list` sent attention to a tab that needed nothing.

So the count lives in `pendingTasks` / `bgTask` / `bgTaskStartedAt`, written by `/bg-task?op=start|end|clear` and never by `status`. The both-at-once case — blocked on a human *while* a task runs — is now representable, which no single scalar can express.

`list` reports both dimensions raw plus `displayStatus`, the derived value the tab renders: prompt/error states first (a human being required outranks a machine being busy), then `bg-task` when anything is outstanding, then the raw turn state. That precedence is display-only; consumers can apply their own.

Existing wiring is routed rather than broken: `status=bg-task` on `/rename-terminal` counts up without touching turn state, and `status=task-done` counts down *when something is outstanding* — on a terminal with nothing pending it stays the manual completion badge it always was. Wire `start`/`end` as a pair; a start with no end leaves the count stuck, and the bridge won't guess (it reports `bgTaskStartedAt` and lets you pick a threshold).

## `close` removes the row, not just the tab (v0.19.0+)

`close` used to operate on the VS Code terminal object and treat "no such object" as nothing-to-do. A terminal whose process had already exited therefore left a registry row that no *targeted* verb could remove — `sweep` was the only escape, and `sweep` takes no target, so clearing one dead row meant risking every live worktree tab (#22). Rows accumulated permanently, and `list` — the orchestrator's only status query — accumulated permanent false entries.

Now `close` reconciles the row in every case and reports which one it hit: `outcome: closed` (disposed something live, or killed its pid), `row-removed` (process was already gone, bookkeeping cleaned up), `not-tracked` (404, no such row). Exit status from the CLI stays 0 for all three — cleanup paths call `close` under `set -e`, and "the terminal you asked to be gone is gone" is not a failure. Silence with no output still means the bridge was unreachable.

`forget <name>` is the registry-only verb: it drops the row and never signals a pid or disposes a terminal. Use it when you know the process is dead and only want the bookkeeping cleared; use `close` when you want the process gone too.

## `send` talks to a session that's already running (v0.17.0+)

`open`'s `cmd` only fires at spawn, so the only way to get a message into a live agent session used to be close + re-open — which restarts it and throws away its context. `send` delivers into the running session instead. Three things about it are load-bearing:

- **`--text-file` injects file *contents*.** It is not `open --cmd-file`, which turns into `bash <file>` — running a script is meaningless against a live TUI.
- **Multi-line payloads go over as one bracketed paste**, then a single submit. Otherwise every embedded `\n` acts as Enter and a three-paragraph message submits paragraph 1 as a truncated turn. `--mode=join` collapses newlines to one line if a target doesn't honour bracketed paste.
- **It refuses when the tracked status is `needs-input` or `permission`** (409), because text injected at a menu is read as an answer to that menu. `--force` overrides.

Exit 0 means *written to the terminal*, not *read and acted on* — `sendText` queues when the target is mid-execution.

Confirm pickup by comparing `lastSendAt` (stamped on a submitted send, v0.20.0+) — and read `lastSendDelivery` alongside it (v0.24.0+, below) — against `lastHeartbeatAt` in `list`: heartbeat older than send means delivered-but-not-picked-up, heartbeat newer means the agent has acted since your text landed. A status transition is not a substitute — hooks fire on tool calls, so an agent that reasons before acting still reads `needs-input` well after your text arrived, and a transition that does happen can't be attributed to your send. `send` deliberately does *not* flip status itself: that would assert a transition the bridge hasn't observed, and it breaks worst at a permission prompt, where injected text is consumed as an answer that may not unblock anything. Reading a terminal's output back is a separate, unsolved problem (issue #32).

## `submitted` was a claim the bridge couldn't back (v0.24.0+)

A multi-line send to a *busy* target frequently didn't submit: the TUI collapses a large paste into a `[Pasted text #N +M lines]` placeholder, registering it is asynchronous, and an Enter written in the same tick against a mid-turn agent is discarded rather than buffered. The message parks in the input box, where waiting never consumes it — and the response said `submitted: true` (#48). That's worse than the documented delivered≠read gap: an orchestrator polling `lastHeartbeatAt` sees a healthy working agent the entire time a message it considers sent will never be read.

Three changes, none of which pretend the bridge can see the terminal (VS Code exposes no read side):

- **The submit is separated from the paste in time** — `submitDelayMs`, default 250ms on the paste path, 0 elsewhere, overridable per call. This is the actual fix if the race theory holds.
- **`delivery` replaces the claim.** `submitted` (direct path — text and Enter back to back), `submit-unverified` (paste path — Enter written, consumption unobservable), `staged` (`submit=0`), `nudge`. The old `submitted` boolean stays for existing callers but only ever meant "an Enter was written".
- **`list` carries it** as `lastSendDelivery`. `submit-unverified` + a heartbeat older than `lastSendAt` is the stranded signature, and it's the first form in which "stranded" is distinguishable from "busy" in a single poll. The bridge reports the pair and calls neither, the same way it never derives status from staleness.

`nudge <name>` sends the bare Enter that releases it. Deliberately caller-driven: a blind second Enter on a target that *did* consume the first is an empty submit, which most TUIs ignore and none promise to — and re-sending the text instead would duplicate the message. Refused at `needs-input`/`permission` like `send`, because Enter at a menu picks the highlighted option. `--mode=join` avoids the placeholder path entirely, at the cost of one line.

## `note` is the worker's half of the loop (v0.22.0+)

`send` gets a message *into* a running session; a note is how that session reports back. It's the tractable subset of #32: most of what an orchestrator needs isn't the raw terminal buffer, it's *am I done, what did I ship, what needs deciding, what did I touch* — which requires only that the worker can publish it.

Three things are load-bearing:

- **`list` returns `noteUpdatedAt`, never the body.** An orchestrator polls `list` constantly; inlining bodies would make every triage pass proportional to how much everyone wrote. Fetch bodies from `note get` only for entries whose timestamp moved.
- **Notes go through the bridge, not a file on disk.** A worker may be on another machine with no shared filesystem. `bridgectl note set` inside a remote job posts to that machine's worker daemon (`/job-note`, using `WORKER_JOB_ID`/`WORKER_TOKEN` exported into the job), and `bridge-tail.sh` relays it home on the next `/job-status` poll — same command wherever the worker runs.
- **Over 4KB is truncated, not rejected**, on a character boundary, with `truncated: true` reported. A clipped handoff still carries the facts at its head; this is a summary, not a log.

A note is a **self-report**, with more authority than a status colour because it reads like a report. Write receipts, not prose — `shipped: pr=<n> branch=<b> sha=<sha>`, `touched: env=shared-dev mutations=1 row` — so the orchestrator can reconcile against git/PR state rather than relay a claim. The bridge deliberately does not validate note contents, the same way it never derives status from staleness.

## `output` is read-back without reading the terminal (v0.23.0+)

An orchestrator could send into a session and read its self-reported note, but not learn what the agent actually *said* — so anything conversational still needed a human to paste it back. VS Code has no stable API for reading a terminal buffer (`onDidWriteTerminalData` is proposed-only; shell integration models discrete commands, not a long-running TUI), so this reuses the hook rail instead.

`bridgectl hook-output`, wired on `Stop`/`SubagentStop`, reads **`last_assistant_message` out of the hook payload** and posts it. It deliberately does *not* tail `transcript_path`: the transcript lags the live conversation and parsing it would couple the bridge to Claude Code's on-disk format. The bridge stores an opaque string it never interprets.

Bounded by construction: a ring of the last 3 messages, 4KB each, keeping the **tail** (a message's conclusion is what an orchestrator is asking about — notes cap the other way, since receipts put facts first). `list` exposes `lastOutputAt`/`outputCount` only.

It degrades to silence, never an error: nothing published reads as an empty list, a quiet turn as `stored: false`, and a malformed payload / missing field / missing `node` as a no-op that still exits 0 — a hook on every Stop must never fail the turn. Two limits worth knowing: it captures only the turn's final text (not tool output or intermediate reasoning), and remote worker nodes aren't covered — a remote job publishes a `note` instead.

## `prUrl` is data plumbing, not a GitHub client (#50, v0.25.0+)

`bridgectl pr <name> <url>` stores a PR url against a tracked terminal; `list` reports it back as `prUrl` / `prSetAt`, `null` when unset. Idempotent by name, last write wins — the same `persistMetadata` merge every other field uses, so no special-case guard was needed.

That's the whole feature. The bridge does not poll GitHub, does not know a token, and does not assert the PR is still open — treat the value as advisory: it may have been merged, closed, or force-pushed since it was set. Whoever needs the PR's actual current state polls it themselves, outside the bridge, the same way background-job status and note bodies are left to the caller.

## A stage is the consumer's step, not the bridge's (v0.34.0+)

The panel icon showed only turn state, so a consumer running a long multi-step process couldn't say
which step it was on: waiting on CI, waiting on review and finished all read `idle`. The note is the
only other channel and is overwritten by whatever writes last.

`stage` / `stageDetail` / `stageChangedAt` sit next to `note` in the registry, written by `/set-stage`
(`bridgectl stage <name> <key> [--detail <text>] | --clear`) and returned by `/list`. Decisions worth knowing:

- **The bridge ships no stages.** The ordered list is config (`terminalBridge.stages`; the headless
  bridge reads the `stages` key of `~/.vscode-terminal-bridge/config.json`, re-read per `/list` so an
  edit needs no restart and no tmux-session-killing bridge restart). A bridge that named stages would
  be coupled to one consumer's process.
- **An unlisted key is stored and shown as text with a neutral icon, never rejected.** A consumer
  should be able to run ahead of its config; a refusal would strand the call under `set -e`.
- **The configured list rides on `/list`** (`stages`), so a window deferring to a headless bridge (#77)
  draws the headless host's steps, not its own setting.
- **`stageChangedAt` moves only on a change of key**, the same rule as `statusChangedAt`: re-announcing
  a stage with a new detail must not reset "for <age>".
- **Attention states still win the icon.** `needs-input`, `permission` and `error` keep their own icon
  over the stage's, because a person is needed; the stage's colour is the turn status's, so the row
  still says working or idle. The description keeps showing the stage either way.
- **An older bridge answers an unknown route with a bare `Not found`**, which the CLI maps to exit 4
  (`unsupported-by-bridge`). An older `bridgectl` has no verb and exits 2 (usage). Both are documented
  as ignorable for a consumer that may meet an older install.
- **The description is the caller's text, not the bridge's** (v0.38.0, #105). It is `<label>[ · <detail>]`.
  Until v0.37 the bridge also put the stage's position in it (`CI · 6/15`), and a consumer whose detail
  carried its own count rendered two fractions side by side (`CI · 6/15 · 12/39 checks`). The position
  is the bridge's opinion about a consumer's process, and the tooltip list already shows it, so it was
  dropped rather than put behind a setting: a flag per display detail is the bridge specifying its
  consumers' output. The bridge adds no text of its own to a description.
- The All hosts view passes no stages, so its rows are unchanged; a stage there is future work.
- **A stage may carry its own `color` and `attention`** (v0.41.0). A step that means "a person should
  look" (a question waiting on an answer) read the same as any other idle step, and sorted with them.
  `color` (a theme color id) replaces the status's colour on the stage's icon, and `attention: true`
  sorts the row with the rows that need a person. Both are config, like the stage itself, so the bridge
  still names no step. Attention states keep their own icon and colour over either. `normalizeStages`
  passes both through, so they reach `/list` and a window deferring to a headless bridge; it drops a
  `color` that isn't a color id and an `attention` that isn't `true`, the same as a bad codicon.

## Fields are a map the bridge never reads (v0.40.0+)

`stage` says which step a row is on and `stageDetail` says a little more, in prose. Consumers that drew
their own dashboards from `/list` needed small structured facts too (a count against a total, a linked
id, a number of checks), wrote them into `stageDetail`, and parsed them back out with regexes. Any
change of wording then broke the consumer silently. `fields` / `fieldsChangedAt` sit next to `stage` in
the registry, written by `/set-fields` (`bridgectl fields <name> key=value… | --clear`) and returned on
every `/list` row. Decisions worth knowing:

- **A free-form map, not named fields.** The alternative was adding `progressDone`, `progressTotal`,
  `linkedId` and so on to the row. Each would be the bridge deciding what a consumer's work consists of,
  and each new consumer would need a bridge release for its own fact. A map lets the consumer name its
  keys, the same principle as `stage`: the caller supplies the meaning.
- **The bridge refuses to define consumer keys.** It reserves none, ships none, documents none as
  special, and never reads one: no key changes the panel, the status, the sweep or anything else. The
  panel draws nothing from the map; rows in both views carry it through for whoever reads them. A key the
  bridge started to interpret would become a contract with one consumer.
- **Values are strings, as written.** Typed values would mean the bridge guessing that `"007"` is a
  number. Consumers convert, which keeps the bridge type-blind and the contract one sentence long.
- **Merge, not replace.** Separate writers (a hook, a script, the agent) can each own their keys without
  reading first. An empty value removes a key; `clear=1` empties the map, and with pairs replaces it.
- **Caps are 400s, not truncation** (16 keys, key `^[a-z][A-Za-z0-9_]{0,31}$`, value ≤ 256 characters),
  unlike a note, which is truncated. A clipped note still carries its head; a clipped value is a
  different value, and a consumer reading `"12"` out of a cut `"1234"` would be wrong without knowing it.
  One bad pair fails the whole call, so a row is never half-written. The caps exist because `/list` is
  polled constantly and carries every row's map: anything long belongs in a note.
- **An empty map is `null`**, the same as never set, so a consumer has one "nothing here" to test.
  `fieldsChangedAt` moves only when the contents change (a clear included), the same reasoning as
  `statusChangedAt`: a writer re-announcing the same values must not look like progress.
- **An older bridge answers `/set-fields` with a bare `404 Not found`**, which the CLI maps to exit 4
  (`unsupported-by-bridge`), as for `stage`. A JSON 404 is an unknown tab; a text one is an old bridge.

## Env var names: expand/contract off `HH_` (#57, v0.27.0+)

Every terminal `/open-terminal` spawns gets `VSCODE_BRIDGE_ORCHESTRATOR_ID` and `VSCODE_BRIDGE_STATUS_URL` exported into it now, matching the `VSCODE_BRIDGE_PORT` prefix the extension already used. They used to be `HH_ORCHESTRATOR_ID` / `HH_BRIDGE_STATUS_URL` — named after `house.health`, one private consumer, even though every hook and script that talks to the bridge reads them. That's a naming leak in a general-purpose extension's public contract, not a behavior change, which is why this is expand/contract rather than a rename in place: **this release exports both old and new names side by side.** Nothing that reads either name breaks.

The `HH_` names are deprecated and will be **dropped in a later release** (moved from v0.28.0, which shipped the #64 re-index fix alone, and again from v0.29.0, which shipped the fixed tab titles and the release workflows). Known callers on the old names — `agent-workflows`'s `bin/wt-setup`, `bin/wt-finish`, `bin/pre-pr-gate`, and `commands/pre-pr.md` — are migrated to read the new names (preferring them, falling back to the old) in the same pass as this release (solcarty/agent-workflows#1). `house.health` was audited too and had no references to migrate.

## `.sdo/` is a setting now, not a hardcoded path (#57, v0.27.0+)

`/api/status` used to always append `pipeline-state.json` under a hardcoded `.sdo/` directory in the matched workspace folder — `.sdo` is a private consumer's directory name, not something a general extension should assume. It's now `terminalBridge.pipelineStateDir`, a VS Code setting defaulting to `.sdo` so nothing changes on disk for anyone until they opt in. Set it per-workspace in `.vscode/settings.json` to write somewhere else.

## Public-surface audit (#57)

Full audit for consumer-specific naming, ahead of first publication:

- **Fixed this pass:** `HH_ORCHESTRATOR_ID` / `HH_BRIDGE_STATUS_URL` env vars, `.sdo/` output directory (above); `package.json`'s `description` referenced `/worktree-start`, a private consumer's slash command, and has been reworded to describe what the extension does instead of who calls it.
- **Found, left alone — a bigger call than a naming pass:** the extension identity itself, `publisher: "sdo"` / `displayName: "SDO Terminal Bridge"` in `package.json`. Changing either changes the extension ID (`sdo.terminal-bridge`) that the README's install instructions, `bin/vscode-bridge.sh`, and `bin/bridgectl.sh` all reference by name, and is a republishing/reinstall event for every existing install, not a text edit. Worth a decision with eyes on it, not a drive-by rename.
- **Found, left alone — informational, not part of the interface:** `house.health#4589` citations in `CLAUDE.md`, `extension.js` comments, and `test/agent-alive.test.js` / `test/idle-note-guard.test.js`. These document *why* a behavior exists (a real incident in a real private tracker) rather than anything a caller depends on — no HTTP route, CLI flag, or file path is named after that repo. Scrubbing them would lose the provenance for no interface benefit.
- **Checked and clean:** HTTP routes and payload fields, CLI subcommands/flags in `bin/*.sh`, file and directory names under `~/.vscode-terminal-bridge/` (`port`, `nodes.json`, `bin/`), and log/error strings — none of these are named after a specific consumer.

## Presence: a registry of live bridges (#55, v0.27.0+)

Two main agents in two VS Code windows couldn't tell each other exists. The transport was never the problem — each window already binds its own port and `postJson`/`getJson` with token auth already existed for the remote-node registry — **discovery** was: the single `~/.vscode-terminal-bridge/port` file collapses to one value, last writer wins, across every window. A caller in window A had no way to address window B.

`~/.vscode-terminal-bridge/bridges/<id>.json`, one file per live window, fixes that. Written on activation (and re-written whenever workspace folders change), removed on clean deactivation. `id` is a fresh `crypto.randomUUID()` per activation — **not** persisted across reloads, deliberately: a reloaded window is a new process with a new pid, and reusing an old id would let a stale entry's pid check pass by accident. The legacy single `port` file is still written alongside it, unchanged, for every existing caller — deprecated in favor of the registry for cross-window discovery, but not removed.

**Agent identity** is `terminalBridge.agentId`, a per-window setting (consistent with `terminalBridge.pipelineStateDir` above), falling back to `vscode.workspace.name` (what VS Code already shows in the title bar), falling back to the first workspace folder's basename, `null` if none resolve. Chosen over identity-at-`announce`-time because a setting survives reloads and doesn't require the caller to remember to pass it on every call.

**Self-reported status, via `/announce?status=<value>`** (`bridgectl announce <status>`), because the main agent driving a window is *not* one of the bridge-managed terminals — it's the session that spawns those, so it can't be observed the way a tab is; it has to say so itself. Reuses the same status vocabulary and `statusChangedAt`/`lastHeartbeatAt` discipline as terminal status: `statusChangedAt` moves only on a value change, `lastHeartbeatAt` moves on every call. Same honesty caveat as everywhere else in this file: this is what was last announced, not what's true now.

**Read path:** `GET /api/bridges` (`bridgectl agents`) returns every entry, this window's included (`self: true`). `bridgectl agents` deliberately does **not** go through any bridge's HTTP server — it reads `~/.vscode-terminal-bridge/bridges/` directly, which is the only way to satisfy "not cwd-dependent" without a chicken-and-egg problem: reaching a bridge via HTTP requires already knowing a port, which is exactly the thing cross-window discovery can't assume. Reading the directory works from any cwd, with zero live bridges, with no bridge reachable at all.

**Reaping is fail-closed, matching the `pidAlive`/`agentAlive` precedent above:** a registry entry is deleted only on a *confirmed*-dead pid (`isPidAlive(entry.pid) === false`), never on a stale heartbeat. `null` (unresolvable pid) is reported and left in place, not reaped — the same "unknown, never dead" rule `pidAlive` and `agentAlive` already use for terminals. This deliberately does **not** derive an "abandoned" verdict from heartbeat age the way the issue's own proposal suggested combining pid liveness with heartbeat age — this file's existing rule is that the bridge never derives a verdict from staleness, it reports the timestamp and lets the reader pick a threshold (a build legitimately runs quiet for 20 minutes; so does an agent between announces). The tradeoff this accepts — a recycled pid after a reboot reads as still-alive — is the same one `pidAlive` already accepts for terminals. Reaping happens lazily, inside every `/api/bridges` / `bridge_agents` read, rather than as a separate sweep pass: cheap, and it keeps the list accurate for whoever's asking without waiting for another window's next activation.

**Out of scope, on purpose:** any agent-to-agent messaging. This is presence only — "who is here, and what did they last say about themselves" — not a way to inject anything into another window. `send`/`nudge` still only target bridge-managed terminals within the calling process's own bridge.

## Re-index fills names, it never moves them (#64, v0.28.0+)

`reindexTerminals()` runs on window focus, on every `onDidChangeTerminalShellIntegration`, and before open/close/send lookups. Before v0.28.0 it skipped terminals that were already tracked, but not *names* that were already bound. Any new terminal whose tab name or shell cwd matched a tracked row took that name, even while the name's own terminal was still open. Tabs opened at a repo root were the exposed ones, because every VS Code task and fresh shell starts there.

The incident: `feature-agent-loop` ran in `feat-<N>` at the house.health root. A `nx run workspace:deploy-prod` task terminal opened at the same cwd and took the name. The loop's `rename`s went to the task's tab (all `|| true`, so nothing noticed), `list` reported the name `pidAlive: false` while the loop was healthy, and when the task terminal closed, `onDidCloseTerminal` deleted the row. The real tab was then untracked for good. This is the likely mechanism behind the earlier "feature-agent-loop tab name lost / title frozen" reports.

The rules now:

- **A name bound to a terminal still in `vscode.window.terminals` is never re-bound**, by either strategy. Re-index recovers a binding lost to a reload; it doesn't replace one that works.
- **`cwdToName` became `cwd → [names]`.** The old one-name-per-cwd map made a shared cwd an arbitrary pick. With more than one name at a cwd, the cwd alone doesn't bind; only a shell pid equal to exactly one row's recorded `pid` does.
- **A live recorded pid that isn't this terminal's shell vetoes a match** (both strategies). A *dead* recorded pid doesn't: a full VS Code restart revives tabs under new pids, and #54 showed the recorded pid can be a transient child. Treating a dead pid as a veto would break the ordinary reload case this function exists for. Same fail-closed shape as `pidAlive`: only positive evidence of another owner blocks.
- **`onDidCloseTerminal` already dropped only the name bound to the closed terminal.** That rule was never wrong. The hijack was what made a foreign terminal the bound one. `test/reindex-rebind.test.js` now pins both halves, and the harness fires close events for real instead of stubbing them.

Rejected: requiring a pid match for every cwd bind. It would stop the incident, but a restarted window would never re-link any tab by cwd, since every pid changes.

## Tab titles are set once at open, and never renamed (v0.29.0+)

`workbench.action.terminal.renameWithArg` renames whichever terminal is **active**. VS Code has no
rename-by-reference: `terminal.name` is read-only, and `createTerminal({ name })` only applies at
spawn. So every status change used to be show(target) → rename → restore. v0.28.1 serialized those
behind a lock and refused to rename until the target was confirmed active, and titles still landed
on the wrong tabs. Measured 2026-10-16 on dev-1: two worker tabs titled `orch-6938`. dev-2 had two
`orch-backlog` and two `6937` titles, and three tracked names didn't appear as tabs at all. The
lock only orders the bridge's own renames. It can't stop the user, or a remote window's latency,
from changing the active terminal mid-rename. And hooks fire on every tool call, with loops
renaming on every tick, so a dozen agents means a constant stream of tab switches.

So the bridge doesn't rename at all. A terminal's title is the `name` given to `createTerminal`.
`rename` and `status` keep their HTTP and CLI shapes but write the registry only (`baseLabel`,
`label`, `color`, status), and `/list` reports them exactly as before. `label` keeps its
`$(<codicon>) <baseLabel>` shape, because `agent-hosts list`, the feature agent and the
orchestrators read it. The codicon has left the *title*, not the data. Gone: `applyPresentation()`,
`withRenameLock`, `waitUntilActive`, the drift check, and the switch-and-back. (The issue named
`renameTerminal()`/`pendingRenames`. v0.28.1 had already folded those into `applyPresentation`.)

**Icon and color don't follow status either.** The issue asked for a test of whether assigning
`terminal.iconPath`/`terminal.color` on an existing, inactive terminal changes it. The answer was
taken from the shipped extension host (Insiders 1.142.0, `extensionHostProcess.js`), not from a
live window, because the in-use bridge can't be reloaded. It is conclusive anyway. The
`vscode.Terminal` handed to extensions is an object literal of getters plus
`sendText`/`show`/`hide`/`dispose`. It has no `iconPath` or `color` member, `creationOptions` is
frozen, and an assignment adds an inert JS property that never produces an RPC. Icon and color
only travel in `$createTerminal`. So `status` doesn't touch the terminal at all. This also means
the old `quiet=1` path and the post-rename color assignment never changed a tab. Both are removed,
along with re-index's color restore.

Kept for shape compatibility: `applied` on `/rename-terminal`/`/bg-task` responses (always `true`
now), `icon=` (accepted and echoed, ignored), and `/repaint`/`bridgectl repaint`. `/repaint` is now
a no-op that reports every tab with `reason: "titles-fixed"`. Showing status somewhere a human
looks is the job of the Terminal Bridge side panel (#6941, step 2), which reads the registry.

`test/title-fixed.test.js` pins it: concurrent status, label, quiet, bg-task and repaint calls on
five terminals while a sixth is active. No `renameWithArg`, no `show()`, the active terminal stays
put, every title is unchanged, and no icon or color is assigned. `test/reindex-rebind.test.js` used
renames to observe which terminal a name was bound to. It now probes with a staged `send` instead.

## Opens claim the name first, and icons must be codicon ids (#6944, v0.30.0+)

On 2026-10-16, three `bridge_open` calls reported `timed out after 2001 ms`, and each still produced
a tab. The client gave up at `curl -m 2` while the bridge carried on. #53's reuse check only saw a
name once `terminals.set` had run after `createTerminal`. A retry that landed before that point
created a second tab.

`/open-terminal` now claims the name in `pendingOpens` before anything that can await. A second open
for a claimed name waits on the claim, then runs the #53 check and gets the first open's terminal
with `reused: true`. The claim is released on the response's `close`, so every early return (400,
502) releases it without its own cleanup. A waiter whose first open failed finds nothing and creates
the terminal itself. `bridge_open` now waits 10 s.

The #53 reuse check also moved **above** the `node=` block. Below it, a reused open had already
POSTed `/run-job`, so every retry of a remote open started a second job on the worker that no tab
tailed. `test/open-overlap.test.js` caught that. It also showed that, in the harness, the old code
never produced the duplicate *tab*: nothing awaited between its check and its `set`, and
`createTerminal` joins `window.terminals` synchronously. The claim makes the guarantee structural
instead of relying on there being no await in that gap, and it closes the remote-job gap.

**Icons:** `icon` must match `[a-z0-9-]+(~spin)?`. `new vscode.ThemeIcon('🛰️')` renders as literal
`$(🛰️)` text in the tab, and callers in `agent-workflows` pass emoji. A non-matching icon is
dropped, never turned into a ThemeIcon, and echoed as `iconIgnored`. The open still succeeds,
because a missing icon is cosmetic and failing a launch over it would strand the command.
`bridge_open` prints a stderr warning, and its exit status stays 0.

## The side panel is where status went (#6943, v0.31.0+)

Once titles stopped carrying status (*Tab titles are set once at open*, above), a human had nowhere
to see it short of running `list`. The *Terminal Bridge* activity-bar view is that place. It lives in `panel.js`, not `extension.js`:
the row model, `buildRows()`, is a pure function of registry rows, so what a row shows and where it
sorts is tested without a VS Code mock (`test/panel-rows.test.js`). `createPanel()` is the thin
layer that turns rows into TreeItems. `STATUS_MAP` and `displayStatusKey` are passed in, not copied,
so the panel can't drift from what `/list` reports.

Decisions worth knowing:

- **Every registry write goes through `saveMetadata()`**, which fires the panel's refresh. Before
  this, eight call sites wrote `workspaceState` directly (heartbeat, note, output, bg-task, …).
  Hooking only `persistMetadata` would have left the panel blind to notes and heartbeats, and the
  next new writer would have had to remember. One choke point means it can't be forgotten.
- **No polling, except while something is `working`.** The panel is event-driven. The 1s re-read
  only exists so "working for 12m" in the tooltip keeps moving. It's armed from `getChildren()` and
  cleared the moment no row is `working`. An idle window costs nothing.
- **Grouping uses raw `status`; the icon uses `displayStatus`.** A `working` agent with a background
  task should still sort with the busy ones, while its icon shows the `bg-task` it's waiting on.
  The attention states are the same in both, so the person-needed group is unaffected.
- **"Newest first" means `createdAt`**, not `statusChangedAt`. Sorting by last change makes rows
  jump every time a hook fires, which is constantly. Rows from before v0.18.0 have no `createdAt`
  and sort last in their group; the bridge still doesn't invent a time for them.
- **Dropped rows use `/list`'s `live` rule** (bound in `terminals`, or a window tab of that name).
  A row whose tab is gone leaves the panel on the next refresh, even before anything deletes it
  from the registry.
- **Untracked means "not bound"**, not "name not in the registry". A duplicate tab that shares a
  tracked name but isn't the bound terminal is exactly the stray this group exists to surface.
- **A panel that fails to build must not take the HTTP server with it.** `activate()` wraps
  `createPanel` in a try/catch. Every live tab runs through the server; the panel is a view.

## The All hosts view reads a command, never another bridge (#6946, v0.32.0+)

A window that orchestrates other machines needed every host's terminals in one place. The spec
ruled out bridge-to-bridge networking: SSH stays the only way between hosts, and a public extension
can't know anyone's host layout. So the view runs `terminalBridge.hostsCommand` and renders the
JSON it prints. The bridge knows the contract in the README and nothing else. It lives in
`hosts.js`, split like `panel.js`: `buildHosts()` is pure and tested against recorded JSON
(`test/fixtures/hosts-*.json`), and rows go through `panel.buildRows()`, so a host's rows can't
drift from the Terminals view's.

Decisions worth knowing:

- **Stdout decides, not the exit code.** The first producer exits 2 when any host is down and still
  prints a full document, which is the case this view exists to show. Treating exit 2 as a failed
  run would mark the whole view stale exactly when one host drops.
- **`self` is in the contract (optional).** The spec says a row on "this window's own host" shows the
  terminal, but a bridge can't tell which host entry it is without naming hosts. The producer
  already emitted `self: true`, so the README documents it rather than the bridge guessing from
  hostnames.
- **Last good is kept per host, not just per document.** A run that fails as a whole keeps the last
  document and marks the view `stale`. A host that answers `ok: false` inside a good run keeps its
  own last good reading and terminals, with its error and that reading's age. Without the per-host
  copy, one host going down would blank its rows, because the producer sends `terminals: []` for it.
- **Runs only while visible.** The command SSHes to every host, so it runs on
  `onDidChangeVisibility` and a 30s interval, both cleared when hidden. The view's `when` clause
  hides it entirely when the setting is empty. A run is killed as a process group after 20s, so a
  hung `ssh` child goes with it. A setting change during a run queues one more run instead of
  waiting a whole interval.
- **Click never sends anything.** Another host's row opens its window with `vscode.openFolder` on
  `remoteUri`, which focuses the window if it's already open, or copies `<host> <terminal>`.
  The spec rules out sending, closing or opening terminals on another host.

## The headless bridge: one contract, two backends (#77, v0.33.0+)

On dev-1, dev-2 and watcher the bridge existed only while a Remote-SSH window from the laptop was
connected. Close the window or let the laptop sleep and `agent-hosts list` read `no bridge`, the
All hosts view went stale, and the host's loops and workers lost the bridge they report to. SSH was
never the problem; the bridge's dependence on a VS Code window was.

`headless.js` runs the bridge as a standalone process. What made that safe rather than a fork:

- **The server and the state model moved into `bridge.js`, which never requires `vscode`.** Every
  route and every registry write is one copy, and `extension.js` and `headless.js` differ only in the
  `host` they pass `startBridge()` (the interface is documented at the top of `bridge.js`). The host
  keeps a `vscode.Terminal`'s shape — `name`, `processId`, `sendText`, `show`, `dispose` — so the
  existing code needed no rewrite, only `vscode.*` swapped for `host.*`. A second copy of the
  contract would have drifted on the first feature; `test/contract.js` runs one suite against both
  backends so a drift fails CI instead.
- **Why tmux.** The backend has to give an agent a real tty (Claude Code is a TUI), outlive the
  bridge process, take keystrokes from outside, and let a person look in. tmux does all four and is
  already on every host. `node-pty` would have needed a native build per Node version and dies with
  its parent, so a bridge restart would kill every agent. `screen` can do it but its scripting
  (`-X stuff`, `hardcopy`) is clumsier and offers no bracketed paste. tmux also gives what VS Code
  never could: `capture-pane` reads the screen, hence `/output?pane=1` (a 501 on VS Code rather
  than an empty success).
- **A dedicated socket (`-L vscode-bridge`)**, so `list-sessions` is exactly the bridge's terminals:
  a person's own sessions can never be adopted, swept or killed, and their `tmux ls` stays theirs.
- **`KillMode=process` in the unit.** The tmux server is forked from the bridge and lands in the
  unit's cgroup; the default `control-group` kill would end every agent on each restart, and a
  restart is exactly when the sessions must survive.
- **After a reboot, rows are dropped, never listed.** On start the bridge asks tmux which sessions
  exist and drops every row whose session is confirmed gone ("no server running" is a confirmed
  answer). A row for a session that can't exist would be a fabricated terminal, which is the same
  rule as `null`-for-unknown timestamps. Fail-closed like `pidAlive`: if tmux can't be asked at all,
  nothing is dropped. Remote-job rows (`node`) are left to `reattachRemoteJobs`, whose ground truth is
  the worker.
- **Readiness is the cursor, not "anything printed".** A pane has no shell-integration event. The
  first version waited for any screen content and wrote the command over an rc file's error line, so
  zsh redrew the typeahead six times. A shell at its prompt leaves the cursor mid-line; startup noise
  ends in a newline. That's `cmdDelivery: "prompt"`.
- **Late writes are guarded.** `open` persists the shell pid and the delivery outcome when they
  resolve. In VS Code that is effectively instant; on tmux it is a child process away, so a `forget`
  in between had its row written back by the pid. Both writes now land only while the name is still
  bound to the terminal that produced them — which also closes the same gap on VS Code.

### `tmuxRun` ignores EPIPE on stdin (#79, v0.33.1+)

`tmuxRun` writes `input` to every tmux command's stdin. When tmux exits first (`list-sessions` with no
server yet) the write fails with EPIPE, and with no `error` listener on `child.stdin` that killed the
bridge at startup on a fresh host, restart-looping under systemd. EPIPE here is not a failure: the
result still comes from the exit code and stderr, so the listener is a no-op. `test/tmux-run-epipe.test.js`
pins it with a fake tmux that exits at once.

### The extension defers to a headless bridge

A Remote-SSH window opening on a headless host checks for a live headless bridge (a presence entry
with `backend: "tmux"`, then the port file) and, if `/ping` answers `backend: "tmux"`, serves
nothing. Two bridges on one host would split its terminals between two registries, and every
caller's port discovery would pick one at random — the multi-window ambiguity this file already
works around, made permanent. One bridge per host keeps one source of truth. The window becomes a
viewer: its Terminals panel reads the headless `/list` and a click opens `tmux attach` on the
session. Only a positive `/ping` defers; a stale port file, a dead entry or another VS Code window's
bridge all fall through to serving, because a window with no bridge is the one outcome that must
never happen. The reverse — a headless bridge deferring to a window — was rejected: the headless one
is the bridge that is always there.

**The probe retries silence (v0.33.5+).** It began as one 500 ms `/ping`. On dev-1 (2026-10-17) a
Remote-SSH window missed a headless bridge that answered a plain `curl` in 1 ms: the extension
activated at 13:35:43.9 and started its own bridge on 31417 at 13:35:47.1, and two reloads did the
same. The same `findHeadlessBridge()` run from a bare `node` on that host found 31415 at once, so
the stall belongs to the extension host's first local requests, not the bridge. The probe now waits
2 s per port and tries a silent port three times, 1 s apart. That also covers a headless bridge
caught mid-restart. A miss costs a second bridge for the window's whole life, and a hit costs
nothing, so the probe errs long. A port that answers as anything but `tmux` is settled and never
retried, so a laptop window pays nothing.

The same day showed why that restart window was not hypothetical: host-sync runs
`install-headless.sh` from cron, which sets no `USER`, so `set -u` stopped the script at
`loginctl enable-linger "$USER"`. That line comes after the restart, so the step failed, host-sync
never wrote its marker, and the bridge restarted every five minutes. The script now falls back to
`id -un`.

Out of scope here, as the issue said: installing it on the hosts (`agent-workflows`' `host-sync`)
and any `agent-hosts` change, which already reads whatever bridge answers `bridgectl.sh list`.

### The headless bridge repairs its discovery; a bridge removes only its own port files (#83, v0.33.4+)

On 2026-10-17 a window on dev-1 loaded extension 0.32.0, which predates headless mode. It started a
bridge of its own, and on dispose `removePortFiles()` unlinked every `.vscode-bridge-port` in its
folders and `~/.vscode-terminal-bridge/port` whatever they held. The headless bridge stayed up on
31415, but `bridgectl` read `bridge-unreachable` until the service was reinstalled, and a worker
opened then never got its start command. Deferring (above) can't prevent this: a host can always
meet an older extension.

- **The headless bridge repairs on a timer** (`host.repairIntervalMs`, 30 s): each folder's port
  file, the fallback and its presence entry are rewritten when missing or naming another port.
  It is the one bridge on its host, so another port in those files is wrong by definition. A VS Code
  window doesn't run it: windows sharing a fallback is last-writer-wins on purpose (*Presence*,
  above), and a repairing window would fight every other window every 30 s. Logs one line per
  repair, nothing on a healthy tick.
- **`removePortFiles()` unlinks a file only if it holds this bridge's port.** A file someone else
  has written since is theirs.
- **Skew is shown, not acted on.** `/ping` and the presence entry carry `version`; a deferring
  window logs both and puts them in the view description. It still defers: one bridge per host
  matters more than matching versions, and the viewer only reads `/list`.

## A sweep never kills a live worker (#87, v0.33.3+)

On 2026-10-17, rolling out v0.33.2 with `install-headless.sh` on dev-1 and dev-2 killed three live
Claude workers: `83` in `vscode-terminal-bridge-worktrees/` and `6963`/`6966` in
`agent-workflows-worktrees/`. `KillMode=process` kept their tmux sessions alive through the restart,
and then the bridge's own startup sweep killed them. `sweepTerminals()` took `git worktree list` from
`workspaceFolders()[0]` as the only ground truth, so a terminal in any other repo's worktree looked
stale. The window extension ran the same code.

Three changes, each enough on its own to have saved those workers:

- **Worktrees come from every repo.** `parseWorktrees()` resolves every workspace folder, the
  sibling repo of a `<repo>-worktrees` folder, and every tracked cwd to its repo with
  `git rev-parse --git-common-dir`. It dedupes by that dir and lists each repo once.
- **Fail closed per terminal.** Being unlisted is no longer enough. The cwd must also be gone from
  disk, and the shell must have no running child (`hasLiveChild`; unknown counts as running; #90 below tightened this to any live pid). A
  directory that exists proves nothing about whether someone works in it, so it is never swept.
- **The startup sweep is a dry run**, on both backends. It logs what it would close. Only an
  explicit `/sweep` closes anything, and `/sweep?dryRun=1` reports the same decision. A restart is
  the worst moment for the bridge to act on a stale view, because it is exactly when sessions it
  hasn't yet reconciled are still live.

Rejected: dropping the worktree list and deciding on cwd existence alone. A worktree whose directory
was removed by hand stays listed (`prunable`) until `git worktree prune`, so keeping the union is the
more conservative read. Also rejected: matching only `claude` children, the way `agentAlive` does. A
sweep can't tell a build or a test run from an idle shell any better than it can tell an agent, so
any child process keeps the row.

`test/sweep-multi-repo.test.js` pins it with two real repos. Against the old code it reproduces the
incident: everything outside the first folder's repo was swept, the busy shell included.

### A live pid is never swept (#90, v0.33.6+)

The watcher restarted on 2026-10-18 and swept `watch-factory` and `feature-dispatch`, both live loops in
the main checkout of a `--folder` repo, before v0.33.3's fixes reached it: the old sweep read only
`workspaceFolders()[0]`'s worktrees and closed anything unlisted. On main that exact case is already
safe (startup is a dry run; an existing cwd is never swept; `parseWorktrees()` lists a repo's main
checkout as the first `git worktree list` entry, and every `--folder` repo is read). What was left was
the issue's first requirement taken literally: an idle live shell in a removed directory, or a row whose
pid couldn't be resolved, could still be closed by an explicit `/sweep`. Now only a confirmed-dead pid
is swept (`isPidAlive(pid) === false`), the same fail-closed rule as `pidAlive`; alive and unknown are
kept and logged. `hasLiveChild` had no other caller and was removed. Cost: an idle shell left in a
removed worktree needs `close <name>`. `/sweep` is for crash leftovers, not tidying.

Rollout for 0.33.6 is the same as for any headless release: this PR's description has the per-host commands.
Deliberately untouched: port-file shutdown cleanup (#91), a separate bug in the same area.

### Port-file ownership is a write stamp, not the port (#91, v0.33.7+)

#83's "remove a file only if it holds my port" assumed distinct bridges use distinct ports. A restarted
headless bridge binds the same port (31415) as the instance it replaces, so on 2026-10-18 the old
instance's shutdown deleted the files the new one had just written, `bridgectl` read `bridge-unreachable`,
and both factory supervisors crash-looped for 35 minutes (`ExecStop=bridgectl close` failed too).

Each instance now keeps an in-memory map of the files it wrote, with each file's inode and mtime in ns
(`writePortFiles(..., stamps)`, taken right after the write), and shutdown unlinks a file only when its
stamp still matches and it still holds the port. Rejected: a pid/id inside the file, because callers
`cat` it as a bare port; a sidecar `.owner` file, which litters every workspace and git status. A stamp
costs nothing on disk. A rewrite by another instance changes the mtime even with identical content.
Side effect: removal covers every file this instance wrote, including a folder since removed from the
workspace, instead of only the current folders.

Second half: `_bridge_active` returned "no bridge" when every port file was gone, though the port
answered. Files are discovery hints, not evidence of absence, so with no file it now asks `/ping` on the
port it would resolve anyway (1 s, default 31415) and only then gives up. Cost: one curl per call when
no bridge exists anywhere, only on the path that used to return 1 immediately.

Deliberately not changed: the startup race itself (old instance still alive while the new one writes).
The stamp makes its outcome harmless; the headless repair timer (#83) also re-writes missing files.

## A write has three ways not to succeed, and `delivered` is observed (#6561, v0.36.0+)

A `send` to a finished worker tab reported `submitted` and was never read, and the same night a
14 s send returned ok to a client that had given up at 5 s and printed `bridge-unreachable`. The
orchestrator re-sent on that, and `worker-question`'s `deliver` does the same: the text arrives twice.
"Unreachable" was carrying two facts, so the client now says which.

- **One classifier, `_bridge_write`,** for open, send, nudge, status and close: exit `1` refused (the
  bridge answered no), `3` unreachable, `5` unconfirmed. Unreachable needs **no connection and a
  failing `ping`**: curl's `time_connect` is the evidence that the request reached the bridge, so a
  timeout after connecting is `5` and never `3`. `4` was already `stage`'s unsupported-by-bridge, so
  unconfirmed took `5`. Client timeouts now exceed the extension's own submit time (send/nudge 30 s).
- **`status` lost its `|| true`;** the hook path (`bridge_hook_status`) absorbs the code instead, since a
  hook that exits non-zero can block the turn. Cost: `open`/`close`/`status` with no bridge now exit
  `3` rather than silently `0`. `close` keeps `0` for `row-removed` and `not-tracked`.
- **`delivered` comes only from a `UserPromptSubmit` hook** (`hook-prompt` -> `/prompt-submitted`),
  firing after `lastSendAt`. Every other delivery value says what was written; this one says a turn
  began. It also fires for a person typing in the tab, and that is accepted: a turn began either way.
  An unwired hook leaves the old values, so the claim never gets stronger than the evidence.
- **`no-shell`** is `timeout` plus a process id that never resolved. A tab that never produced a shell
  was previously indistinguishable from a slow one.
- A dead terminal's row was already removed by `close` (v0.19.0, `row-removed`); `test/close.test.js` pins it.

Rejected: making the server dedupe a retried send. The client cannot tell a retry from a new message
with the same text, and `5` already hands the caller the information it needs to check `list`.

## Key endpoints

All endpoints are GET with query-string params (not POST/JSON — see `bridge.js`).

| Endpoint | Purpose |
|----------|---------|
| `/open-terminal` | Open a named terminal in a given cwd (`cmd=` inline, or `cmdFile=` to run a command from a file) |
| `/close-terminal` | Close a named terminal (falls back to PID kill if registry desynced; always reconciles the registry row) |
| `/forget-terminal` | Drop a tracked registry row without touching any process |
| `/rename-terminal` | Record a terminal's label / status in the registry via `status=` (or `label=`, or `quiet=1`) — never renames the tab |
| `/list` | Query tracked terminals (name, cwd, status, pid, live, timestamps, background work) |
| `/bg-task` | Report outstanding background work (`op=start|end|clear`) — a dimension of its own, not a status |
| `/send-text` | Inject text into an already-running tracked terminal (`text=` or `textFile=`); a headless worker (`bridgectl worker`, `mode:"headless"` on `/list`) gets it in its inbox instead (`delivery:"inbox"`) |
| `/nudge-terminal` | Bare Enter — releases a paste left staged in the target's input box (refused on a headless worker) |
| `/heartbeat` | Stamp `lastHeartbeatAt` and nothing else — a headless worker calls it from its agent's event stream |
| `/worker-permission` | A headless worker's escalated permission prompt: read it (no `behavior=`), or answer with `behavior=allow` or `behavior=deny` |
| `/set-note` · `/note` · `/clear-note` | A worker's short handoff for its orchestrator (`text=` / `textFile=`) |
| `/set-output` · `/output` · `/clear-output` | Read-back: the turn's final assistant text, pushed in by a Stop hook |
| `/set-fields` | Merge caller-owned `key=value` fields into a row (`key=` removes one, `clear=1` all) — never interpreted; returned on `/list` |
| `/set-pr` | Record a PR url on a tracked terminal (`name=`, `url=`) — advisory, last write wins |
| `/announce` | Presence: self-reported status for this window's main agent (`status=`), written into its `bridges/<id>.json` entry |
| `/api/bridges` | Presence: every live window's registry entry, this one included — reads `~/.vscode-terminal-bridge/bridges/`, reaping only confirmed-dead pids |
| `/sweep` | Dispose terminals whose cwd is gone from disk, listed by no repo, with nothing running (`dryRun=1` reports only; startup is always a dry run) |
| `/add-folder` / `/remove-folder` | Attach/detach a workspace folder |
| `/reindex` | Re-link open terminals to persisted metadata |
| `/repaint` | No-op since v0.29.0 (titles are fixed at open); kept so callers don't break |
| `/ping` | Health check — returns port, pid, workspace folders, `backend` (`vscode` \| `tmux`) |

## Calling it — use the bundled CLI, not raw curl

Don't hand-roll curl calls. The extension bundles `bin/vscode-bridge.sh` + `bin/bridgectl.sh` and writes them to `~/.vscode-terminal-bridge/bin/` on every activation, so the calling convention (port discovery, GET param shapes, status-map values) stays in sync with whatever extension version is installed:

```bash
bash ~/.vscode-terminal-bridge/bin/bridgectl.sh open <name> <cwd> [cmd] [icon] [color]
bash ~/.vscode-terminal-bridge/bin/bridgectl.sh status <name> <state>
bash ~/.vscode-terminal-bridge/bin/bridgectl.sh send <name> <text>|--text-file=<path> [--submit-delay=<ms>]
bash ~/.vscode-terminal-bridge/bin/bridgectl.sh nudge <name> [--force]
bash ~/.vscode-terminal-bridge/bin/bridgectl.sh close <name>
bash ~/.vscode-terminal-bridge/bin/bridgectl.sh forget <name>
bash ~/.vscode-terminal-bridge/bin/bridgectl.sh repaint
bash ~/.vscode-terminal-bridge/bin/bridgectl.sh note set <text>|--text-file=<path> [--name=<name>]
bash ~/.vscode-terminal-bridge/bin/bridgectl.sh note get <name>
bash ~/.vscode-terminal-bridge/bin/bridgectl.sh output <name> [--n=<1..3>]
bash ~/.vscode-terminal-bridge/bin/bridgectl.sh bg-task {start|end|clear} [--name=<name>]
bash ~/.vscode-terminal-bridge/bin/bridgectl.sh pr <name> <url>
bash ~/.vscode-terminal-bridge/bin/bridgectl.sh stage <name> <key> [--detail <text>] | stage <name> --clear
bash ~/.vscode-terminal-bridge/bin/bridgectl.sh fields <name> key=value [key=value...] | fields <name> --clear
bash ~/.vscode-terminal-bridge/bin/bridgectl.sh announce <status>
bash ~/.vscode-terminal-bridge/bin/bridgectl.sh agents
bash ~/.vscode-terminal-bridge/bin/bridgectl.sh hook-status <status> [--name=<name>]
bash ~/.vscode-terminal-bridge/bin/bridgectl.sh scaffold --backend {cline|claude} [--dir=<repo>]
bash ~/.vscode-terminal-bridge/bin/bridgectl.sh scaffold --backend claude --apply [--settings=<path>]
```

Source of these scripts is `bin/` in this repo — edit there, not the installed copy under `~/.vscode-terminal-bridge/`.

## Scaffolding Claude hooks: `--apply` merges, printing documents (v0.24.0+)

`scaffold --backend claude` prints the target state; `--apply` computes the delta and merges it into `settings.json` (default `~/.claude/settings.json`, `--settings=` for a project one). Upgrading a real install came down to one missing `Stop` entry, found by hand-reading a file whose existing hooks were pre-v0.13 inline curl — mechanical work, and every step a chance to clobber something working (#47).

Additive per event (an existing group keeps its hooks; ours is appended as its own group, never inheriting a `matcher` we don't understand), idempotent on the exact command string, reporting added/already-present per event, backing up to `<settings>.bak`, and **refusing outright on malformed JSON** — a `settings.json` that doesn't parse disables every setting in it, so a partial write is worse than no write. Both paths render from one spec (`_bridge_claude_hook_spec`) so they can't drift.

## Status codicons (stored in `label` by rename-terminal `status=`)

| Status | Icon | Color |
|--------|------|-------|
| `working` | spinning loader | cyan |
| `idle` | pause | green |
| `error` | error | red |
| `needs-input` | bell | yellow |
| `subagent` | array symbol | magenta |
| `task-done` | checkmark | green |
| `bg-task` | server process | blue |

`bg-task` and `task-done` are routed to the background-work dimension when sent as `status=` — see above.

## Spawning a named terminal

```bash
bash ~/.vscode-terminal-bridge/bin/bridgectl.sh open my-task \
  /path/to/worktree-or-repo \
  "some-command --with-args" \
  "" terminal.ansiMagenta
```

## Remote jobs (offloading to a worker node)

A long-running job (e.g. a multi-hour local LLM generation) can run on a separate machine — a Mac Mini, a homelab VM, anything reachable over the LAN — instead of blocking the laptop, while still showing up as a normal terminal tab with a status icon in VS Code.

**How it works:** `bin/worker.js` is a standalone, dependency-free Node daemon — it does **not** depend on `vscode` and runs headless on the worker machine (there's no VS Code window there to host an extension). The laptop's `/open-terminal` gains a `node=` param: instead of running `cmd` locally, it POSTs the job to the named worker, which:
1. Fetches the configured ref (default `main`) and resolves it to a SHA.
2. Cuts a fresh `git worktree` at that SHA under `<repo>-worktrees/<jobId>` — every job is guaranteed to start from current main, and concurrent jobs never collide.
3. Runs the command inside an [rmux](https://rmux.io/) session (a tmux-compatible, scriptable multiplexer), so the job survives the laptop sleeping or VS Code closing.

The laptop still opens a local terminal tab for the job — it runs `bridge-tail.sh <node> <jobId>` instead of the real command, polling the worker's `/job-status` and driving the tab's icon via the existing `/rename-terminal?status=` mechanism. The job looks and feels local even though it isn't. On a window reload, terminals tracked with a `node`/`jobId` in their persisted metadata are reattached automatically if the remote job is still running.

### Setting up a worker node

1. Clone this repo onto the worker machine; this becomes its canonical `WORKER_REPO_DIR`.
2. Generate a token: `openssl rand -hex 32`.
3. Run the daemon with env vars set:

   ```bash
   WORKER_TOKEN=<token> WORKER_REPO_DIR=/path/to/clone node bin/worker.js
   ```

   Put this under launchd (`KeepAlive: true`, `RunAtLoad: true`) so it survives crashes/reboots. `WORKER_PORT` defaults to `31416`.

4. On the laptop, add the node to `~/.vscode-terminal-bridge/nodes.json` (`chmod 600` it — it holds a bearer token):

   ```json
   { "m1": { "host": "192.168.1.50", "port": 31416, "token": "<same token>" } }
   ```

5. Sanity check before trusting it: `bash ~/.vscode-terminal-bridge/bin/bridgectl.sh ping --node m1`.

### Running a job on a node

```bash
bash ~/.vscode-terminal-bridge/bin/bridgectl.sh open llm-gen /any/local/path \
  "run-the-long-job.sh" --node=m1
```

### Job lifecycle / cleanup

- A job's worktree is **auto-removed** on successful completion (`exit code 0`).
- A **failed** job's worktree is left in place for manual inspection — `git worktree remove` it yourself, or `POST /sweep-job?id=<jobId>` to the worker, once you're done debugging.
- To inspect a stuck/running job directly: SSH into the worker and run `rmux attach -t <jobId>`.

## Key file

`bridge.js` — the bridge: registry, HTTP server and every route, shared by both entry points. `extension.js` — the VS Code entry point and backend; the side panel is `panel.js`, the All hosts view `hosts.js`. `headless.js` — the headless entry point and its tmux backend. No build step required. `bin/worker.js` is the separate, `vscode`-free worker daemon described above.

## Merging is a workflow, and CI runs on one small runner (#7261)

Every bridge PR used to end at a hand-merge. `pr-merge.yml` + `.github/scripts/pr-merge.sh` now squash-merge a PR carrying `integrate:ready` with green `test`/`version` jobs, a green `review/agent` (if any), and not a draft. The README's *Merging* section is the contract. Decisions:

- **A self-contained script, not agent-workflows' `bin/pr-merge`.** That one reads per-project env files and a CI-run classifier from a private repo; a public repo can't depend on it, and this repo has two checks, so reading check-runs by name is enough. The decision logic (order of checks, `--match-head-commit`) is the same.
- **Fork PRs never touch the runner.** A self-hosted runner on a public repo is arbitrary code execution for whoever opens a PR. `version-check` jobs carry `head.repo.full_name == github.repository`, `pr-merge` checks out `main` rather than the PR, and the script refuses a cross-repo PR. The fork approval policy is `all_external_contributors`.
- **`MERGE_TOKEN` is optional but needed for releases.** A merge by `GITHUB_TOKEN` doesn't start `release.yml`; a PAT's does. Without it the merge works and `release` must be dispatched by hand.
- **No `merge:sol` hold** (house.health#18271). The hold read the issue a PR closes, which lives in a
  private tracker `MERGE_TOKEN` cannot reach, so every such PR was blocked. The standing rule since
  2026-12-25 is that nothing holds a green, reviewed PR for a person, and agent-workflows' `bin/pr-merge`
  had already dropped the label, so the hold and its issue read were removed rather than the token
  widened. Closing the other repo's issue after the merge still needs write access there.
- **One runner, labels `[self-hosted, bridge]`**, sized small: the repo has no npm dependencies, CI needs Node and tmux.

## Releasing (#6952, v0.29.0+)

**Every PR that changes shipped code bumps `version` in `package.json`: patch for a fix, minor for new behaviour or a new endpoint. Merging publishes it.** Nothing else is needed, and nothing commits back to `main`.

- `.github/workflows/version-check.yml` runs on every PR to `main`: `npm test`, plus `.github/scripts/version-check.js`, which fails when the PR changes a shipped file and the version isn't semver-greater than the highest `v*` tag. "Shipped" is anything `.vscodeignore` doesn't exclude, so `*.md`, `test/**`, `.claude/**` and `.github/**` are exempt. Changing `.vscodeignore` itself counts as shipped, because it changes what goes into the VSIX.
- `.github/workflows/release.yml` runs on every push to `main`. If `v<version>` has no tag it packages the VSIX, pushes an annotated tag and creates the GitHub Release with `terminal-bridge-<version>.vsix` attached and notes generated from the PRs merged since the previous tag. If the version is already released it does nothing, so docs-only merges and re-runs are no-ops.

Why the bump lives in the PR rather than in a release job that bumps and commits: a workflow that pushes to `main` races every other merge and needs a token that can bypass branch protection. The PR's author also knows whether the change is a fix or new behaviour; a workflow would have to guess. Before this, releases happened only when someone ran `.claude/commands/release.md` by hand, so `main` reached 0.28.1 while the latest release was still v0.27.0, and #71 documented itself as v0.29.0 without ever bumping. The first automated release shipped all of that as v0.29.0.

**Main is checked against the last tag too.** `version-check.yml` only sees a PR's diff, so it can't catch shipped code that reached `main` without a bump, and `release.yml` treats an already-released version as a no-op. That is how the #67 Stop-hook fix sat on `main` while installed copies stayed on `0.28.0`: nothing failed. `release.yml` now runs `version-check.js --since-tag` on every push, which diffs the highest `v*` tag against `HEAD` and goes red when shipped files changed and the version didn't move. It reports; it never bumps or tags, for the reason above.

One recovery case is handled: a run that pushed the tag and then failed is finished by a re-run, as long as the tag still points at the commit being built. A tag at some other commit with no release is left alone with a warning, because packaging `HEAD` under it would publish code the tag doesn't contain. `.claude/commands/release.md` is the manual backup for that and for a workflow outage.

To build a VSIX locally: `npx @vscode/vsce package --skip-license`. Install in VS Code: `Extensions → ... → Install from VSIX`.
