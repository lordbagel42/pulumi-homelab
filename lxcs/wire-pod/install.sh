#!/bin/bash
# Installs wire-pod with its own setup.sh (VOSK, English) as wire-pod.service and
# runs its first-run setup in IP mode. Safe to rerun: it rebuilds only when the
# pinned commit changes and never regenerates existing certificates.
set -euo pipefail

commit="${1:?usage: install.sh <wire-pod commit> <server ip>}"
server_ip="${2:?usage: install.sh <wire-pod commit> <server ip>}"
dir=/wire-pod
export DEBIAN_FRONTEND=noninteractive

apt-get update -qq </dev/null
apt-get install -y --no-install-recommends git ca-certificates curl </dev/null

if [ ! -d "$dir/.git" ]; then
    git clone https://github.com/kercre123/wire-pod "$dir"
fi
cd "$dir"
if [ "$(git rev-parse HEAD)" != "$commit" ]; then
    git fetch origin
    # setup.sh rewrites chipper/go.mod and go.sum; it reapplies them on rebuild.
    git checkout -f --detach "$commit"
    rm -f chipper/chipper
fi
if [ ! -x chipper/chipper ]; then
    systemctl stop wire-pod 2>/dev/null || true
    STT=vosk ./setup.sh daemon-enable </dev/null
fi
systemctl enable wire-pod
systemctl restart wire-pod

api=http://127.0.0.1:8080
for _ in $(seq 60); do
    curl -fsS "$api/api/is_running" >/dev/null 2>&1 && break
    sleep 2
done

# First-run setup, as the web UI's initial page does it: English VOSK model,
# then IP mode on 443, which writes certs/cert.crt and certs/server_config.json.
if [ ! -f certs/server_config.json ]; then
    set_language() {
        curl -fsS -H 'Content-Type: application/json' \
            -d '{"language":"en-US"}' "$api/api/set_stt_info"
    }
    if [ "$(set_language)" = "downloading language model..." ]; then
        for _ in $(seq 150); do
            status="$(curl -fsS "$api/api/get_download_status")"
            case "$status" in
                *success*) break ;;
                *error*) echo "vosk model download failed: $status" >&2; exit 1 ;;
            esac
            sleep 2
        done
    fi
    curl -fsS "$api/api-chipper/use_ip?port=443"
    echo
fi

grep -q "\"chipper\":\"$server_ip:443\"" certs/server_config.json || {
    echo "certs/server_config.json does not point at $server_ip:443:" >&2
    cat certs/server_config.json >&2
    exit 1
}
for _ in $(seq 30); do
    curl -fsS http://127.0.0.1/ok >/dev/null 2>&1 && exit 0
    sleep 2
done
echo "wire-pod did not answer on port 80 after setup" >&2
exit 1
