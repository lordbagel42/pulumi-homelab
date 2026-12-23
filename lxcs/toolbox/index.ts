import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as pulumi from "@pulumi/pulumi";
import * as command from "@pulumi/command";
import * as consul from "@pulumi/consul";
import { ProxmoxMachine } from "../../framework/proxmox-machine";
import { tunnelHostname } from "../../framework/cloudflare-dns";
import { ip, ServiceContext } from "../../framework";
import { lxcPassword } from "../../infisical";
import { CLOUDFLARED_IP, TRAEFIK_IP } from "../hashistack";

export const name = "toolbox";
export const dependencies = ["consul-setup", "traefik-setup"];

// The apps with a public address. ServerOS deploys them, and their compose.yaml
// files publish these ports; see README.md.
const apps: Record<string, { port: number; host: string; access?: boolean }> = {
    // Observe has no login of its own.
    "atom-observe": { port: 3001, host: "observe.raygen.dev", access: true },
    "atom-otel": { port: 3002, host: "otel.raygen.dev" },
    "atom-home": { port: 3003, host: "atom-home.raygen.dev" },
    "atom-observe-mcp": { port: 3004, host: "observe-mcp.raygen.dev" },
    "vercel-feedback": { port: 3008, host: "vercel-feedback.raygen.dev" },
};

export function register(ctx: ServiceContext): void {
    const config = new pulumi.Config(name);
    if (!config.getBoolean("enabled")) return;
    if (!ctx.cloudflareProvider || !ctx.consulProvider)
        throw new Error("toolbox routing requires Cloudflare and Consul");
    const secrets = { ...ctx.infisicalConfig, secretPath: "/toolbox" };

    const address = ip(224);
    const machine = new ProxmoxMachine(name, {
        type: "lxc",
        nodeName: "optiplex",
        vmId: 224,
        ip: address,
        cpu: 2,
        cpuLimit: 2,
        // ServerOS builds the apps here too.
        memory: 4096,
        swap: 512,
        disk: 24,
        // Debian 13 systemd and Docker need mount namespaces.
        nesting: true,
        tags: ["toolbox"],
        sshKeys: [ctx.sshKey],
        password: lxcPassword(name, secrets),
    }, { provider: ctx.provider, protect: true });

    // Stage one creates only the protected LXC. Enroll its SSH host key through
    // pct on optiplex, then set toolbox:sshHostKey to provision and route it.
    const hostKey = config.get("sshHostKey");
    if (!hostKey) return;

    const provisioner = fs.readFileSync(path.join(__dirname, "provision.py"), "utf8");
    const install = `set -eu
if ! command -v python3 >/dev/null 2>&1; then
    apt-get update -qq </dev/null
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends python3 ca-certificates </dev/null
fi
python3 -c 'import json,sys; payload=json.load(sys.stdin); namespace={"__name__":"provisioner"}; exec(compile(payload.pop("provisioner"), "provision.py", "exec"), namespace); namespace["main"](payload)'
`;
    const provision = new command.remote.Command("toolbox-provision", {
        connection: {
            host: address,
            user: "root",
            privateKey: ctx.sshPrivateKey,
            hostKey,
            dialErrorLimit: 20,
            perDialTimeout: 10,
        },
        create: install,
        update: install,
        stdin: JSON.stringify({ provisioner, traefik: TRAEFIK_IP }),
        triggers: [crypto.createHash("sha256").update(provisioner).digest("hex")],
        addPreviousOutputInEnv: false,
    }, {
        parent: machine,
        protect: false,
        dependsOn: [machine.machine],
        customTimeouts: { create: "15m", update: "15m" },
    });

    const provider = ctx.consulProvider;
    const node = new consul.Node("toolbox-node", {
        name: "toolbox-svc",
        address,
    }, { provider, dependsOn: [provision] });

    for (const [app, { port, host, access }] of Object.entries(apps)) {
        const dns = tunnelHostname(app, {
            domain: host,
            zone: "raygen.dev",
            tunnelToken: ctx.cloudflaredTunnelToken,
            provider: ctx.cloudflareProvider,
            accessEmails: access ? [config.require("ownerEmail")] : undefined,
        });
        new consul.Service(`${app}-service`, {
            name: app,
            node: node.name,
            address,
            port,
            tags: [
                "traefik.enable=true",
                `traefik.http.routers.${app}.rule=Host(\`${host}\`)`,
                `traefik.http.routers.${app}.entrypoints=web`,
                // Beats the Authentik outpost's path router (100) on these hosts.
                `traefik.http.routers.${app}.priority=200`,
                `traefik.http.services.${app}.loadbalancer.server.port=${port}`,
                // Match the socket peer, so that a LAN request to Traefik can't
                // go around Cloudflare Access.
                ...(access ? [
                    `traefik.http.routers.${app}.middlewares=${app}-tunnel-only@consulcatalog`,
                    `traefik.http.middlewares.${app}-tunnel-only.ipallowlist.sourcerange=${CLOUDFLARED_IP}/32`,
                ] : []),
            ],
        // Wait for the Access gate, which the DNS record depends on.
        }, { provider, dependsOn: [node, dns] });
    }

    // Every other raygen.dev name goes to the web server that ServerOS runs here,
    // so a domain added in ServerOS needs no route of its own. DNS already sends
    // *.raygen.dev to this tunnel. The lowest priority lets every other route win.
    new consul.Service("serveros-domains-service", {
        name: "serveros-domains",
        node: node.name,
        address,
        port: 80,
        tags: [
            "traefik.enable=true",
            "traefik.http.routers.serveros-domains.rule=HostRegexp(`^[a-z0-9-]+\\.raygen\\.dev$`)",
            "traefik.http.routers.serveros-domains.entrypoints=web",
            "traefik.http.routers.serveros-domains.priority=1",
            "traefik.http.services.serveros-domains.loadbalancer.server.port=80",
        ],
    }, { provider, dependsOn: [node] });
}
