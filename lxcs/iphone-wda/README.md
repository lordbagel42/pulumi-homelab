# iPhone WebDriverAgent launcher

Unprivileged Debian LXC **221** (`iphone-wda`) on **optiplex**, `192.168.0.221`,
3 CPUs, 1 GiB RAM, 8 GiB on the `hdd` store (local-lvm is nearly full). raygen's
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
  `/var/lib/iphone-wda`. It finds WDA through tunneld's tunnel address, and with
  `WDA_LISTEN=8100` serves it at `http://192.168.0.221:8100` (LAN only, no auth)
  whatever the phone's Wi-Fi IP is. `WDA_MJPEG_LISTEN=9100` does the same for
  WDA's MJPEG screen stream.
- `iphone-api` runs `iphone.py serve` on port 8200, a bearer-token API over WDA.
  It listens on the LAN because Traefik (LXC 203) proxies it: a Consul service
  with Traefik tags routes `https://iphone.bagelindustries.com`, and the existing
  `*.bagelindustries.com` Cloudflare tunnel carries it, like orca. The token is
  Infisical `prod` `/iphone-wda/IPHONE_API_TOKEN` (created by `managedSecret`);
  Pulumi writes it to `/etc/iphone-wda/api.env` (root, 0600).
- The same site shows a live view of the screen at `/`, behind a password:
  Infisical `prod` `/iphone-wda/IPHONE_VIEW_PASSWORD`, also in `api.env`.
- `POST /bug` forwards bug reports to an Amp webhook. Its URL is a credential, set by
  hand in Infisical `prod` `/iphone-wda/IPHONE_BUG_WEBHOOK_URL` (read with `optionalSecret`,
  so it may be empty) and written to `api.env` with the others.
- `iphone-relay` runs `node relay.ts` (screen-relay engine, port 8300 on loopback)
  as user `iphone-wda`. It transcodes the MJPEG stream to H.264 with ffmpeg while
  someone watches, and `serve` forwards `/relay` and screen-relay's other paths to
  it after the same cookie or token checks. Node 24 is the official tarball in
  `/opt`; after deploying the toolkit, run `pnpm install --frozen-lockfile` in
  `/opt/iphone-wda/relay`.
- `iphone-wda-resign.timer` checks every 6 hours and 10 minutes after boot, and
  runs `install-wda.sh` once the last success
  (`/var/lib/iphone-wda-resign/last-success`) is 6 days old. It fails with a clear
  message until plumesign has an Apple Account login.

pymobiledevice3 is a uv tool in `/opt/uv/tools`, linked into `/usr/local/bin`.

## Toolkit

The toolkit is https://github.com/lordbagel42/remote-iphone. Copy a checkout to
`/opt/iphone-wda`, with the release's `dist/WebDriverAgentRunner.ipa`, and put
a Linux x86_64 `plumesign` (Impactor v2.7.3 plus the toolkit's
`vm/impactor-sign-xctest.patch`) at `/opt/iphone-wda/dist/plumesign`.

## Re-signing every 7 days

Log plumesign in once (it keeps the login in `/root/.config/PlumeImpactor`), then
start the first re-sign:

    ssh -t root@192.168.0.221 '/opt/iphone-wda/dist/plumesign account login -u <apple-id-email> && systemctl start iphone-wda-resign'

After that the timer re-signs on its own. Check with `journalctl -u iphone-wda-resign`.
