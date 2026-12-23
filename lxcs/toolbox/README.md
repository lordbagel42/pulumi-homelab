# Toolbox

LXC **224** on optiplex, `192.168.0.224`: small always-on apps that ran on the
Amp Box `raygen/toolbox` until December 22, 2026. ServerOS builds and runs them
in Docker from GitHub, as the machine
[toolbox](https://cloud.serveros.com/raygen-rupe/machines/325537).

| ServerOS app | Compose file | Addresses | Volume |
| --- | --- | --- | --- |
| `atom-observe` | `observe/compose.yaml` in atom | https://observe.raygen.dev (Cloudflare Access), https://otel.raygen.dev and https://observe-mcp.raygen.dev/mcp (bearer tokens) | `serveros-atom-observe_data`, 30 days of telemetry, several GB |
| `atom-home` | `compose.yaml` in atom-home | https://atom-home.raygen.dev (Atom sign-in) | `serveros-atom-home_data` |
| `vercel-feedback` | `feedback/compose.yaml` in b | https://vercel-feedback.raygen.dev (Amp sign-in, tokens) | `serveros-vercel-feedback_data` |
| `orb-things` | `compose.yaml` in orb-things | none; the controllers dial out to Amp | `serveros-orb-things_colab`, the SSH key and sessions |

Until ServerOS can read the private repository orb-things, its three controllers
run as the systemd units `toolbox-daytona-orbs`, `toolbox-colab-orbs` and
`toolbox-archil-orbs`. Run one controller per orb provider token: stop a unit
before its replacement starts.

This module makes the container, Docker, the firewall and the public routes.
nftables lets only Traefik reach the published ports. Observe has no login of its
own, so its route also accepts only cloudflared, behind Access. The nightly
Proxmox backup covers the container.

## Deploy or change an app

Deploy, roll back and read logs in ServerOS. Deploy without a domain or a free
address: with one, ServerOS installs Caddy, and Traefik already does the routing.

Secrets are in Infisical (`prod`, `/toolbox`), under the names each
`compose.yaml` uses. After you change one there, change it in the app's ServerOS
settings too, which deploys the app again.

Don't remove an app's containers by hand. ServerOS copies the data out of the
running containers before each deploy, and the deploy fails without them.

## Change the container or a route

Apply only this module, with an explicit `--target` for each resource.
`HOSTED=true` matches the provider settings CI saved.

```sh
export HOSTED=true
bash lxcs/artifacts/fetch-bundle.sh
pulumi preview --stack homelab --json | jq -r '.steps[].urn' | grep toolbox
pulumi preview --stack homelab --target '<urn>' ...
```

Changing the container's memory restarts it.

## Create it again

With `toolbox:sshHostKey` unset, target the component, the container and
`lxc-password-toolbox`. Read the host key with
`pct exec 224 -- cat /etc/ssh/ssh_host_ed25519_key.pub` on optiplex, set it, then
target the rest. Connect the machine to ServerOS, deploy the apps and restore
their volumes.
