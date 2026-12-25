#!/usr/bin/env bash
# Starts a server with three made-up sessions, searches them, and removes everything again.
# It doesn't read your own sessions, start an agent or call a model.
set -euo pipefail
demo=$(cd "$(dirname "$0")" && pwd)
dir=$(mktemp -d)
export HUB_CONFIG_DIR="$dir/config" HUB_DATA_DIR="$dir/data" HUB_MANAGED_SKILLS=off
hub() { bun "$demo/../../src/bin.ts" "$@"; }
pids=()
stop() { kill "${pids[@]}" 2>/dev/null || true; wait 2>/dev/null || true; rm -rf "$dir"; }
trap stop EXIT
trap "exit 130" INT TERM
fail() { echo "The demo stopped: $1. What the server and the agent wrote:" >&2; cat "$dir"/*.log >&2; exit 1; }

command -v bun >/dev/null || { echo "The demo needs Bun: https://bun.sh" >&2; exit 1; }
if (: > /dev/tcp/127.0.0.1/7449) 2>/dev/null; then echo "The demo needs port 7449, and something else is using it." >&2; exit 1; fi
mkdir -p "$HUB_CONFIG_DIR" "$HUB_DATA_DIR"
sed "s#@DEMO@#$demo#" "$demo/hub.yaml" > "$HUB_CONFIG_DIR/hub.yaml"

bun "$demo/../../src/bin.ts" server > "$dir/server.log" 2>&1 & pids+=($!)   # not hub: that would be a subshell, and Bun would outlive it
for _ in {1..50}; do curl -sf http://127.0.0.1:7449/healthz >/dev/null && break; sleep 0.2; done
code=$(hub admin enroll demo 2>>"$dir/server.log" | grep -oE '[A-Z0-9]{4}(-[A-Z0-9]{4})+' | head -1) || fail "no code to enroll with"
hub enroll --code "$code" --server http://127.0.0.1:7449 > "$dir/enroll.log" 2>&1 || fail "this machine couldn't enroll"
bun "$demo/../../src/bin.ts" agent > "$dir/agent.log" 2>&1 & pids+=($!)
for _ in {1..60}; do hub search --no-log "recipe" 2>/dev/null | grep -q "hub show" && break; sleep 0.5; done

show() { echo; echo "\$ hub $1"; eval "hub $1"; }
show 'search "thumbnail cache"' || fail "the search failed"
show 'search "progress bar"' || fail "the search failed"
session=$(hub search --no-log --json "thumbnail cache" | grep -oE '"session_id": *"[^"]+"' | head -1 | cut -d'"' -f4)
[ -n "$session" ] || fail "nothing was found"
show "show $session"
echo; echo "That was a Claude Code session and a Codex session, found with one command. Everything is removed again."
