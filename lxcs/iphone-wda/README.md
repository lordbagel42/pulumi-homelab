# iPhone WebDriverAgent launcher

Unprivileged Debian LXC **221** (`iphone-wda`) on **optiplex**, `192.168.0.221`,
1 CPU, 1 GiB RAM, 8 GiB on the `hdd` store (local-lvm is nearly full). raygen's
iPhone is plugged into optiplex by USB; this container keeps WebDriverAgent (WDA)
running on it. Agents talk to WDA directly at `http://<iphone-wifi-ip>:8100`.

## Host passthrough

`host-usb.sh` runs on optiplex as root:

- `lxc.mount.entry` bind-mounts the whole `/dev/bus/usb`, and
  `lxc.cgroup2.devices.allow: c 189:* rwm` allows usbfs devices, so the phone keeps
  working after it reconnects under a new `/dev/bus/usb/BBB/DDD` node.
- `/etc/udev/rules.d/70-iphone-wda-lxc.rules` gives Apple (`05ac`) USB nodes to the
  container's root (host uid 100000). That is why the container can stay
  unprivileged: no other USB device becomes writable to it.
- `dev0: /dev/net/tun` (in the container resource) lets `pymobiledevice3 remote
  tunneld` create its tunnels.

## Services

- `usbmuxd` runs as root, always on (Debian's unit starts it from udev, which a
  container doesn't have). Pair records are in `/var/lib/lockdown`.
- `usbmuxd-rescan` restarts usbmuxd when `/dev/bus/usb` changes: without udevd,
  libusb never reports a reconnected phone.
- `pmd3-tunneld` runs `pymobiledevice3 remote tunneld` as root.
- `iphone-wda` runs `iphone.py up` as user `iphone-wda`, state in
  `/var/lib/iphone-wda`. `IPHONE_IP` (config `iphone-wda:iphoneIp`, default
  `192.168.0.29`) is a fallback way to find WDA.

pymobiledevice3 is a uv tool in `/opt/uv/tools`, linked into `/usr/local/bin`.

## Toolkit

The iphone-wda toolkit is not in this repository. Copy it to `/opt/iphone-wda`
(`host/iphone.py`, `host/install-wda.sh`, `dist/WebDriverAgentRunner.ipa`), and put
a Linux x86_64 `plumesign` (Impactor v2.7.3 plus the toolkit's
`vm/impactor-sign-xctest.patch`) at `/opt/iphone-wda/dist/plumesign`.

## Re-signing every 7 days

With the phone plugged in, as root: `/opt/iphone-wda/host/install-wda.sh`. The
first run asks for the Apple Account login; plumesign keeps it in
`/root/.config/PlumeImpactor`.
