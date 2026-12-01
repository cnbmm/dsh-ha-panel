#!/usr/bin/env bash
# ============================================================================
# boot-strap.sh — sandbox-boot guardian bootstrap
#
# WHY THIS EXISTS (proven 2026-09-27 via /tmp/boot-timeline.log):
#   When the sandbox reboots, the platform boot flow ONLY runs the project's
#   dev script (`bun run dev`). Every other process — root-guardian, dsh,
#   panel-watchdog, ws-relay — is wiped and never restarted automatically.
#   That gap caused the "老是掉线" outage (20:32 UTC sandbox reboot; dsh was
#   dark for ~37 min until manual recovery).
#
# FIX: hook guardian cold-start into the dev script. Guardian then revives
#   dsh / watchdog / ws-relay within ~1-2 min of every sandbox boot.
#
# Idempotent: skips silently when guardian (:3096) is already healthy.
# Never blocks the dev server (fast, fire-and-forget, `;` in dev script).
# ============================================================================
LOG="/home/z/my-project/mini-services/root-guardian/bootstrap.log"
GUARDIAN_DIR="/home/z/my-project/mini-services/root-guardian"
BUN="/usr/local/bin/bun"

log() { echo "[$(date -u +%FT%TZ)] $*" >> "$LOG" 2>/dev/null; }

if curl -s -m 2 -o /dev/null http://127.0.0.1:3096/healthz 2>/dev/null; then
  log "guardian already healthy on :3096 — skip"
  exit 0
fi

log "guardian not responding — issuing cold start (boot-time or manual)"
mkdir -p "$GUARDIAN_DIR"
cd "$GUARDIAN_DIR" || { log "FATAL: cannot cd $GUARDIAN_DIR"; exit 0; }

# Double-fork style detach: setsid + nohup + & so the guardian survives the
# death of this shell / the dev process tree; init re-parents it.
if command -v setsid >/dev/null 2>&1; then
  setsid nohup "$BUN" index.ts >> guardian-stdout.log 2>&1 < /dev/null &
else
  ( nohup "$BUN" index.ts >> guardian-stdout.log 2>&1 < /dev/null & )
fi
disown 2>/dev/null

log "guardian spawn issued (cwd=$GUARDIAN_DIR)"
exit 0
