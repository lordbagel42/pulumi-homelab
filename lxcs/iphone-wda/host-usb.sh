#!/bin/sh
# Runs on the Proxmox host (optiplex) as root. Gives unprivileged LXC $VMID the
# host's USB bus so usbmuxd inside it can open the iPhone, and keeps working when
# the phone reconnects or re-enumerates under a new /dev/bus/usb/BBB/DDD node.
#   - bind-mount the whole /dev/bus/usb (new nodes appear inside without a restart)
#   - allow usbfs character devices (major 189) in the container's cgroup
#   - a udev rule hands Apple (05ac) USB device nodes to the container's root
#     (host uid 100000), so no other device on the bus becomes writable to it
# Set ACTION=delete to undo.
set -eu
conf="/etc/pve/lxc/${VMID}.conf"
rules=/etc/udev/rules.d/70-iphone-wda-lxc.rules
lines='lxc.cgroup2.devices.allow: c 189:* rwm
lxc.mount.entry: /dev/bus/usb dev/bus/usb none bind,optional,create=dir'

if [ "${ACTION:-create}" = delete ]; then
    rm -f "$rules"
    udevadm control --reload
    if [ -f "$conf" ]; then
        grep -vxF "$lines" "$conf" > "$conf.tmp" || true
        cat "$conf.tmp" > "$conf"
        rm -f "$conf.tmp"
    fi
    exit 0
fi

cat > "$rules.tmp" <<'EOF'
# Managed by pulumi-homelab lxcs/iphone-wda: Apple devices belong to the iphone-wda LXC's root.
SUBSYSTEM=="usb", ENV{DEVTYPE}=="usb_device", ATTR{idVendor}=="05ac", OWNER="100000", MODE="0600"
EOF
mv "$rules.tmp" "$rules"
udevadm control --reload
udevadm trigger --subsystem-match=usb --attr-match=idVendor=05ac

changed=0
printf '%s\n' "$lines" | while IFS= read -r line; do
    grep -qxF "$line" "$conf" || { echo "$line" >> "$conf"; echo added; }
done | grep -q added && changed=1
# Raw lxc.* keys apply only when the container starts.
if [ "$changed" = 1 ] && pct status "$VMID" | grep -q running; then
    pct reboot "$VMID"
fi
pct config "$VMID" | grep -E '^(dev[0-9]|lxc\.|unprivileged)'
