#!/bin/sh
# Runs on the tower Proxmox host. Keeps the RX 550 out of runtime suspend:
# amdgpu evicts every VRAM buffer to system memory (GTT) on suspend, so the
# models served from LXC 223 would read their weights over PCIe after each idle
# gap. ACTION=create installs the udev rule and applies it now; ACTION=delete
# restores the kernel default.
set -eu

RULE=/etc/udev/rules.d/80-llama-cpp-gpu-runpm.rules

gpus() {
    for dev in /sys/bus/pci/devices/*; do
        if [ "$(cat "$dev/vendor")" = 0x1002 ] && [ "$(cat "$dev/device")" = 0x699f ]; then
            echo "$dev"
        fi
    done
}

case "${ACTION:?}" in
create)
    cat > "$RULE.tmp" <<'EOF'
# Managed by pulumi-homelab lxcs/llama-cpp: keep the RX 550 out of runtime suspend.
ACTION!="remove", SUBSYSTEM=="pci", ATTR{vendor}=="0x1002", ATTR{device}=="0x699f", ATTR{power/control}="on"
EOF
    chmod 644 "$RULE.tmp"
    mv "$RULE.tmp" "$RULE"
    udevadm control --reload
    found=
    for dev in $(gpus); do
        echo on > "$dev/power/control"
        found=1
        echo "$dev: control=$(cat "$dev/power/control") status=$(cat "$dev/power/runtime_status")"
    done
    [ -n "$found" ] || { echo "RX 550 (1002:699f) not found" >&2; exit 1; }
    ;;
delete)
    rm -f "$RULE"
    udevadm control --reload
    for dev in $(gpus); do
        echo auto > "$dev/power/control"
    done
    ;;
*)
    echo "unknown ACTION=$ACTION" >&2
    exit 1
    ;;
esac
