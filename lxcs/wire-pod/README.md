# wire-pod

Dedicated unprivileged Debian LXC **222** on **optiplex**, address
`192.168.0.222`, with 2 CPUs, 2 GiB RAM (1 GiB swap) and a 16 GiB disk. It runs
[wire-pod](https://github.com/kercre123/wire-pod), the self-hosted voice and SDK
server for the Anki Vector robot, as `wire-pod.service`. Pulumi protects the
container: the robot trusts the certificate wire-pod generated here, so
recreating it means setting the robot up again.

wire-pod is installed in `/wire-pod` at the commit pinned in `index.ts`, built by
its own `setup.sh daemon-enable` with VOSK speech-to-text. Provisioning then runs
the web UI's first-run setup through its API: the English (`en-US`) VOSK model,
then IP mode on port 443. That writes `/wire-pod/certs/cert.crt`, `cert.key` and
`server_config.json` for `192.168.0.222`. Provisioning never regenerates an
existing `server_config.json` and never starts robot setup.

| Port | Serves |
| ---- | ------ |
| 443  | gRPC with TLS for the robot: chipper, jdocs, token (reflection enabled) |
| 80   | `/ok` connection check |
| 8080 | web UI |

## Deployment

Stack configuration is under `wire-pod`:

- `enabled`: opt in to creating the service.
- `sshHostKey`: the container's SSH host public key, read through
  `pct exec 222 -- cat /etc/ssh/ssh_host_ed25519_key.pub` on optiplex.

The container root password is `WIRE_POD_ROOT_PASSWORD` in Infisical (`prod`,
`/wire-pod`); normal administration uses SSH. Changing `install.sh` or the pinned
commit reruns provisioning, which rebuilds only when the commit changed.

## Operate

```sh
ssh root@192.168.0.222
systemctl status wire-pod
journalctl -u wire-pod -f
cat /wire-pod/certs/server_config.json
```
