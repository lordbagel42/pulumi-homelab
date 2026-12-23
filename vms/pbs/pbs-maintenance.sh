#!/bin/bash
# Sets pruning, verification, garbage collection and failure alerts on PBS.
# Runs again whenever this file changes, so every step updates what exists.
# Required env vars: ALERT_URL, ALERT_BODY
set -euo pipefail

# upsert "<proxmox-backup-manager command>" <id> <options...>
upsert() {
  local -a kind
  read -r -a kind <<< "$1"
  local id=$2
  shift 2
  local verb=create
  if proxmox-backup-manager "${kind[@]}" show "$id" > /dev/null 2>&1; then
    verb=update
  fi
  proxmox-backup-manager "${kind[@]}" "$verb" "$id" "$@"
}

# The PBS clock is UTC. These times are well after the 02:00 MST backup job.
upsert prune-job daily-prune --store main --schedule 15:30 \
  --keep-daily 7 --keep-weekly 4 --keep-monthly 3
upsert verify-job weekly-verify --store main --schedule 'sun 16:00' \
  --ignore-verified true --outdated-after 60
proxmox-backup-manager datastore update main \
  --gc-schedule 'sat 18:00' --notification-mode notification-system

# PBS keeps the secret part of the address in a file that only root can read.
origin=$(printf '%s' "$ALERT_URL" | cut -d/ -f1-3)
upsert "notification endpoint webhook" homelab-thread \
  --method post --url "$origin/{{ secrets.path }}" \
  --header "name=Content-Type,value=$(printf 'application/json' | base64 -w0)" \
  --body "$(printf '%s' "$ALERT_BODY" | base64 -w0)" \
  --secret "name=path,value=$(printf '%s' "${ALERT_URL#"$origin/"}" | base64 -w0)"
upsert "notification matcher" homelab-failures \
  --target homelab-thread --match-severity warning,error,unknown
# This matcher mails root, and outgoing mail is blocked on this network.
proxmox-backup-manager notification matcher update default-matcher --disable true
