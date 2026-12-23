"""Prepares the toolbox LXC for the apps that ServerOS builds and runs in Docker."""

import json
import os
import subprocess
import tempfile
from pathlib import Path


def run(*args):
    subprocess.run(args, check=True, stdin=subprocess.DEVNULL)


def write(path, content, mode=0o644):
    """Writes the file and returns whether its content changed."""
    path = Path(path)
    if path.exists() and path.read_text() == content:
        os.chmod(path, mode)
        return False
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as staged:
        staged.write(content.encode())
        os.fchmod(staged.fileno(), mode)
    os.replace(staged.name, path)
    return True


def main(payload):
    os.umask(0o022)
    os.environ["DEBIAN_FRONTEND"] = "noninteractive"

    # Docker publishes ports by forwarding them, so the forward chain guards the
    # apps. Only Traefik may reach them: Observe has no login of its own. Replace
    # only this table, because a full flush would remove Docker's rules too.
    write(
        "/etc/nftables.conf",
        f"""#!/usr/sbin/nft -f
table inet toolbox
delete table inet toolbox
table inet toolbox {{
	chain forward {{
		type filter hook forward priority filter - 1; policy accept;
		ct state established,related accept
		iifname "veth0" ip saddr {payload["traefik"]} accept
		iifname "veth0" drop
	}}
	chain input {{
		type filter hook input priority filter; policy accept;
		iif lo accept
		iifname "veth0" ip saddr {payload["traefik"]} accept
		iifname "veth0" tcp dport {{ 80, 443, 3001-3008 }} drop
	}}
}}
""",
    )
    run("apt-get", "update", "-qq")
    run("apt-get", "install", "-y", "--no-install-recommends", "nftables")
    run("systemctl", "enable", "nftables")
    run("nft", "-f", "/etc/nftables.conf")

    write(
        "/etc/docker/daemon.json",
        json.dumps({"log-driver": "json-file", "log-opts": {"max-size": "10m", "max-file": "3"}}) + "\n",
    )
    run(
        "apt-get", "install", "-y", "--no-install-recommends",
        "ca-certificates", "curl", "docker-buildx", "docker-cli", "docker-compose", "docker.io", "git",
    )
    run("systemctl", "enable", "--now", "docker")

    write(
        "/etc/ssh/sshd_config.d/10-toolbox.conf",
        "PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin prohibit-password\n",
    )
    run("sshd", "-t")
    # Debian 13's socket-activated sshd cannot rebind its inherited socket on HUP.
    run("systemctl", "restart", "ssh")
    if write(
        "/etc/systemd/journald.conf.d/toolbox.conf",
        "[Journal]\nStorage=persistent\nSystemMaxUse=512M\nMaxRetentionSec=30day\n",
    ):
        run("systemctl", "restart", "systemd-journald")

    # ServerOS installs Caddy with the first app that has a domain, and keeps the
    # sites in serveros.d. Trust Traefik, so that apps see https and the visitor's
    # address, and answer 404 for a name that no app has.
    caddyfile = Path("/etc/caddy/Caddyfile")
    if caddyfile.exists() and write(
        caddyfile,
        f"""{{
	servers {{
		trusted_proxies static {payload["traefik"]}/32
	}}
}}

import /etc/caddy/serveros.d/*.caddy

http:// {{
	respond "Not found" 404
}}
""",
    ):
        run("caddy", "validate", "--config", str(caddyfile))
        run("systemctl", "reload", "caddy")
