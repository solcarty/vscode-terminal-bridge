#!/usr/bin/env bash
# bridgectl — single-command CLI front-end to vscode-bridge.sh.
#
# Why this exists: opening/closing a VS Code bridge terminal from a skill used
# to run as a multi-line block (source the helper, then call a shell function).
# A compound/multi-line Bash command never matches a prefix allow rule, so every
# spawn re-prompted for permission. Routing through this wrapper makes each
# bridge action ONE simple command — e.g.
#
#   bash ~/.vscode-terminal-bridge/bin/bridgectl.sh open <tab> <cwd> <cmd> [icon] [color]
#
# which a single allow rule (`Bash(bash ~/.vscode-terminal-bridge/bin/bridgectl.sh:*)`)
# covers cleanly.
#
# This file is bundled with and written to disk by the sdo.terminal-bridge
# extension itself (see bridge.js's writeBundledCli()) — every consuming
# repo calls this one canonical, version-matched copy instead of vendoring its
# own. Edit the copy in this repo's bin/, not the one under
# ~/.vscode-terminal-bridge/.
#
# All subcommands no-op silently outside VS Code / when the bridge is unreachable,
# inheriting that behavior from the sourced helper.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=/dev/null
. "$here/vscode-bridge.sh"

sub="${1:-}"
shift || true

case "$sub" in
  open)   bridge_open   "$@" ;;
  close)  bridge_close  "$@" ;;
  forget) bridge_forget "$@" ;;
  repaint) bridge_repaint "$@" ;;
  send)   bridge_send   "$@" ;;
  nudge)  bridge_nudge  "$@" ;;
  status) bridge_status "$@" ;;
  rename) bridge_rename "$@" ;;
  sweep)  bridge_sweep  "$@" ;;
  bg-task) bridge_bg_task "$@" ;;
  note)    bridge_note    "$@" ;;
  pr)      bridge_pr      "$@" ;;
  stage)   bridge_stage   "$@" ;;
  fields)  bridge_fields  "$@" ;;
  announce) bridge_announce "$@" ;;
  agents)   bridge_agents   "$@" ;;
  output)  bridge_output  "$@" ;;
  hook-output) bridge_hook_output "$@" ;;
  hook-prompt) bridge_hook_prompt "$@" ;;
  list)   bridge_list   "$@" ;;
  hook-status) bridge_hook_status "$@" ;;
  scaffold)    bridge_scaffold    "$@" ;;
  worker)      bridge_worker      "$@" ;;
  ping)
    if [ "${1:-}" = "--node" ]; then
      bridge_ping_node "$2" && echo "reachable" || { echo "unreachable"; exit 1; }
    else
      bridge_ping "$@" && echo "reachable" || { echo "unreachable"; exit 1; }
    fi
    ;;
  *)
    echo "usage: bridgectl.sh {open|close|forget|repaint|send|nudge|status|rename|sweep|list|ping|hook-status|hook-output|hook-prompt|bg-task|note|output|pr|stage|fields|announce|agents|scaffold|worker} [args...]" >&2
    echo "       bridgectl.sh open <name> <cwd> [cmd] [icon] [color] [--node=<name>] [--ref=<ref>] [--cmd-file=<path>]" >&2
    echo "       bridgectl.sh send <name> <text>|--text-file=<path> [--no-submit] [--force] [--mode=auto|paste|literal|join] [--submit-delay=<ms>]" >&2
    echo "         (send refuses when the target sits at an interactive prompt — injected text would answer it. --force overrides.)" >&2
    echo "         (exit 0 means delivered to the terminal, not read: confirm pickup by comparing lastSendAt vs lastHeartbeatAt in \`list\`.)" >&2
    echo "       bridgectl.sh nudge <name> [--force]   # bare Enter — releases a multi-line paste stranded in the input box (delivery=submit-unverified)" >&2
    echo "       bridgectl.sh close <name>    # disposes the terminal AND removes its tracked row; prints outcome JSON" >&2
    echo "       bridgectl.sh forget <name>   # removes the tracked row only, never touches a process" >&2
    echo "       bridgectl.sh repaint   # no-op since v0.29.0: tab titles are set once at open and never renamed" >&2
    echo "       bridgectl.sh output <name> [--n=<1..3>]   # read back what the agent last said (needs the Stop hook-output hook)" >&2
    echo "       bridgectl.sh hook-output   # Stop/SubagentStop hook: publishes last_assistant_message from the payload on stdin" >&2
    echo "       bridgectl.sh note set <text>|--text-file=<path> [--name=<name>]   # publish a handoff for an orchestrator to read" >&2
    echo "       bridgectl.sh note get [<name>] | note clear [--name=<name>]" >&2
    echo "       bridgectl.sh pr <name> <url>   # records a PR url on the terminal record (advisory, last write wins)" >&2
    echo "       bridgectl.sh stage <name> <key> [--detail <text>] | stage <name> --clear   # consumer-defined stage (exit 4: bridge older than v0.34.0, ignorable)" >&2
    echo "       bridgectl.sh fields <name> key=value [key=value...] | fields <name> --clear   # caller-owned fields on the row; key= removes one (exit 4: bridge older than v0.40.0, ignorable)" >&2
    echo "       bridgectl.sh announce <status>   # self-reported presence status for this window's main agent" >&2
    echo "       bridgectl.sh agents   # list every live window's presence-registry entry, any cwd, no bridge required" >&2
    echo "       bridgectl.sh bg-task {start|end|clear} [--name=<name>]   # outstanding background work — a dimension of its own, not a status" >&2
    echo "       bridgectl.sh hook-status <status> [--name=<name>]   # reads Cline's stdin payload or Claude's env" >&2
    echo "       bridgectl.sh scaffold --backend {cline|claude} [--dir=<repo>] [--force]" >&2
    echo "       bridgectl.sh scaffold --backend claude --apply [--settings=<path>]   # merge the hooks into settings.json instead of printing them" >&2
    echo "       bridgectl.sh worker [--prompt=<text>|--prompt-file=<path>] [--permission-mode=<mode>] [--permission-policy=<path>] [--model=<m>] [--resume] [-- <agent args>]" >&2
    echo "         (runs the agent headless in this tab: send goes to its inbox, status comes from its event stream, one worker per cwd)" >&2
    echo "       bridgectl.sh worker answer <name> allow|deny [--message=<text>] [--request-id=<id>] | worker pending <name>" >&2
    echo "       bridgectl.sh ping --node <name>" >&2
    exit 2
    ;;
esac
