#!/usr/bin/env bash
# VS Code Terminal Bridge helpers for Paloma skills.
#
# All functions silently no-op when the bridge isn't reachable — either VS Code
# isn't running, the extension isn't installed, or the current shell can't see
# a .vscode-bridge-port file. Works from interactive VS Code terminals, Zed,
# JetBrains, iTerm, AND agent-spawned shells (which don't set $TERM_PROGRAM).
#
# This file is bundled with and written to disk by the sdo.terminal-bridge
# extension itself (see bridge.js's writeBundledCli()) so every consuming
# repo calls one canonical, version-matched copy instead of vendoring its own.
# Edit the copy in this repo's bin/, not the one under ~/.vscode-terminal-bridge/.
#
# Designed for sdo.terminal-bridge v0.7.0+ which handles focus preservation
# and CLAUDE_TAB_NAME injection upstream, and accepts quiet=1 on
# /rename-terminal. Older bridges still work; the helpers just lose those
# niceties.
#
# v0.12.x adds two robustness wins the helpers lean on: /close-terminal now
# falls back to killing the persisted shell PID when the in-memory registry
# has desynced (reload / multi-window / host restart), so bridge_close lands
# even on a zombie tab; and /sweep disposes terminals whose cwd no longer maps
# to a live `git worktree list` entry (exposed here as bridge_sweep, used after
# worktree removal to clear orphaned tabs). Both no-op on older bridges.
#
# Usage (from a skill):
#   . ~/.vscode-terminal-bridge/bin/vscode-bridge.sh
#   bridge_open  "$TAB_NAME" "$WORKTREE_DIR" "$CMD"
#   bridge_status "$TAB_NAME" working
#   bridge_status "$TAB_NAME" pr-open
#   bridge_close "$TAB_NAME"

# ---- internals ----------------------------------------------------------

# Walk up from $1 (default $PWD) looking for .vscode-bridge-port. Falls back
# to 31415 (v0.5.0 hardcoded port) so older bridge installs keep working.
#
# Uses POSIX parameter expansion (${dir%/*}) instead of `dirname`, and the
# shell built-in `read` instead of `cat`, so this works even when the
# calling shell has a stripped PATH missing /bin or /usr/bin (agent-spawned
# subshells in Claude Code's Bash tool sometimes do).
_bridge_port() {
  # Prefer the port pinned by the window that spawned this terminal (set by
  # the extension on every bridge_open). This is the only reliable signal
  # when the same multi-root workspace is open in more than one VS Code
  # window — each window overwrites the same shared .vscode-bridge-port file
  # in the folders it sees, so that file can point at a *different* window's
  # server than the one that actually owns this shell.
  if [ -n "${VSCODE_BRIDGE_PORT:-}" ]; then
    echo "$VSCODE_BRIDGE_PORT"
    return
  fi
  local dir="${1:-$PWD}"
  # If $1 is relative, resolve it via cd; on failure fall back to PWD rather
  # than aborting, so the helper still works in a stripped-PATH shell.
  if [ "${dir#/}" = "$dir" ]; then
    dir=$(cd "$dir" 2>/dev/null && pwd) || dir="$PWD"
  fi
  while [ -n "$dir" ] && [ "$dir" != "/" ]; do
    if [ -f "$dir/.vscode-bridge-port" ]; then
      # Read the port via shell built-in to avoid depending on /bin/cat.
      local port
      IFS= read -r port < "$dir/.vscode-bridge-port"
      echo "$port"
      return
    fi
    # POSIX parent-dir without calling `dirname`.
    case "$dir" in
      */*) dir="${dir%/*}" ;;
      *)   dir="" ;;
    esac
  done
  # User-level fallback written by the extension on every activation (v0.16.0+),
  # for callers whose $PWD is outside any workspace folder. Consulted only after
  # the walk-up fails, so a window-local port file still wins where one exists —
  # this file carries the same multi-window ambiguity as the shared workspace
  # one, and is a better guess than the hardcoded default below, not a
  # replacement for VSCODE_BRIDGE_PORT.
  if [ -f "$HOME/.vscode-terminal-bridge/port" ]; then
    local fallback_port
    IFS= read -r fallback_port < "$HOME/.vscode-terminal-bridge/port"
    if [ -n "$fallback_port" ]; then
      echo "$fallback_port"
      return
    fi
  fi
  echo 31415
}

_bridge_active() {
  # Interactive VS Code terminal: $TERM_PROGRAM tells us directly.
  [ "${TERM_PROGRAM:-}" = "vscode" ] && return 0
  # A bridge-spawned terminal (or a subshell descended from one) always has
  # this pinned by the extension — see the VSCODE_BRIDGE_PORT note above.
  [ -n "${VSCODE_BRIDGE_PORT:-}" ] && return 0
  # Agent-spawned shells (Claude Code hooks, sub-agents) don't inherit
  # $TERM_PROGRAM, but the bridge writes .vscode-bridge-port into each
  # workspace folder while it's running. If we can find one walking up
  # from $PWD, the bridge is reachable.
  local dir="$PWD"
  while [ -n "$dir" ] && [ "$dir" != "/" ]; do
    [ -f "$dir/.vscode-bridge-port" ] && return 0
    case "$dir" in
      */*) dir="${dir%/*}" ;;
      *)   dir="" ;;
    esac
  done
  # Last resort: the user-level port file the extension writes on every
  # activation (v0.16.0+). The walk-up above only succeeds when $PWD happens to
  # sit under a workspace folder — an agent shell that cd'd to /tmp, a scratch
  # dir, or anywhere else outside the tree would otherwise conclude "no bridge"
  # while the server is running perfectly well. cwd is not evidence about
  # whether a local HTTP server exists.
  [ -f "$HOME/.vscode-terminal-bridge/port" ] && return 0
  # No file anywhere (#91): a restarting bridge can briefly leave none, or a
  # bridge on an older version removed them, while the server answers fine.
  # Files are discovery hints, not proof of absence, so ask the port we would
  # resolve anyway (the default 31415 when nothing pins another).
  case "$(curl -sf -m 1 "http://127.0.0.1:$(_bridge_port)/ping" 2>/dev/null)" in
    *'"ok":true'*|*'"ok": true'*) return 0 ;;
  esac
  return 1
}

# ---- public API ---------------------------------------------------------

# All requests use `curl --get --data-urlencode` so we don't depend on
# `python3` for URL encoding — agent-spawned subshells sometimes have a
# stripped PATH and python3 isn't reachable.

# bridge_ping [port] — returns 0 if bridge is reachable, 1 otherwise.
bridge_ping() {
  _bridge_active || return 1
  local port="${1:-$(_bridge_port)}"
  curl -fsS -m 1 "http://127.0.0.1:${port}/ping" >/dev/null 2>&1
}

# _bridge_write <path> <max-seconds> <curl --get args...> (#6561)
#
# One client for every write (open, send, nudge, status, close), because a write
# has three different ways to not succeed and callers must be able to tell them
# apart. Sets _BRIDGE_OUT to the bridge's reply (when there was one) and returns:
#
#   0  ok          the bridge answered ok:true
#   1  refused     the bridge answered, and the answer was no (body in _BRIDGE_OUT)
#   3  unreachable no connection was made AND `ping` fails too
#   5  unconfirmed the request was sent and no reply came back in time. The
#                  write MAY have happened: never retry it blind, and never read
#                  it as "not sent". (4 stays `stage`'s unsupported-by-bridge.)
#
# A timeout used to print bridge-unreachable even though the text was delivered
# (a send took 14 s against a 5 s limit); callers that retried on it pasted the
# same message twice. curl reports whether it ever connected via time_connect,
# which is the evidence that separates "never reached" from "reached, no reply".
_BRIDGE_OUT=""
_bridge_write() {
  local path="$1" max="$2"; shift 2
  local port raw rc=0 meta connected
  port=$(_bridge_port)
  max="${VSCODE_BRIDGE_WRITE_MAX:-$max}"   # test knob: lets a suite wait out a timeout in ms, not 30 s
  # -sS, not -fsS: a 4xx body ({"ok":false,"reason":...}) is the refusal.
  raw=$(curl -sS -m "$max" --connect-timeout 3 -w '\n%{http_code} %{time_connect}' \
    --get "$@" "http://127.0.0.1:${port}${path}" 2>/dev/null) || rc=$?
  meta="${raw##*$'\n'}"
  _BRIDGE_OUT="${raw%$'\n'*}"
  [ "$raw" = "$meta" ] && _BRIDGE_OUT=""
  if [ "$rc" -eq 0 ]; then
    case "$_BRIDGE_OUT" in
      *'"ok":true'*) return 0 ;;
      *) return 1 ;;
    esac
  fi
  connected="${meta#* }"
  _BRIDGE_OUT=""
  case "$connected" in
    0|0.0|0.000|0.000000|"") connected=0 ;;  # time_connect is 0 only when no connect happened; loopback is ~0.0002
    *) connected=1 ;;
  esac
  if [ "$connected" = 0 ] && ! bridge_ping "$port"; then
    return 3
  fi
  return 5
}

# _bridge_write_report <rc> — print the JSON for the rc's outcome and return
# it. Refused prints the bridge's own body, the others a fixed one.
_bridge_write_report() {
  case "$1" in
    0|1) _bridge_emit_json "$_BRIDGE_OUT" ;;
    3)   echo '{"ok":false,"reason":"bridge-unreachable"}' ;;
    5)   echo '{"ok":false,"reason":"unconfirmed","detail":"sent; no reply before the client timed out - the write may have happened"}' ;;
  esac
  return "$1"
}

# bridge_ping_node <node-name> — checks a worker registered in
# ~/.vscode-terminal-bridge/nodes.json directly (bypasses the local bridge
# entirely). Returns 0 if reachable, 1 otherwise. Use this once after adding
# a node to nodes.json, before trusting it with real jobs.
bridge_ping_node() {
  local node_name="$1"
  local nodes_file="$HOME/.vscode-terminal-bridge/nodes.json"
  local line
  line=$(node -e '
    const fs = require("fs");
    const reg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const cfg = reg[process.argv[2]];
    if (!cfg) process.exit(1);
    console.log(`${cfg.host} ${cfg.port} ${cfg.token}`);
  ' "$nodes_file" "$node_name") || return 1
  local host port token
  read -r host port token <<< "$line"
  curl -fsS -m 2 -H "Authorization: Bearer $token" "http://$host:$port/ping" >/dev/null 2>&1
}

# bridge_open <name> <cwd> [cmd] [icon] [color] [--node=<name>] [--ref=<ref>] [--cmd-file=<path>]
#
# Bridge v0.7.0+ exports CLAUDE_TAB_NAME automatically and preserves focus by
# default on open. No prefix or focus-handling needed here.
#
# --node=<name> offloads <cmd> to a worker (bin/worker.js) registered in
# ~/.vscode-terminal-bridge/nodes.json instead of running it in this window.
# The local tab becomes a live proxy onto the remote job — see bridge-tail.sh.
#
# --cmd-file=<path> — for long or quote-heavy commands (e.g. a multi-hundred
# character agent kickoff prompt) that don't reliably survive shell-quoting +
# URL-encoding + re-parsing by the terminal's shell as one inline string.
# Write the command to <path> and pass this instead of a positional cmd; the
# bridge runs `bash <path>` in the terminal instead.
bridge_open() {
  _bridge_active || { echo "bridge_open: bridge unreachable (no port file, no /ping)" >&2; return 3; }
  local name="$1" cwd="$2"; shift 2
  local cmd="" icon="" color="" node="" ref="" cmdFile=""
  local positional=()
  for arg in "$@"; do
    case "$arg" in
      --node=*)     node="${arg#--node=}" ;;
      --ref=*)      ref="${arg#--ref=}"   ;;
      --cmd-file=*) cmdFile="${arg#--cmd-file=}" ;;
      *)            positional+=("$arg")  ;;
    esac
  done
  cmd="${positional[0]:-}"; icon="${positional[1]:-}"; color="${positional[2]:-}"

  local port
  port=$(_bridge_port "$cwd")
  set -- --data-urlencode "name=$name" --data-urlencode "cwd=$cwd"
  [ -n "$cmd" ]     && set -- "$@" --data-urlencode "cmd=$cmd"
  [ -n "$cmdFile" ] && set -- "$@" --data-urlencode "cmdFile=$cmdFile"
  [ -n "$icon" ]  && set -- "$@" --data-urlencode "icon=$icon"
  [ -n "$color" ] && set -- "$@" --data-urlencode "color=$color"
  [ -n "$node" ]  && set -- "$@" --data-urlencode "node=$node"
  [ -n "$ref" ]   && set -- "$@" --data-urlencode "ref=$ref"
  local response rc=0
  # 10s, not 2s (#6944): open can outlast 2s (a node= round-trip), and a client
  # that gave up and retried is how one name used to get two tabs.
  _bridge_write /open-terminal 10 "$@" || rc=$?
  response="$_BRIDGE_OUT"
  case "$rc" in
    0) : ;;
    1) echo "bridge_open: refused: $response" >&2; return 1 ;;
    3) echo "bridge_open: bridge unreachable on port $port" >&2; return 3 ;;
    *) echo "bridge_open: unconfirmed: no reply from port $port in 10s; the tab may exist - check list before retrying" >&2; return 5 ;;
  esac
  # Not a failure — the tab opened — but the icon was not a codicon id.
  case "$response" in
    *'"iconIgnored"'*) echo "bridge_open: icon '$icon' is not a codicon id ([a-z0-9-]+(~spin)?); opened without it" >&2 ;;
  esac
}

# bridge_list — query all bridge-tracked terminals as JSON:
# {ok, terminals:[{name, cwd, label, status, node, jobId, pid, live}]}.
# Bridge v0.15.0+; older bridges 404 and this prints nothing / returns 1.
# bridge_list — unlike the mutating commands, this is a *query*, so it must not
# no-op silently. An empty stdout with exit 0 is indistinguishable from "the
# bridge is up and tracking zero terminals", which makes a dead or unregistered
# terminal look identical to a healthy empty list. Callers that poll this to
# decide whether an agent terminal is still alive read that silence as fact.
# So: emit a structured error and exit non-zero when we can't reach the bridge.
# The mutating commands (open/close/status/rename/sweep) keep the silent no-op —
# hooks call those outside VS Code and shouldn't fail under `set -e`.
bridge_list() {
  if ! _bridge_active; then
    echo '{"ok":false,"reason":"bridge-unreachable"}'
    return 1
  fi
  local port
  port=$(_bridge_port)
  local out
  if ! out=$(curl -fsS -m 2 "http://127.0.0.1:${port}/list" 2>/dev/null); then
    echo '{"ok":false,"reason":"bridge-unreachable"}'
    return 1
  fi
  echo "$out"
}

# bridge_send <name> [text] [--text-file=<path>] [--no-submit] [--force] [--mode=auto|paste|literal|join] [--submit-delay=<ms>]
#
# Deliver text into an ALREADY-RUNNING tracked terminal (bridge v0.17.0+) —
# the nudge/unblock path that doesn't restart the session the way a
# close + re-open does.
#
# Loud, not silent: like bridge_list, this is a delivery with a caller-visible
# outcome, so an unreachable bridge, an unknown name, or a dead terminal all
# exit non-zero with a reason on stdout. Orchestrators branch on that.
#
# --text-file=<path> injects the file's CONTENTS. This is NOT bridge_open's
# --cmd-file (which runs `bash <file>`) — use it for multi-line, quote-heavy,
# or long prose, which is also the only reliable path for payloads big enough
# to strain an inline GET.
#
# Newlines: multi-line payloads go over as one bracketed paste and are
# submitted once, so a three-paragraph message arrives as a single prompt
# rather than three truncated ones. --mode=join collapses newlines to spaces
# instead, for a target that doesn't honour bracketed paste.
#
# Exit 0 means "written to the terminal", NOT "read and acted on" — the text
# queues in the buffer if the target is mid-execution. To confirm receipt,
# compare lastSendAt against lastHeartbeatAt in bridge_list (bridge v0.20.0+):
# a heartbeat NEWER than the send means the agent has acted since your text
# landed. A status transition is not a substitute — hooks fire on tool calls,
# so status lags pickup, and a transition can't be attributed to your send.
#
# `delivery` in the response (bridge v0.24.0+) says how much that exit 0 is
# worth. `submitted` is the direct path — text and Enter written back to back,
# no placeholder in between. `submit-unverified` is the bracketed-paste path:
# the Enter was written after a delay (--submit-delay=<ms>, default 250) to let
# the TUI register its `[Pasted text #N]` placeholder, but the bridge cannot
# see whether the widget took it, and against a busy target it sometimes does
# not (#48). submit-unverified plus a heartbeat older than lastSendAt is a
# message stranded in the input box: `bridgectl nudge <name>` sends the bare
# Enter that clears it. --mode=join avoids the placeholder path entirely at the
# cost of collapsing the payload to one line.
bridge_send() {
  if [ "$#" -lt 1 ]; then
    echo '{"ok":false,"reason":"usage: bridgectl.sh send <name> <text>|--text-file=<path> [--no-submit] [--force] [--mode=auto|paste|literal|join] [--submit-delay=<ms>]"}' >&2
    return 2
  fi
  local name="$1"; shift
  local text="" textFile="" submit=1 force=0 mode="" submitDelay=""
  for arg in "$@"; do
    case "$arg" in
      --text-file=*)    textFile="${arg#--text-file=}" ;;
      --mode=*)         mode="${arg#--mode=}" ;;
      --submit-delay=*) submitDelay="${arg#--submit-delay=}" ;;
      --no-submit)      submit=0 ;;
      --force)          force=1 ;;
      *)                text="$arg" ;;
    esac
  done

  if [ -z "$text" ] && [ -z "$textFile" ]; then
    echo '{"ok":false,"reason":"no-text"}'
    return 2
  fi
  # The extension reads --text-file itself, so the path must be absolute and
  # readable from the extension host, not just from this shell's cwd.
  if [ -n "$textFile" ]; then
    case "$textFile" in
      /*) : ;;
      *)  textFile="$PWD/$textFile" ;;
    esac
    if [ ! -r "$textFile" ]; then
      echo '{"ok":false,"reason":"text-file-unreadable"}'
      return 2
    fi
  fi

  if ! _bridge_active; then
    echo '{"ok":false,"reason":"bridge-unreachable"}'
    return 3
  fi
  set -- --data-urlencode "name=$name"
  [ -n "$textFile" ] && set -- "$@" --data-urlencode "textFile=$textFile"
  [ -z "$textFile" ] && set -- "$@" --data-urlencode "text=$text"
  [ -n "$mode" ]     && set -- "$@" --data-urlencode "mode=$mode"
  [ -n "$submitDelay" ] && set -- "$@" --data-urlencode "submitDelayMs=$submitDelay"
  [ "$submit" = "0" ] && set -- "$@" --data-urlencode "submit=0"
  [ "$force" = "1" ]  && set -- "$@" --data-urlencode "force=1"

  # 30s (#6561): a paste send measured 14 s on a busy host. The client must
  # outwait the extension's own submit and verify time, or a delivered send
  # reads as a failure and its caller sends it again.
  local rc=0
  _bridge_write /send-text 30 "$@" || rc=$?
  _bridge_write_report "$rc"
}

# bridge_nudge <name> [--force] — send a bare Enter into a tracked terminal.
#
# The recovery half of #48. A multi-line send to a busy target can leave its
# payload parked in the input box as a collapsed `[Pasted text #N]` placeholder
# that no amount of waiting consumes; one Enter releases it. Re-sending the
# text instead would duplicate the message if the paste HAD landed, which is
# why this exists as its own verb.
#
# Loud like bridge_send: an unreachable bridge, an unknown name, or a refusal
# at a prompt state all exit non-zero with the reason on stdout. Refused at
# needs-input/permission because a bare Enter there picks the highlighted
# menu option; --force overrides.
bridge_nudge() {
  local name="${1:-}"; shift || true
  local force=0
  for arg in "$@"; do
    case "$arg" in
      --force) force=1 ;;
      *)       : ;;
    esac
  done
  if [ -z "$name" ]; then
    echo '{"ok":false,"reason":"usage: bridgectl.sh nudge <name> [--force]"}' >&2
    return 2
  fi

  if ! _bridge_active; then
    echo '{"ok":false,"reason":"bridge-unreachable"}'
    return 3
  fi
  set -- --data-urlencode "name=$name"
  [ "$force" = "1" ] && set -- "$@" --data-urlencode "force=1"
  local rc=0
  _bridge_write /nudge-terminal 30 "$@" || rc=$?
  _bridge_write_report "$rc"
}

# bridge_worker [options] — run an agent headless inside this terminal (#59).
#
# Drives the agent over stream-json instead of a TUI, owns an inbox at
# <cwd>/.bridge-worker/inbox.sock that `send` delivers to, reports status from
# the agent's real events, and refuses to start a second worker in the same
# cwd. Full contract: bin/bridge-worker.js and the README's "Headless workers".
#
# bridge_worker answer <name> allow|deny [--message=<text>] [--request-id=<id>]
# bridge_worker pending <name>
#   Answer, or look at, a permission prompt the worker escalated because its
#   policy didn't decide it. Loud like bridge_send: failures exit non-zero
#   with the reason on stdout.
bridge_worker() {
  case "${1:-}" in
    answer|pending) _bridge_worker_permission "$@"; return ;;
  esac
  if ! command -v node >/dev/null 2>&1; then
    echo "bridgectl worker: node is required" >&2
    return 127
  fi
  local here
  here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  node "$here/bridge-worker.js" "$@"
}

_bridge_worker_permission() {
  local verb="$1"; shift
  local name="${1:-}" behavior="" message="" requestId=""
  [ "$#" -gt 0 ] && shift
  for arg in "$@"; do
    case "$arg" in
      --message=*)    message="${arg#--message=}" ;;
      --request-id=*) requestId="${arg#--request-id=}" ;;
      allow|deny)     behavior="$arg" ;;
      *)              echo '{"ok":false,"reason":"unexpected-argument"}'; return 2 ;;
    esac
  done
  if [ -z "$name" ] || { [ "$verb" = "answer" ] && [ -z "$behavior" ]; }; then
    echo '{"ok":false,"reason":"usage: bridgectl.sh worker answer <name> allow|deny [--message=<text>] [--request-id=<id>] | worker pending <name>"}' >&2
    return 2
  fi
  [ "$verb" = "pending" ] && behavior=""

  if ! _bridge_active; then
    echo '{"ok":false,"reason":"bridge-unreachable"}'
    return 1
  fi
  local port out
  port=$(_bridge_port)
  set -- --data-urlencode "name=$name"
  [ -n "$behavior" ]  && set -- "$@" --data-urlencode "behavior=$behavior"
  [ -n "$message" ]   && set -- "$@" --data-urlencode "message=$message"
  [ -n "$requestId" ] && set -- "$@" --data-urlencode "requestId=$requestId"
  if ! out=$(curl -sS -m 5 --get "$@" "http://127.0.0.1:${port}/worker-permission" 2>/dev/null); then
    echo '{"ok":false,"reason":"bridge-unreachable"}'
    return 1
  fi
  _bridge_emit_json "$out"
  case "$out" in
    *'"ok":true'*) return 0 ;;
    *) return 1 ;;
  esac
}

# _bridge_emit_json <body> — print a bridge response, or a structured stand-in
# when the running bridge is older than the endpoint we just called (unknown
# routes answer with a bare `Not found` text body). Callers that parse stdout
# should never have to distinguish "old bridge" from "malformed JSON".
_bridge_emit_json() {
  local body="$1"
  case "$body" in
    '{'*) echo "$body" ;;
    '')   ;;
    *)    echo '{"ok":false,"reason":"unsupported-by-bridge"}' ;;
  esac
}

# bridge_close <name>
#
# Reconciles the registry, not just the terminal object (bridge v0.19.0+).
# Closing a name whose process is already gone removes the tracked row and
# says so, instead of exiting 0 having done nothing and leaving a row that
# only the untargeted `sweep` could clear (issue #41).
#
# Prints the bridge's JSON outcome so a caller can tell the cases apart:
#   {"ok":true,...,"outcome":"closed"}       disposed a live terminal (or killed its pid)
#   {"ok":true,...,"outcome":"row-removed"}  process was already gone; row cleaned up
#   {"ok":false,...,"outcome":"not-tracked"} no such row — nothing to remove
#
# Exit status stays 0 in every one of those cases, including not-tracked: this
# is a mutating verb that skills and cleanup paths call under `set -e`, and
# "the terminal you asked to be gone is gone" is not a failure. Silent no-op
# (no output at all) still means the bridge was unreachable.
bridge_close() {
  local name="$1" rc=0
  _bridge_active || { _bridge_write_report 3; return; }
  _bridge_write /close-terminal 5 --data-urlencode "name=$name" || rc=$?
  # not-tracked is a 404 with ok:false, but "the terminal you asked to be gone
  # is gone" is not a failure: it keeps exit 0 with the other outcomes.
  case "$_BRIDGE_OUT" in *'"outcome":"not-tracked"'*) rc=0 ;; esac
  _bridge_write_report "$rc" || return $?
}

# bridge_forget <name> — drop a tracked row WITHOUT touching any process.
#
# The targeted counterpart to sweep: use it when a row is known-dead and you
# want the bookkeeping cleared without sweep's blast radius (issue #22). Never
# signals a pid, never disposes a terminal — if you want the process gone too,
# that's bridge_close.
bridge_forget() {
  _bridge_active || return 0
  local name="$1"
  local port out
  port=$(_bridge_port)
  out=$(curl -sS -m 1 --get --data-urlencode "name=$name" \
    "http://127.0.0.1:${port}/forget-terminal" 2>/dev/null) || return 0
  _bridge_emit_json "$out"
  return 0
}

# bridge_repaint — kept for callers; a no-op since v0.29.0.
#
# Tab titles are set once at open and never renamed, so there is nothing to
# redraw. The bridge reports every tracked tab as skipped (reason
# "titles-fixed"); this prints that response.
bridge_repaint() {
  _bridge_active || return 0
  local port out
  port=$(_bridge_port)
  out=$(curl -sS -m 30 "http://127.0.0.1:${port}/repaint" 2>/dev/null) || return 0
  _bridge_emit_json "$out"
  return 0
}

# bridge_hook_output   (stdin: a Stop / SubagentStop hook payload)
#
# Publishes the turn's final assistant text so an orchestrating session can
# read back what a worker SAID, without a human relaying it (bridge v0.23.0+).
#
# Wire it on Stop alongside the status hook:
#   "Stop": [{ "hooks": [
#     { "type": "command", "command": "bash <ctl> hook-status idle" },
#     { "type": "command", "command": "bash <ctl> hook-output" }
#   ]}]
#
# Reads `last_assistant_message` straight out of the hook payload. It does NOT
# tail the transcript at `transcript_path`: the transcript is written
# asynchronously and can lag the live conversation, and parsing it would couple
# the bridge to Claude Code's on-disk format, which is not ours to depend on.
#
# Degrades to a silent no-op — no payload, no such field, an empty turn, no
# node, no bridge. A hook that fires on every Stop must never fail the turn.
bridge_hook_output() {
  local name="" payload=""
  for arg in "$@"; do
    case "$arg" in --name=*) name="${arg#--name=}" ;; esac
  done

  [ -t 0 ] && return 0
  while IFS= read -r line || [ -n "$line" ]; do
    payload="$payload$line"
  done
  [ -z "$payload" ] && return 0
  # #59 — a headless worker publishes each turn's result itself.
  [ -n "${VSCODE_BRIDGE_WORKER:-}" ] && return 0

  command -v node >/dev/null 2>&1 || return 0

  local tmp
  tmp=$(mktemp) || return 0
  # last_assistant_message is a plain string today; tolerate the content-block
  # array shape too rather than silently publishing "[object Object]".
  printf '%s' "$payload" | node -e '
    let raw = "";
    process.stdin.on("data", c => raw += c);
    process.stdin.on("end", () => {
      let j;
      try { j = JSON.parse(raw); } catch { process.exit(0); }
      const m = j.last_assistant_message;
      let text = "";
      if (typeof m === "string") text = m;
      else if (Array.isArray(m)) text = m.filter(b => b && b.type === "text").map(b => b.text).join("\n");
      else if (m && typeof m === "object" && typeof m.text === "string") text = m.text;
      process.stdout.write(text);
    });
  ' > "$tmp" 2>/dev/null || { rm -f "$tmp"; return 0; }

  if [ ! -s "$tmp" ]; then rm -f "$tmp"; return 0; fi

  if _bridge_active; then
    [ -z "$name" ] && name="${CLAUDE_TAB_NAME:-}"
    [ -z "$name" ] && name="${PWD##*/}"
    local port
    port=$(_bridge_port)
    curl -fsS -m 2 --get \
      --data-urlencode "name=$name" --data-urlencode "textFile=$tmp" \
      "http://127.0.0.1:${port}/set-output" >/dev/null 2>&1 || true
  fi
  rm -f "$tmp"
}

# bridge_output <name> [--n=<1..3>] — read back what a terminal last said.
#
# A QUERY, so it fails loudly like bridge_list rather than no-opping: an empty
# stdout would be indistinguishable from "the agent has said nothing", which is
# the exact ambiguity this whole endpoint exists to remove.
bridge_output() {
  local name="" n="1"
  for arg in "$@"; do
    case "$arg" in
      --n=*)    n="${arg#--n=}" ;;
      --name=*) name="${arg#--name=}" ;;
      *)        [ -z "$name" ] && name="$arg" ;;
    esac
  done
  [ -z "$name" ] && name="${CLAUDE_TAB_NAME:-${PWD##*/}}"

  if ! _bridge_active; then
    echo '{"ok":false,"reason":"bridge-unreachable"}'
    return 1
  fi
  local port out
  port=$(_bridge_port)
  if ! out=$(curl -sS -m 2 --get \
      --data-urlencode "name=$name" --data-urlencode "n=$n" \
      "http://127.0.0.1:${port}/output" 2>/dev/null); then
    echo '{"ok":false,"reason":"bridge-unreachable"}'
    return 1
  fi
  _bridge_emit_json "$out"
  case "$out" in *'"ok":true'*) return 0 ;; *) return 1 ;; esac
}

# bridge_note set <text>|--text-file=<path> [--name=<name>]
# bridge_note get [<name>]
# bridge_note clear [--name=<name>]
#
# A short handoff a worker publishes for its orchestrator to read (bridge
# v0.22.0+) — the tractable subset of "read the terminal back" (#32). The
# orchestrator sees noteUpdatedAt in `list` and fetches the body only for the
# entries that changed.
#
# Notes ride the same rail as hook-status rather than a file on disk, because
# a worker may not share a filesystem with the session orchestrating it. When
# this runs inside a REMOTE job (WORKER_JOB_ID + WORKER_TOKEN exported into the
# job by bin/worker.js), the note is posted to the worker daemon on that
# machine, and bridge-tail.sh relays it into the laptop's bridge on its next
# poll. Same command either way — the worker doesn't need to know where it is.
#
# `set`/`clear` are mutations and no-op silently when the bridge is
# unreachable; `get` is a QUERY and fails loudly, like bridge_list.
bridge_note() {
  local sub="${1:-}"
  shift || true

  case "$sub" in
    set)
      local text="" text_file="" name=""
      for arg in "$@"; do
        case "$arg" in
          --text-file=*) text_file="${arg#--text-file=}" ;;
          --name=*)      name="${arg#--name=}" ;;
          *)             [ -z "$text" ] && text="$arg" ;;
        esac
      done
      if [ -z "$text" ] && [ -z "$text_file" ]; then
        echo "usage: bridgectl.sh note set <text>|--text-file=<path> [--name=<name>]" >&2
        return 2
      fi

      # Remote job: post to the worker daemon on THIS machine; bridge-tail
      # relays it to the orchestrator's bridge.
      if [ -n "${WORKER_JOB_ID:-}" ] && [ -n "${WORKER_TOKEN:-}" ]; then
        local wport="${WORKER_PORT:-31416}"
        if [ -n "$text_file" ]; then
          curl -fsS -m 5 -X POST -H "Authorization: Bearer $WORKER_TOKEN" \
            --data-binary "@$text_file" \
            "http://127.0.0.1:${wport}/job-note?id=${WORKER_JOB_ID}" >/dev/null 2>&1 || true
        else
          curl -fsS -m 5 -X POST -H "Authorization: Bearer $WORKER_TOKEN" \
            --data-binary "$text" \
            "http://127.0.0.1:${wport}/job-note?id=${WORKER_JOB_ID}" >/dev/null 2>&1 || true
        fi
        return 0
      fi

      _bridge_active || return 0
      [ -z "$name" ] && name="${CLAUDE_TAB_NAME:-}"
      [ -z "$name" ] && name="${PWD##*/}"
      local port
      port=$(_bridge_port)
      if [ -n "$text_file" ]; then
        curl -fsS -m 2 --get \
          --data-urlencode "name=$name" --data-urlencode "textFile=$text_file" \
          "http://127.0.0.1:${port}/set-note" >/dev/null 2>&1 || true
      else
        curl -fsS -m 2 --get \
          --data-urlencode "name=$name" --data-urlencode "text=$text" \
          "http://127.0.0.1:${port}/set-note" >/dev/null 2>&1 || true
      fi
      ;;

    get)
      local name="${1:-}"
      case "$name" in --name=*) name="${name#--name=}" ;; esac
      [ -z "$name" ] && name="${CLAUDE_TAB_NAME:-${PWD##*/}}"
      if ! _bridge_active; then
        echo '{"ok":false,"reason":"bridge-unreachable"}'
        return 1
      fi
      local port out
      port=$(_bridge_port)
      if ! out=$(curl -sS -m 2 --get --data-urlencode "name=$name" \
        "http://127.0.0.1:${port}/note" 2>/dev/null); then
        echo '{"ok":false,"reason":"bridge-unreachable"}'
        return 1
      fi
      _bridge_emit_json "$out"
      case "$out" in *'"ok":true'*) return 0 ;; *) return 1 ;; esac
      ;;

    clear)
      _bridge_active || return 0
      local name=""
      for arg in "$@"; do
        case "$arg" in --name=*) name="${arg#--name=}" ;; *) [ -z "$name" ] && name="$arg" ;; esac
      done
      [ -z "$name" ] && name="${CLAUDE_TAB_NAME:-${PWD##*/}}"
      local port
      port=$(_bridge_port)
      curl -fsS -m 2 --get --data-urlencode "name=$name" \
        "http://127.0.0.1:${port}/clear-note" >/dev/null 2>&1 || true
      ;;

    *)
      echo "usage: bridgectl.sh note {set|get|clear} ..." >&2
      return 2
      ;;
  esac
}

# bridge_pr <name> <url>
#
# Records a PR url against a tracked terminal (bridge v0.25.0+, #50). Data
# plumbing only — idempotent by name, last write wins. The bridge never polls
# GitHub or asserts the PR's current state; treat the value as advisory,
# since it may have been merged, closed, or force-pushed since it was set.
bridge_pr() {
  _bridge_active || return 0
  local name="${1:-}" url="${2:-}"
  if [ -z "$name" ] || [ -z "$url" ]; then
    echo "usage: bridgectl.sh pr <name> <url>" >&2
    return 2
  fi
  local port
  port=$(_bridge_port)
  curl -fsS -m 2 --get \
    --data-urlencode "name=$name" --data-urlencode "url=$url" \
    "http://127.0.0.1:${port}/set-pr" >/dev/null 2>&1 || true
}

# bridge_stage <name> <key> [--detail <text>] | bridge_stage <name> --clear
#
# Sets a consumer-defined stage on a tracked terminal (bridge v0.34.0+).
# The bridge ships no stages: the ordered list is `terminalBridge.stages` (or
# the headless config file), and a key outside it is stored and shown anyway.
#
# Exit codes: 0 set/cleared (or bridge unreachable: silent no-op like pr/status),
# 1 the bridge refused (unknown terminal), 2 usage, and 4 when the running
# bridge is older than v0.34.0 and does not know the route. A consumer that may
# meet an older bridge should treat 4 — and 2 from an older bridgectl that has
# no `stage` verb — as ignorable.
bridge_stage() {
  local name="" key="" detail="" clear=0 have_detail=0
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --clear)     clear=1 ;;
      --detail=*)  detail="${1#--detail=}"; have_detail=1 ;;
      --detail)    shift; detail="${1:-}"; have_detail=1 ;;
      *)           if [ -z "$name" ]; then name="$1"; elif [ -z "$key" ]; then key="$1"; else name=""; break; fi ;;
    esac
    shift || true
  done
  if [ -z "$name" ] || { [ "$clear" = 0 ] && [ -z "$key" ]; } || { [ "$clear" = 1 ] && { [ -n "$key" ] || [ "$have_detail" = 1 ]; }; }; then
    echo "usage: bridgectl.sh stage <name> <key> [--detail <text>] | stage <name> --clear" >&2
    return 2
  fi
  _bridge_active || return 0
  local port out
  port=$(_bridge_port)
  set -- --data-urlencode "name=$name"
  if [ "$clear" = 1 ]; then set -- "$@" --data-urlencode "clear=1"; else set -- "$@" --data-urlencode "key=$key"; fi
  [ "$have_detail" = 1 ] && set -- "$@" --data-urlencode "detail=$detail"
  out=$(curl -sS -m 2 --get "$@" "http://127.0.0.1:${port}/set-stage" 2>/dev/null) || return 0
  case "$out" in
    '{'*) echo "$out" ;;
    *)    echo '{"ok":false,"reason":"unsupported-by-bridge"}'; return 4 ;;
  esac
  case "$out" in *'"ok":true'*) return 0 ;; *) return 1 ;; esac
}

# bridge_fields <name> key=value [key=value...] | bridge_fields <name> --clear [key=value...]
#
# Merges caller-owned fields into a tracked terminal's row (bridge v0.40.0+).
# The bridge never interprets them: values are strings, returned as written on
# /list. `key=` (empty value) removes that key; --clear removes every field
# first, so --clear with pairs replaces the map.
#
# Exit codes, as bridge_stage: 0 set/cleared (or bridge unreachable: silent
# no-op), 1 the bridge refused (unknown terminal, a bad key or value, over a
# cap), 2 usage, and 4 when the running bridge is older than v0.40.0 and does
# not know the route. A consumer that may meet an older bridge should treat 4
# — and 2 from an older bridgectl with no `fields` verb — as ignorable.
bridge_fields() {
  local name="" clear=0 bad=0
  local -a pairs=()
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --clear) clear=1 ;;
      *=*)     if [ -z "$name" ]; then bad=1; else pairs+=("$1"); fi ;;
      *)       if [ -z "$name" ]; then name="$1"; else bad=1; fi ;;
    esac
    shift || true
  done
  if [ "$bad" = 1 ] || [ -z "$name" ] || { [ "$clear" = 0 ] && [ "${#pairs[@]}" -eq 0 ]; }; then
    echo "usage: bridgectl.sh fields <name> key=value [key=value...] | fields <name> --clear" >&2
    return 2
  fi
  _bridge_active || return 0
  local port out p
  port=$(_bridge_port)
  set -- --data-urlencode "name=$name"
  [ "$clear" = 1 ] && set -- "$@" --data-urlencode "clear=1"
  for p in ${pairs[@]+"${pairs[@]}"}; do set -- "$@" --data-urlencode "$p"; done
  out=$(curl -sS -m 2 --get "$@" "http://127.0.0.1:${port}/set-fields" 2>/dev/null) || return 0
  case "$out" in
    '{'*) echo "$out" ;;
    *)    echo '{"ok":false,"reason":"unsupported-by-bridge"}'; return 4 ;;
  esac
  case "$out" in *'"ok":true'*) return 0 ;; *) return 1 ;; esac
}

# bridge_announce <status> — self-reported presence status for THIS window's
# main agent (bridge v0.27.0+, #55). The main agent is not one of the
# bridge-managed terminals — it's the session driving them — so it can't be
# observed the way a tab is; it has to announce itself, into this window's own
# presence-registry entry (~/.vscode-terminal-bridge/bridges/<id>.json), read
# back via bridge_agents / /api/bridges. Same self-reported-status honesty
# caveat as every other status field: this says what was last announced, not
# what's true now. Silent no-op outside VS Code, like bridge_status.
bridge_announce() {
  _bridge_active || return 0
  local status="${1:-}"
  if [ -z "$status" ]; then
    echo "usage: bridgectl.sh announce <status>" >&2
    return 2
  fi
  local port
  port=$(_bridge_port)
  curl -fsS -m 2 --get --data-urlencode "status=$status" \
    "http://127.0.0.1:${port}/announce" >/dev/null 2>&1 || true
}

# bridge_agents — list every live window's presence-registry entry, from
# ANY cwd (bridge v0.27.0+, #55). Deliberately does not go through a bridge's
# HTTP server at all: unlike every other query here, this has no natural
# "which window's bridge do I ask" — the whole point is answering that without
# already knowing it. Every window writes into the same
# ~/.vscode-terminal-bridge/bridges/ directory, so reading it directly works
# even with zero live bridges reachable from this shell's cwd, and is exactly
# what a live bridge's own /api/bridges handler does server-side.
#
# Loud, not silent, like bridge_list: an empty result must mean "no live
# windows", not "couldn't check" — so a read failure is reported, not
# swallowed. Reaping follows the same fail-closed contract as /api/bridges:
# only a CONFIRMED-dead pid is removed; a null or unreadable pid is reported
# as pidAlive:null and left in place.
bridge_agents() {
  node -e '
    const fs = require("fs");
    const path = require("path");
    const dir = process.argv[1];
    let files = [];
    try { files = fs.readdirSync(dir).filter(f => f.endsWith(".json")); } catch { files = []; }
    const agents = [];
    for (const f of files) {
      let entry;
      try { entry = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")); } catch { continue; }
      let pidAlive = null;
      if (entry.pid) {
        try { process.kill(entry.pid, 0); pidAlive = true; }
        catch (err) { pidAlive = err.code === "EPERM" ? true : false; }
      }
      if (pidAlive === false) {
        try { fs.unlinkSync(path.join(dir, f)); } catch { /* ignore */ }
        continue;
      }
      agents.push({ ...entry, pidAlive });
    }
    console.log(JSON.stringify({ ok: true, now: new Date().toISOString(), agents }));
  ' "$HOME/.vscode-terminal-bridge/bridges"
}

# bridge_bg_task <start|end|clear> [--name=<name>]
#
# Report OUTSTANDING BACKGROUND WORK (bridge v0.21.0+) — a dimension of its
# own, not a status value. `status` is last-writer-wins, so a hook that
# announced "background task running" used to be erased seconds later by the
# Stop/Notification hook that announced the turn had ended, leaving the tab
# reading needs-input while nothing needed a human (issue #40).
#
#   start   something is now outstanding (a Task was created, a job spawned)
#   end     one outstanding thing finished
#   clear   reset the count to zero
#
# Resolves the terminal name exactly as hook_status does when --name is
# omitted, so it drops into hook wiring unchanged. Silent no-op outside VS Code.
bridge_bg_task() {
  _bridge_active || return 0
  local op="" name=""
  for arg in "$@"; do
    case "$arg" in
      --name=*)          name="${arg#--name=}" ;;
      start|end|clear)   [ -z "$op" ] && op="$arg" ;;
      *)                 : ;;
    esac
  done
  if [ -z "$op" ]; then
    echo "usage: bridgectl.sh bg-task {start|end|clear} [--name=<name>]" >&2
    return 2
  fi
  [ -z "$name" ] && name="${CLAUDE_TAB_NAME:-}"
  [ -z "$name" ] && name="${PWD##*/}"

  local port
  port=$(_bridge_port)
  curl -fsS -m 1 --get \
    --data-urlencode "name=$name" \
    --data-urlencode "op=$op" \
    "http://127.0.0.1:${port}/bg-task" >/dev/null 2>&1 || true
}

# bridge_sweep — dispose every tracked terminal whose cwd no longer maps to a
# live `git worktree list` entry, returning {ok, closed:[names]}. Bridge
# v0.12.0+; older bridges 404 and this no-ops. Safe (and idempotent) to fire
# after `git worktree remove` to clear tabs orphaned in a now-deleted cwd.
# Since #87 a row is closed only when its cwd is gone from disk, no repo lists
# it, and its shell runs nothing; the bridge's own startup pass is a dry run.
# `--dry-run` prints {ok, dryRun, wouldClose:[names]} and closes nothing.
bridge_sweep() {
  _bridge_active || return 0
  local port
  port=$(_bridge_port)
  if [ "${1:-}" = "--dry-run" ]; then
    curl -fsS -m 10 "http://127.0.0.1:${port}/sweep?dryRun=1" 2>/dev/null || true
    return 0
  fi
  curl -fsS -m 10 "http://127.0.0.1:${port}/sweep" >/dev/null 2>&1 || true
}

# bridge_rename <name> <label> [icon] [color]
# Low-level label write — registry only, the tab keeps its open-time title.
# Prefer bridge_status for standard lifecycle states.
bridge_rename() {
  _bridge_active || return 0
  local name="$1" label="$2" icon="${3:-}" color="${4:-}"
  local port
  port=$(_bridge_port)
  set -- --data-urlencode "name=$name" --data-urlencode "label=$label"
  [ -n "$icon" ]  && set -- "$@" --data-urlencode "icon=$icon"
  [ -n "$color" ] && set -- "$@" --data-urlencode "color=$color"
  curl -fsS -m 1 --get "$@" "http://127.0.0.1:${port}/rename-terminal" >/dev/null 2>&1 || true
}

# bridge_status <name> <state>
# Hands a canonical lifecycle state to the bridge's status= param (v0.8.0+).
# The bridge owns the state — codicon + color mapping, prefixes the label
# with an inline $(codicon) glyph, and sets the matching color. The identity
# icon set at bridge_open (e.g. "hubot") is never touched.
#
# Canonical states (mapping lives in bridge extension's STATUS_MAP):
#   working       — PreToolUse hook
#   needs-input   — Notification hook
#   idle          — Stop hook
#   pr-open       — skill-driven, post gh pr create
#   merged        — skill-driven, merge-sweep finds merged PR
#   none          — strip prefix and reset color (manual reset)
bridge_status() {
  if [ "$#" -lt 2 ]; then
    echo "usage: bridgectl.sh status <name> <state>" >&2
    return 2
  fi
  local name="$1" state="$2" source="${3:-manual}" rc=0
  # #6561: no `|| true`. A refused, unreachable or timed-out status write exits
  # non-zero (1 / 3 / 5). Hooks that must not fail a turn go through
  # bridge_hook_status, which absorbs the code itself.
  if ! _bridge_active; then
    echo '{"ok":false,"reason":"bridge-unreachable"}' >&2
    return 3
  fi
  _bridge_write /rename-terminal 5 \
    --data-urlencode "name=$name" \
    --data-urlencode "status=$state" \
    --data-urlencode "source=$source" || rc=$?
  _bridge_write_report "$rc" >&2 || return $?
}

# ---------------------------------------------------------------------------
# Note-before-exit guard (house.health#4589)
#
# Two 2026-09-09 sessions ended a turn `idle` with no note — the second one
# after being explicitly told not to — and in both cases real findings were
# nearly lost. A prompt-level instruction was tried twice and held neither
# time, so the guarantee has to live here instead: structural, not requested.
#
# The mechanism is a local, per-terminal "when did this turn start" mark,
# updated only on the transition INTO `working`/`subagent` from something
# else — not on every `PreToolUse`, which fires repeatedly within a single
# turn and would keep sliding the mark forward, defeating the comparison
# below. When the Stop hook then asks for `idle`, the terminal's note
# timestamp is compared against that mark: a note older than the turn, or
# missing outright, means this turn's output was never handed off, and the
# exit is promoted to `needs-input` instead — the one status that asserts a
# human is required, which is exactly true of a turn that ended without a
# handoff. A note newer than the mark proves the turn spoke for itself, and
# idle is left alone.
#
# Fails open by construction, matching hook-output's rule that a hook firing
# on every Stop must never fail the turn: an unreadable local cache, an
# unreachable bridge, or any other read failure falls through to the
# requested state unchanged — this only ever narrows `idle` to
# `needs-input`, never blocks, never errors, never invents a note.
# ---------------------------------------------------------------------------

_bridge_turn_state_dir() {
  local dir="$HOME/.vscode-terminal-bridge/turn-state"
  mkdir -p "$dir" 2>/dev/null || true
  echo "$dir"
}

# _bridge_turn_track <name> <state> — updates the local turn-start mark for
# <name>. Called on every hook_status state (not just `working`), so the
# cache always reflects the last state actually seen.
_bridge_turn_track() {
  local name="$1" state="$2"
  local file
  file="$(_bridge_turn_state_dir)/$name"
  local prev_state="" turn_start=""
  if [ -r "$file" ]; then
    IFS=$'\t' read -r prev_state turn_start < "$file" 2>/dev/null || true
  fi
  case "$state" in
    working|subagent)
      case "$prev_state" in
        working|subagent) : ;;  # still inside the same turn — leave the mark
        *) turn_start="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" ;;
      esac
      ;;
  esac
  printf '%s\t%s\n' "$state" "$turn_start" > "$file" 2>/dev/null || true
}

# _bridge_idle_needs_note <name> — true (exit 0) if <name>'s note predates
# the current turn's start mark, or no note exists at all. False (exit 1),
# including every "can't tell" case, since this must fail open.
_bridge_idle_needs_note() {
  local name="$1"
  local file turn_start=""
  file="$(_bridge_turn_state_dir)/$name"
  [ -r "$file" ] || return 1
  IFS=$'\t' read -r _ turn_start < "$file" 2>/dev/null || return 1
  [ -n "$turn_start" ] || return 1

  local port note_json note_at
  port=$(_bridge_port) || return 1
  note_json=$(curl -fsS -m 2 --get --data-urlencode "name=$name" \
    "http://127.0.0.1:${port}/note" 2>/dev/null) || return 1
  note_at=$(printf '%s' "$note_json" \
    | sed -n 's/.*"noteUpdatedAt"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
  [ -n "$note_at" ] || return 0
  [[ "$note_at" < "$turn_start" ]] && return 0
  return 1
}

# _bridge_pending_tasks <name> — outstanding background work, from /note.
# Prints 0 on every "can't tell" so a failed read never invents a `waiting`.
_bridge_pending_tasks() {
  local port out n
  port=$(_bridge_port) || { echo 0; return; }
  out=$(curl -fsS -m 2 --get --data-urlencode "name=$1" \
    "http://127.0.0.1:${port}/note" 2>/dev/null) || { echo 0; return; }
  n=$(printf '%s' "$out" | sed -n 's/.*"pendingTasks"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p')
  echo "${n:-0}"
}

# _bridge_live_bg_shells — background shells still running under this hook's
# Claude Code process: its direct children that are Bash tool wrappers
# (`bash -c source …/shell-snapshots/snapshot-…`). Claude Code fires no
# TaskCreated for a `run_in_background` shell, so a worker that ended its turn
# on one (a pre-pr gate, a CI watch) read `stopped` — red on the factory page —
# while it was only waiting (#113). At Stop no foreground tool is running, so
# every such child is background work. Prints 0 on every "can't tell".
_bridge_live_bg_shells() {
  local pid=$$ comm i=0 root=""
  while [ $i -lt 10 ]; do
    pid=$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ')
    case "$pid" in ''|0|1) break ;; esac
    comm=$(ps -o comm= -p "$pid" 2>/dev/null)
    case "${comm##*/}" in claude) root=$pid; break ;; esac
    i=$((i + 1))
  done
  [ -n "$root" ] || { echo 0; return; }
  ps -A -o pid=,ppid=,args= 2>/dev/null | awk -v root="$root" '
    $2 == root && /shell-snapshots\/snapshot-/ { n++ } END { print n + 0 }'
}

# _bridge_shell_bg_sync <name> <state> — keep the bg-task count in step with
# the background shells (#113). Whatever the last Stop counted is released on
# every hook (the agent woke, so the shells it waited on have reported back or
# will be counted again), then a Stop (`idle`) counts the live ones and holds
# that many in the bg-task dimension, which `list` reports as bgTask and the
# factory page as waiting. The count it added lives in turn-state/<name>.shells
# so it never takes back a TaskCreated it did not add.
_bridge_shell_bg_sync() {
  local name="$1" state="$2" f n i
  f="$(_bridge_turn_state_dir)/$name.shells"
  n=$(cat "$f" 2>/dev/null) || n=0
  case "$n" in ''|*[!0-9]*) n=0 ;; esac
  for ((i = 0; i < n; i++)); do bridge_bg_task end --name="$name"; done
  rm -f "$f" 2>/dev/null || true
  [ "$state" = "idle" ] || return 0
  n=$(_bridge_live_bg_shells)
  [ "$n" -gt 0 ] 2>/dev/null || return 0
  for ((i = 0; i < n; i++)); do bridge_bg_task start --name="$name"; done
  echo "$n" > "$f" 2>/dev/null || true
}

# bridge_hook_status <status> [--name=<name>]
# bridge_hook_status <name> <status>
#
# Backend-agnostic hook entry point (v0.17.0+). Every agent CLI hands its hooks
# context differently — Claude Code via env vars and an inlined settings.json
# command, Cline via a JSON payload on stdin — so a per-backend hook script
# ends up re-deriving port discovery and name resolution five times over. This
# absorbs both conventions so each hook script can be a single line.
#
# Name resolution, in order:
#   1. --name=<name>, or the two-positional-arg form
#   2. $CLAUDE_TAB_NAME — exported into every bridge-opened terminal, so it's
#      set regardless of which agent CLI is running inside it
#   3. "rootPath" from a JSON payload on stdin (Cline's workspaceInfo)
#   4. basename of $PWD
#
# Always drains stdin when it isn't a tty, so a hook runner writing a payload
# into the pipe never blocks on a reader that isn't there.
bridge_hook_status() {
  local name="" state="" payload=""
  local positional=()
  for arg in "$@"; do
    case "$arg" in
      --name=*) name="${arg#--name=}" ;;
      *)        positional+=("$arg") ;;
    esac
  done
  if [ "${#positional[@]}" -ge 2 ]; then
    name="${name:-${positional[0]}}"; state="${positional[1]}"
  else
    state="${positional[0]:-}"
  fi
  if [ -z "$state" ]; then
    echo "usage: bridgectl.sh hook-status <status> [--name=<name>]" >&2
    return 2
  fi

  if [ ! -t 0 ]; then
    local line
    while IFS= read -r line || [ -n "$line" ]; do
      payload="$payload$line"
    done
  fi

  # #59 — under `bridgectl worker` the wrapper reports status from the agent's
  # real event stream. The agent's own hooks would be a second, self-reported
  # writer to the same row (and the idle guard would promote a finished turn
  # to needs-input), so they stand down. Stdin is already drained above.
  [ -n "${VSCODE_BRIDGE_WORKER:-}" ] && return 0

  if [ -z "$name" ]; then name="${CLAUDE_TAB_NAME:-}"; fi
  if [ -z "$name" ] && [ -n "$payload" ]; then
    local root
    root=$(printf '%s' "$payload" \
      | sed -n 's/.*"rootPath"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
    [ -n "$root" ] && name="${root##*/}"
  fi
  if [ -z "$name" ]; then name="${PWD##*/}"; fi

  # #82 — `SubagentStop → hook-status working` exists to put a turn back to
  # `working` once its subagent returns. But Claude Code also fires SubagentStop
  # for forks that run outside any turn: the prompt-suggestion fork lands ~1s
  # AFTER the main Stop (agent_type "", no SubagentStart), and a background
  # subagent can finish while a permission prompt is up. Writing `working` then
  # was false, and worse, it armed a fresh turn-start mark, so the idle nudge
  # 60s later was promoted back to `needs-input` by the #4589 guard below.
  # A SubagentStop therefore only writes inside a turn that is still running
  # (last tracked state working/subagent). Otherwise, including when nothing
  # is tracked, it leaves status and the turn mark alone.
  local event
  event=$(printf '%s' "$payload" \
    | sed -n 's/.*"hook_event_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
  if [ "$event" = "SubagentStop" ]; then
    local prev_state=""
    IFS=$'\t' read -r prev_state _ < "$(_bridge_turn_state_dir)/$name" 2>/dev/null || true
    case "$prev_state" in
      working|subagent) : ;;
      *) return 0 ;;
    esac
  fi

  # `needs-input` is the one status asserting a HUMAN IS REQUIRED — `send`/`nudge`
  # refuse on it, and an orchestrator reading `list` routes attention to it. But
  # Claude Code fires its `Notification` hook for two unrelated things: a real
  # permission/input request, and the "waiting for your input" nudge that arrives
  # after ~60s of quiet. The hook command is a fixed string, so both landed as
  # `needs-input` — meaning ANY agent that finished its turn and sat idle for a
  # minute falsely claimed to need a human. Observed 2026-09-04: five worktree
  # terminals, all correctly stopped after being told to hold, all reading
  # `needs-input`; every subsequent `send` needed `--force` to get past a guard
  # that should never have been armed.
  #
  # So disambiguate at the payload, not the call site: the idle nudge is really
  # end-of-turn, which is exactly `idle` (what the `Stop` hook already writes).
  # Fail-safe by construction — only the known idle phrasings are downgraded, so
  # an unrecognized or absent message still asserts `needs-input` and a real
  # permission prompt is never silently demoted.
  #
  # #82 — Claude Code now sends `notification_type` (`idle_prompt`,
  # `permission_prompt`, ...). When it's there it decides alone: only
  # `idle_prompt` is downgraded, and any other type stays `needs-input` even if
  # the wording looks idle. The message match is the fallback for payloads
  # without a type.
  # `needs-input` is the deprecated name of `needs-you` (#98); either is
  # accepted from a hook command and written as `needs-you`.
  [ "$state" = "needs-input" ] && state="needs-you"
  if [ "$state" = "needs-you" ] && [ -n "$payload" ]; then
    local ntype msg
    ntype=$(printf '%s' "$payload" \
      | sed -n 's/.*"notification_type"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
    if [ -n "$ntype" ]; then
      [ "$ntype" = "idle_prompt" ] && state="idle"
    else
      msg=$(printf '%s' "$payload" \
        | sed -n 's/.*"message"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
      case "$msg" in
        *[Ww]aiting\ for\ your\ input*|*[Ww]aiting\ for\ user\ input*|*[Hh]as\ been\ idle*)
          state="idle" ;;
      esac
    fi
  fi

  # house.health#4589 — an `idle` Stop can't be trusted at face value; see the
  # guard's own comment above _bridge_turn_state_dir for why.
  #
  # But a Stop payload carrying a non-empty last_assistant_message IS a handoff:
  # it's exactly what the sibling `Stop → hook-output` entry publishes to the
  # output rail, which is where orchestrators read results now (`bridgectl
  # output`), not notes. Without this every finished worker read `needs-input`
  # and every `send` to it needed --force. A confirmed handoff clears the
  # turn-start mark, so the ~60s idle nudge that follows (downgraded to `idle`
  # above) fails open instead of re-promoting; the next `working` re-arms it.
  local handed_off="" source="hook"
  [ "$state" = "needs-you" ] && source="notification"
  if [ "$state" = "idle" ]; then
    if printf '%s' "$payload" \
        | grep -qE '"last_assistant_message"[[:space:]]*:[[:space:]]*("[^"]|\[[[:space:]]*\{)'; then
      handed_off=1
    elif _bridge_idle_needs_note "$name" 2>/dev/null; then
      state="blocked"; source="stop-promotion"
    fi
  fi
  # #113 — background shells count as outstanding work; see _bridge_shell_bg_sync.
  _bridge_shell_bg_sync "$name" "$state" 2>/dev/null || true
  # #98 — a turn that ended with a handoff is `stopped`, or `waiting` when
  # background work is still outstanding. `idle` stays a valid status for
  # callers that write it themselves; the hooks no longer do.
  if [ "$state" = "idle" ]; then
    if [ "$(_bridge_pending_tasks "$name")" -gt 0 ] 2>/dev/null; then
      state="waiting"; else state="stopped"; fi
  fi

  if [ -n "$handed_off" ]; then
    printf 'idle\t\n' > "$(_bridge_turn_state_dir)/$name" 2>/dev/null || true
  else
    _bridge_turn_track "$name" "$state" 2>/dev/null || true
  fi
  # A hook on every tool call must never fail the turn (exit 2 would block it):
  # the code is for `bridgectl status`, not for hooks.
  bridge_status "$name" "$state" "$source" 2>/dev/null || true
}

# bridge_hook_prompt   (stdin: a UserPromptSubmit hook payload)  (#6561)
#
# Tells the bridge a prompt was submitted in this tab, which is what moves a
# send from `submitted` to `delivered`. Best effort and silent, like
# hook-output: a hook on every prompt must never fail or block the turn.
bridge_hook_prompt() {
  [ -t 0 ] || cat >/dev/null 2>&1 || true
  [ -n "${VSCODE_BRIDGE_WORKER:-}" ] && return 0
  _bridge_active || return 0
  local name="${CLAUDE_TAB_NAME:-${PWD##*/}}"
  curl -fsS -m 2 --get --data-urlencode "name=$name" \
    "http://127.0.0.1:$(_bridge_port)/prompt-submitted" >/dev/null 2>&1 || true
  return 0
}

# _bridge_claude_hook_spec <ctl> — the canonical Claude Code hook wiring, one
# `EVENT<TAB>command` line per hook, in the order they should appear.
#
# Single source of truth for both the printed snippet and --apply's merge, so
# the two can't drift into disagreeing about what a correct install looks like
# — which is the whole failure the printed-snippet-only path invited.
_bridge_claude_hook_spec() {
  local ctl="$1"
  printf '%s\t%s\n' \
    UserPromptSubmit "bash $ctl hook-prompt" \
    PreToolUse    "bash $ctl hook-status working" \
    Notification  "bash $ctl hook-status needs-input" \
    Stop          "bash $ctl hook-status idle" \
    Stop          "bash $ctl hook-output" \
    SubagentStart "bash $ctl hook-status subagent" \
    SubagentStop  "bash $ctl hook-status working" \
    TaskCreated   "bash $ctl bg-task start" \
    TaskCompleted "bash $ctl bg-task end"
}

# _bridge_claude_hook_json <ctl> — render the spec as the settings.json shape.
_bridge_claude_hook_json() {
  _bridge_claude_hook_spec "$1" | awk -F'\t' '
    { if (!($1 in seen)) { order[++n] = $1; seen[$1] = 1 }
      cmds[$1] = (cmds[$1] == "" ? "" : cmds[$1] "\n") $2 }
    END {
      print "{"
      print "  \"hooks\": {"
      for (i = 1; i <= n; i++) {
        ev = order[i]
        printf "    \"%s\": [{ \"hooks\": [", ev
        c = split(cmds[ev], parts, "\n")
        for (j = 1; j <= c; j++) {
          if (j > 1) printf ",\n%*s", length(ev) + 21, ""
          printf "{ \"type\": \"command\", \"command\": \"%s\" }", parts[j]
        }
        printf "] }]%s\n", (i < n ? "," : "")
      }
      print "  }"
      print "}"
    }'
}

# _bridge_scaffold_claude_apply <ctl> [settings-path] — merge the spec into a
# Claude Code settings.json (bridge v0.24.0+, #47).
#
# Safe enough to run against a live install, which is the only version worth
# shipping: existing hooks are never replaced or reordered, only appended
# alongside; a command already present is left alone so a second run is a
# no-op; and malformed JSON aborts before anything is written. The file is
# backed up to <settings>.bak before the first modifying write.
#
# Reports per event — added / already-present — because the point of --apply
# over the printed snippet is knowing what your install was MISSING.
_bridge_scaffold_claude_apply() {
  local ctl="$1" settings="${2:-}"
  [ -n "$settings" ] || settings="$HOME/.claude/settings.json"
  case "$settings" in
    /*) : ;;
    *)  settings="$PWD/$settings" ;;
  esac

  if ! command -v node >/dev/null 2>&1; then
    echo "scaffold --apply: needs node to merge JSON safely; falling back to the printed snippet" >&2
    return 1
  fi

  _bridge_claude_hook_spec "$ctl" | node -e '
    const fs = require("fs");
    const path = require("path");
    const settings = process.argv[1];

    let spec = "";
    process.stdin.on("data", d => spec += d);
    process.stdin.on("end", () => {
      const wanted = spec.split("\n").filter(Boolean).map(l => {
        const i = l.indexOf("\t");
        return { event: l.slice(0, i), command: l.slice(i + 1) };
      });

      let raw = null;
      try { raw = fs.readFileSync(settings, "utf8"); } catch { /* new file */ }

      let cfg = {};
      if (raw !== null && raw.trim() !== "") {
        try {
          cfg = JSON.parse(raw);
        } catch (err) {
          // A settings.json that does not parse disables every setting in it.
          // Rewriting one would turn a hook gap into a config outage.
          console.error(`scaffold --apply: ${settings} is not valid JSON (${err.message}) — refusing to rewrite it`);
          process.exit(1);
        }
        if (cfg === null || typeof cfg !== "object" || Array.isArray(cfg)) {
          console.error(`scaffold --apply: ${settings} is not a JSON object — refusing to rewrite it`);
          process.exit(1);
        }
      }

      if (cfg.hooks !== undefined && (typeof cfg.hooks !== "object" || cfg.hooks === null || Array.isArray(cfg.hooks))) {
        console.error(`scaffold --apply: ${settings} has a "hooks" key that is not an object — refusing to rewrite it`);
        process.exit(1);
      }
      const hooks = cfg.hooks || {};

      let added = 0;
      const report = [];
      for (const { event, command } of wanted) {
        const groups = Array.isArray(hooks[event]) ? hooks[event] : (hooks[event] === undefined ? [] : null);
        if (groups === null) {
          console.error(`scaffold --apply: hooks.${event} is not an array — refusing to rewrite it`);
          process.exit(1);
        }
        const present = groups.some(g =>
          g && Array.isArray(g.hooks) && g.hooks.some(h => h && h.command === command));
        if (present) {
          report.push(`  already-present  ${event}  ${command}`);
          continue;
        }
        // Appended as its own group rather than pushed into an existing one:
        // an existing group may carry a matcher we do not understand, and
        // inheriting it would silently narrow when our hook fires.
        groups.push({ hooks: [{ type: "command", command }] });
        hooks[event] = groups;
        report.push(`  added            ${event}  ${command}`);
        added++;
      }

      if (added === 0) {
        console.log(report.join("\n"));
        console.log(`scaffold --apply: ${settings} already has all 8 hooks — nothing to do`);
        return;
      }

      cfg.hooks = hooks;
      try {
        fs.mkdirSync(path.dirname(settings), { recursive: true });
        if (raw !== null) fs.writeFileSync(settings + ".bak", raw, "utf8");
        fs.writeFileSync(settings, JSON.stringify(cfg, null, 2) + "\n", "utf8");
      } catch (err) {
        console.error(`scaffold --apply: could not write ${settings}: ${err.message}`);
        process.exit(1);
      }

      console.log(report.join("\n"));
      console.log(`scaffold --apply: added ${added} hook(s) to ${settings}` +
        (raw !== null ? ` (previous contents saved to ${settings}.bak)` : " (created)"));
    });
  ' "$settings"
}

# bridge_scaffold --backend {cline|claude} [--dir=<repo>] [--force]
#                 [--apply [--settings=<path>]]      # claude only
#
# Write the per-backend hook scripts that drive a bridge terminal's status icon
# (v0.17.0+). Each generated script is a one-line call into bridge_hook_status,
# so the port-discovery walk-up and name resolution live here, in the
# version-matched copy, instead of being frozen into five scripts per repo at
# whatever the conventions were on the day they were written.
#
# Cline's hooks are matched by filename against its event names (no
# registration step), which is what makes this scaffoldable at all. Claude Code
# hooks live in settings.json under a `hooks` key, so --backend claude prints
# the snippet by default — and with --apply, merges it (bridge v0.24.0+, #47).
#
# The printed snippet documents the TARGET state; an upgrade needs the DELTA,
# which is the difference between reading a settings file carefully and running
# one command. --apply computes it: additive per event (an existing Stop group
# keeps every hook it has and the scaffolded command is appended alongside),
# idempotent by exact command string, and refusing outright on malformed JSON
# rather than rewriting it — a broken settings.json silently disables every
# setting in the file, so a partial write is strictly worse than no write.
bridge_scaffold() {
  local backend="" dir="$PWD" force=0 apply=0 settings=""
  for arg in "$@"; do
    case "$arg" in
      --backend=*) backend="${arg#--backend=}" ;;
      --backend)   : ;;   # tolerate `--backend cline` (space form), handled below
      --dir=*)     dir="${arg#--dir=}" ;;
      --settings=*) settings="${arg#--settings=}" ;;
      --apply)     apply=1 ;;
      --force)     force=1 ;;
      cline|claude) [ -z "$backend" ] && backend="$arg" ;;
      *)           : ;;
    esac
  done

  local ctl="$HOME/.vscode-terminal-bridge/bin/bridgectl.sh"

  case "$backend" in
    cline)
      local hooks_dir="$dir/.cline/hooks"
      mkdir -p "$hooks_dir" || return 1
      # Cline's headless --auto-approve mode emits no permission-prompt or
      # subagent events, so a 3-state model is the whole of what it can report.
      local specs="TaskStart:working TaskResume:working PreToolUse:working TaskComplete:idle TaskError:error TaskCancel:idle"
      local spec event state target written=0 skipped=0
      for spec in $specs; do
        event="${spec%%:*}"; state="${spec##*:}"
        target="$hooks_dir/$event.sh"
        if [ -e "$target" ] && [ "$force" != "1" ]; then
          skipped=$((skipped + 1))
          continue
        fi
        cat > "$target" <<EOF
#!/usr/bin/env bash
# Cline $event hook — generated by \`bridgectl scaffold --backend cline\`.
# Cline passes its JSON payload on stdin; hook-status drains it and resolves
# the terminal name from \$CLAUDE_TAB_NAME (exported by the bridge on open),
# falling back to the payload's rootPath. No-ops outside VS Code.
exec bash "$ctl" hook-status $state
EOF
        chmod +x "$target"
        written=$((written + 1))
      done
      echo "scaffold: wrote $written hook(s) to $hooks_dir (skipped $skipped existing; --force to overwrite)"
      ;;
    claude)
      if [ "$apply" = "1" ]; then
        _bridge_scaffold_claude_apply "$ctl" "$settings"
        return $?
      fi
      cat <<EOF
# Claude Code hooks live in settings.json. Merge this into
# $dir/.claude/settings.json (or ~/.claude/settings.json) by hand — or let
# \`bridgectl scaffold --backend claude --apply\` merge it for you (additive,
# idempotent, refuses on malformed JSON):

$(_bridge_claude_hook_json "$ctl")

# TaskCreated/TaskCompleted drive a SEPARATE dimension from the status hooks
# above, deliberately: an agent that starts a background task and then ends its
# turn would otherwise have its bg-task status overwritten by Stop/Notification
# and read as needs-input while nothing needed a human. Keep the pair wired
# together — a start with no matching end leaves the count stuck above zero.
#
# Note the Stop entry carries TWO hooks: the status write and the read-back
# publisher. Merging by hand with an existing Stop hook, it is easy to see the
# first one and miss that only the second is new — which is exactly the read
# --apply does for you.
EOF
      ;;
    *)
      echo "usage: bridgectl.sh scaffold --backend {cline|claude} [--dir=<repo>] [--force]" >&2
      echo "       bridgectl.sh scaffold --backend claude --apply [--settings=<path>]" >&2
      return 2
      ;;
  esac
}
