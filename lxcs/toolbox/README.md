# Toolbox

LXC **224** on optiplex, `192.168.0.224`: small always-on apps that ran on the
Amp Box `raygen/toolbox` until December 22, 2026. [apps.yaml](apps.yaml) lists
them with their ports, hostnames and secrets.

| App | Address | Data in `/var/lib/toolbox/<app>/data` |
| --- | --- | --- |
| `atom-observe` | https://observe.raygen.dev (Cloudflare Access) | `telemetry.sqlite`, 30 days, several GB |
| `atom-otel` | https://otel.raygen.dev (bearer token) | none |
| `atom-observe-mcp` | https://observe-mcp.raygen.dev/mcp (bearer token) | none |
| `atom-home` | https://atom-home.raygen.dev (Atom sign-in) | `home.db` |
| `vercel-feedback` | https://vercel-feedback.raygen.dev (Amp sign-in, tokens) | `feedback.sqlite` |
| `daytona-orbs`, `colab-orbs`, `archil-orbs` | none; they dial out to Amp | colab: SSH key and sessions |

nftables lets only Traefik reach the app ports. Observe has no login of its own,
so its route also accepts only cloudflared, behind Access. The nightly
Proxmox backup covers the container.

## Deploy an app

```sh
node lxcs/toolbox/deploy.mjs <app> [branch or commit]
```

Run it from a checkout with `pnpm install` done, on the LAN or NetBird, with
`~/.ssh/proxmox-pulumi` (or `TOOLBOX_SSH_KEY`). It builds what the app's
`.amp/box.yaml` says, ships it to `/srv/toolbox/<app>/releases`, and goes back to
the previous release if the port doesn't open within a minute. Apps still get
the `AMP_DEPLOYMENT_*` variables they had on the Box. Run one controller per orb
provider token: stop any other copy first.

```sh
ssh root@192.168.0.224 systemctl status 'toolbox-*'
ssh root@192.168.0.224 journalctl -u toolbox-atom-home -n 100
```

## Change a secret, route or app

Secrets are in Infisical (`prod`, `/toolbox`). Edit those or `apps.yaml`, then
apply only this module. **Do not run a whole-stack update for it:** `main` doesn't
have every live service, so Pulumi would try to delete the others. `HOSTED=true`
matches the provider settings CI saved.

```sh
export HOSTED=true
bash lxcs/artifacts/fetch-bundle.sh
pulumi preview --stack homelab --json | jq -r '.steps[].urn' | grep -E 'toolbox|<app>'
pulumi preview --stack homelab --target '<urn>' ...
```

Pulumi reads a secret once. After changing one, also pass
`--replace` and `--target` for its `read-secret-<NAME>`, and target
`toolbox-provision`, which rewrites the env file and restarts the app.

## Create it again

With `toolbox:sshHostKey` unset, target the component, the container and
`lxc-password-toolbox`. Read the host key with
`pct exec 224 -- cat /etc/ssh/ssh_host_ed25519_key.pub` on optiplex, set it, then
target the rest. Restore the data directories before deploying the apps.
