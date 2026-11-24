import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import * as pulumi from "@pulumi/pulumi";
import * as command from "@pulumi/command";
import { ProxmoxMachine } from "../../framework/proxmox-machine";
import { ip, ServiceContext } from "../../framework";
import { lxcPassword, managedSecret, optionalSecret } from "../../infisical";
import { ansibleProvision } from "../../utils/ansible";

export const name = "iphone-wda";
export const provides = ["iphone-wda-setup"];
export const dependencies = ["consul-setup"];

// Always-on launcher for WebDriverAgent on raygen's iPhone, which is plugged into
// optiplex by USB. See README.md.
export function register(ctx: ServiceContext): void {
    const config = new pulumi.Config(name);
    if (!config.getBoolean("enabled")) return;
    if (!ctx.proxmoxPassword) throw new Error("iphone-wda needs proxmoxPassword for the host USB setup");
    if (!ctx.consulProvider) throw new Error("iphone-wda needs Consul for its Traefik route");

    const VMID = 221;
    const address = ip(VMID);
    const machine = new ProxmoxMachine(
        name,
        {
            type: "lxc",
            nodeName: "optiplex",
            vmId: VMID,
            ip: address,
            cpu: 3,
            memory: 1024,
            disk: 8,
            // local-lvm is ~95% full; the hdd directory store has room.
            datastoreId: "hdd",
            // Debian 13 systemd needs mount namespaces for its services.
            nesting: true,
            // pymobiledevice3 tunneld makes a TUN interface per phone tunnel.
            devicePassthroughs: [{ path: "/dev/net/tun" }],
            dnsServers: ["192.168.0.1"],
            tags: ["iphone"],
            sshKeys: [ctx.sshKey],
            password: lxcPassword(name, ctx.infisicalConfig),
            // The phone API checks its own bearer token, so no Authentik middleware.
            reverseProxy: { domain: "iphone.bagelindustries.com", port: 8200 },
            consulProvider: ctx.consulProvider,
        },
        { provider: ctx.provider, protect: true },
    );

    const script = path.join(__dirname, "host-usb.sh");
    const run = (action: string) => `ACTION=${action} VMID=${VMID} sh -s <<'HOST_USB'\n${fs.readFileSync(script, "utf8")}\nHOST_USB`;
    const hostUsb = new command.remote.Command(
        "iphone-wda-host-usb",
        {
            connection: { host: "192.168.0.10", user: "root", password: ctx.proxmoxPassword },
            create: run("create"),
            update: run("create"),
            delete: run("delete"),
            triggers: [crypto.createHash("sha256").update(fs.readFileSync(script)).digest("hex")],
        },
        { parent: machine, dependsOn: [machine.machine] },
    );

    const provision = ansibleProvision("iphone-wda-provision", {
        host: address,
        playbookPath: path.join(__dirname, "playbook.yml"),
        sshPrivateKey: ctx.sshPrivateKey,
        dependsOn: [hostUsb],
    });

    // Agents outside the LAN (Executor) read the same token from Infisical.
    const secrets = { ...ctx.infisicalConfig, secretPath: "/iphone-wda" };
    const apiToken = managedSecret("IPHONE_API_TOKEN", secrets);
    // The live view's login password: 24 URL-safe characters, typeable on a phone.
    const viewPassword = managedSecret(
        "IPHONE_VIEW_PASSWORD",
        secrets,
        `openssl rand -base64 18 | tr '+/' '-_'`,
    );
    // The Amp webhook that posts POST /bug reports into the thread that maintains the toolkit.
    const bugWebhookUrl = optionalSecret("IPHONE_BUG_WEBHOOK_URL", secrets);
    const apiEnv = new command.local.Command(
        "iphone-wda-api-env",
        {
            interpreter: ["/bin/bash", "-c"],
            create: `
set -euo pipefail
key=$(mktemp)
chmod 600 "$key"
printf '%s\\n' "$_SSH_KEY" > "$key"
trap 'rm -f "$key"' EXIT
printf 'IPHONE_API_TOKEN=%s\\nIPHONE_VIEW_PASSWORD=%s\\nIPHONE_BUG_WEBHOOK_URL=%s\\n' "$_TOKEN" "$_VIEW_PASSWORD" "$_BUG_WEBHOOK_URL" | ssh -i "$key" -o StrictHostKeyChecking=no -o ConnectTimeout=10 root@${address} \\
    "install -d -m 0700 /etc/iphone-wda && umask 077 && cat > /etc/iphone-wda/api.env && systemctl restart iphone-api"
`.trim(),
            environment: { _SSH_KEY: ctx.sshPrivateKey, _TOKEN: apiToken, _VIEW_PASSWORD: viewPassword, _BUG_WEBHOOK_URL: bugWebhookUrl },
            logging: "none",
        },
        { dependsOn: [provision], additionalSecretOutputs: ["stdout", "stderr"] },
    );
    ctx.commands.set("iphone-wda-setup", apiEnv);
}
