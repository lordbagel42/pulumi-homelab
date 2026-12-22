"""Prepares the toolbox LXC for its apps; secrets arrive only over stdin.

deploy.mjs ships the apps themselves and writes their systemd units.
"""

import hashlib
import json
import os
import pwd
import subprocess
import tarfile
import tempfile
import urllib.request
from pathlib import Path

# The Node the apps ran on before, and that native addons are built for.
NODE = "v26.15.1"
NODE_SHA256 = "382e7f8a496c242fcfa2063d23d7904cb5b0629a6cb059e26548f047511e41ae"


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


def install_node():
    node = Path("/usr/local/bin/node")
    if node.exists():
        version = subprocess.run([node, "--version"], capture_output=True, text=True)
        if version.stdout.strip() == NODE:
            return
    name = f"node-{NODE}-linux-x64"
    with tempfile.TemporaryDirectory() as folder:
        archive = Path(folder) / "node.tar.xz"
        urllib.request.urlretrieve(f"https://nodejs.org/dist/{NODE}/{name}.tar.xz", archive)
        with archive.open("rb") as file:
            if hashlib.file_digest(file, "sha256").hexdigest() != NODE_SHA256:
                raise ValueError("Node checksum mismatch")
        with tarfile.open(archive) as package:
            package.extractall(folder, filter="data")
        run("cp", "-a", f"{folder}/{name}/.", "/usr/local/")
    run("chown", "-R", "root:root", "/usr/local")


def quote(value):
    # systemd reads everything up to the next single quote literally.
    if "'" in value or "\0" in value:
        raise ValueError("Environment values can't contain single quotes")
    return f"'{value}'"


def main(payload):
    os.umask(0o022)
    os.environ["DEBIAN_FRONTEND"] = "noninteractive"
    run("apt-get", "update", "-qq")
    # Node needs libatomic1; colab-orbs runs ssh, ssh-keygen, flock and the system Python.
    run(
        "apt-get", "install", "-y", "--no-install-recommends",
        "ca-certificates", "curl", "git", "libatomic1", "nftables", "openssh-client", "sqlite3", "xz-utils", "zstd",
    )
    install_node()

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

    # The apps listen on every address and some have no login, so only Traefik
    # may reach them.
    ports = ", ".join(str(app["port"]) for app in payload["apps"].values())
    write(
        "/etc/nftables.conf",
        f"""#!/usr/sbin/nft -f
flush ruleset
table inet filter {{
	chain input {{
		type filter hook input priority filter; policy accept;
		iif lo accept
		ip saddr {payload["traefik"]} tcp dport {{ {ports} }} accept
		tcp dport {{ {ports} }} drop
	}}
}}
""",
    )
    run("systemctl", "enable", "nftables")
    run("systemctl", "restart", "nftables")

    Path("/etc/toolbox").mkdir(mode=0o700, exist_ok=True)
    for name, app in payload["apps"].items():
        user = f"tb-{name}"
        home = Path("/var/lib/toolbox") / name
        try:
            pwd.getpwnam(user)
        except KeyError:
            run("useradd", "--system", "--home-dir", str(home), "--shell", "/usr/sbin/nologin", user)
        home.parent.mkdir(exist_ok=True)
        for folder in (home, home / "data"):
            folder.mkdir(exist_ok=True)
            os.chmod(folder, 0o700)
            run("chown", f"{user}:{user}", str(folder))
        env = "".join(f"{key}={quote(value)}\n" for key, value in sorted(app["env"].items()))
        if write(f"/etc/toolbox/{name}.env", env, 0o600):
            unit = Path(f"/etc/systemd/system/toolbox-{name}.service")
            if unit.exists():
                run("systemctl", "try-restart", unit.name)
