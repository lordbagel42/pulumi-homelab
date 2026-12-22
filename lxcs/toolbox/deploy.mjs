#!/usr/bin/env node
// Builds an app from apps.yaml as its .amp/box.yaml says and runs it in the
// toolbox LXC:
//
//   node lxcs/toolbox/deploy.mjs <app> [branch or commit]
//
// Run it where 192.168.0.224 is reachable (NetBird or homelab-amp), with git
// access to the app's repository and the tools its build uses. The previous
// release comes back if the new one doesn't open its port within a minute.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";

const HOST = "192.168.0.224";
const file = (path) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
const apps = yaml.load(file("./apps.yaml"));
const hostKey = yaml.load(file("../../Pulumi.homelab.yaml")).config["toolbox:sshHostKey"];

const [name, ref = apps[name]?.branch ?? "HEAD"] = process.argv.slice(2);
const app = apps[name];
if (!app) {
    console.error(`usage: deploy.mjs <app> [ref]\napps: ${Object.keys(apps).join(", ")}`);
    process.exit(2);
}

const work = mkdtempSync(join(tmpdir(), "toolbox-"));
process.on("exit", () => rmSync(work, { recursive: true, force: true }));
const run = (command, args, options) =>
    execFileSync(command, args, { stdio: ["ignore", "inherit", "inherit"], ...options });

const source = join(work, "source");
run("git", ["init", "-q", source]);
run("git", ["-C", source, "fetch", "-q", "--depth", "1", app.repo, ref]);
run("git", ["-C", source, "checkout", "-q", "FETCH_HEAD"]);
const commit = execFileSync("git", ["-C", source, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

const root = join(source, app.root ?? "");
const box = yaml.load(readFileSync(join(root, ".amp/box.yaml"), "utf8"));
const services = Object.values(box.services);
if (services.length !== 1 || box.source !== false || !box.artifacts?.length)
    throw new Error(".amp/box.yaml must have one service, source: false and artifacts");
const [service] = services;

if (box.build) {
    run("bash", ["-c", box.build], {
        cwd: root,
        env: {
            ...process.env,
            CI: "true",
            AMP_DEPLOYMENT_NAME: name,
            AMP_DEPLOYMENT_URL: app.host ? `https://${app.host}/` : `http://${HOST}:${app.port}/`,
        },
    });
}

const release = `${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}-${commit.slice(0, 7)}`;
const base = `/srv/toolbox/${name}`;
const state = `/var/lib/toolbox/${name}`;
// Quoted for systemd: % starts a specifier and $ a variable.
const quote = (text) => `"${text.replace(/[\\"]/g, "\\$&").replaceAll("%", "%%")}"`;
const unit = `[Unit]
Description=${name} (${app.repo})
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
User=tb-${name}
Group=tb-${name}
Environment=HOME=${state}
${Object.entries(service.env ?? {}).map(([key, value]) => `Environment=${quote(`${key}=${value}`)}\n`).join("")}EnvironmentFile=/etc/toolbox/${name}.env
WorkingDirectory=${join(base, "releases", release, service.cwd ?? "")}
ExecStart=/bin/bash -c ${quote(service.command).replaceAll("$", "$$$$")}
Restart=always
RestartSec=2
UMask=0077
NoNewPrivileges=yes
PrivateTmp=yes
ProtectHome=yes
ProtectProc=invisible
ProtectSystem=strict
ReadWritePaths=${state}
TimeoutStopSec=30

[Install]
WantedBy=multi-user.target
`;

const knownHosts = join(work, "known_hosts");
writeFileSync(knownHosts, `${HOST} ${hostKey}\n`);
const ssh = [
    "-i", process.env.TOOLBOX_SSH_KEY ?? join(homedir(), ".ssh/proxmox-pulumi"),
    "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=yes", "-o", `UserKnownHostsFile=${knownHosts}`,
    `root@${HOST}`,
];
const target = `${base}/releases/${release}`;
const archive = join(work, "release.tar.gz");
run("tar", ["-C", root, "-czf", archive, "--", ...box.artifacts]);
const upload = spawnSync("bash", ["-c", 'ssh "$@" < "$0"', archive, ...ssh,
    `mkdir -p ${target} && tar -xz --no-same-owner -C ${target} && chmod -R a+rX /srv/toolbox/${name}`,
], { stdio: "inherit" });
if (upload.status !== 0) process.exit(1);

const activate = `set -eu
unit=/etc/systemd/system/toolbox-${name}.service
old=$(mktemp)
if [ -f "$unit" ]; then cp "$unit" "$old"; else rm "$old"; fi
cat > "$unit" <<'UNIT'
${unit}UNIT
systemctl daemon-reload
systemctl enable -q toolbox-${name}
systemctl restart toolbox-${name}
for _ in $(seq 60); do
    if [ -n "$(ss -Hltn 'sport = :${app.port}')" ] && systemctl is-active -q toolbox-${name}; then
        rm -f "$old"
        ls -1d ${base}/releases/* | head -n -3 | xargs -r rm -rf
        echo "${name} runs ${commit}"
        exit 0
    fi
    sleep 1
done
journalctl -u toolbox-${name} -n 40 --no-pager
if [ -f "$old" ]; then
    mv "$old" "$unit"; chmod 644 "$unit"; systemctl daemon-reload; systemctl restart toolbox-${name}
    echo "${name} did not open port ${app.port}; the previous release runs again" >&2
else
    systemctl disable -q --now toolbox-${name}
    echo "${name} did not open port ${app.port}" >&2
fi
rm -rf ${target}
exit 1
`;
const result = spawnSync("ssh", [...ssh, "bash -s"], { input: activate, stdio: ["pipe", "inherit", "inherit"] });
process.exit(result.status ?? 1);
