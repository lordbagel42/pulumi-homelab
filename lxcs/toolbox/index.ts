import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as jsyaml from "js-yaml";
import * as pulumi from "@pulumi/pulumi";
import * as command from "@pulumi/command";
import * as consul from "@pulumi/consul";
import { ProxmoxMachine } from "../../framework/proxmox-machine";
import { tunnelHostname } from "../../framework/cloudflare-dns";
import { ip, ServiceContext } from "../../framework";
import { lxcPassword, readSecret } from "../../infisical";
import { CLOUDFLARED_IP, TRAEFIK_IP } from "../hashistack";

export const name = "toolbox";
export const dependencies = ["consul-setup", "traefik-setup"];

interface App {
    port: number;
    host?: string;
    access?: boolean;
    env?: Record<string, string>;
    secrets?: Record<string, string>;
}

export function register(ctx: ServiceContext): void {
    const config = new pulumi.Config(name);
    if (!config.getBoolean("enabled")) return;
    if (!ctx.cloudflareProvider || !ctx.consulProvider)
        throw new Error("toolbox routing requires Cloudflare and Consul");
    const secrets = { ...ctx.infisicalConfig, secretPath: "/toolbox" };
    const apps = jsyaml.load(
        fs.readFileSync(path.join(__dirname, "apps.yaml"), "utf8"),
    ) as Record<string, App>;

    const address = ip(224);
    const machine = new ProxmoxMachine(name, {
        type: "lxc",
        nodeName: "optiplex",
        vmId: 224,
        ip: address,
        cpu: 2,
        cpuLimit: 2,
        memory: 2048,
        swap: 512,
        disk: 24,
        // Debian 13 systemd needs mount namespaces for its services.
        nesting: true,
        tags: ["toolbox"],
        sshKeys: [ctx.sshKey],
        password: lxcPassword(name, secrets),
    }, { provider: ctx.provider, protect: true });

    // Stage one creates only the protected LXC. Enroll its SSH host key through
    // pct on optiplex, then set toolbox:sshHostKey to provision and route it.
    const hostKey = config.get("sshHostKey");
    if (!hostKey) return;

    const environments = pulumi.all(
        Object.fromEntries(Object.entries(apps).map(([app, { env, secrets: names }]) => [
            app,
            pulumi.all({
                ...env,
                ...Object.fromEntries(Object.entries(names ?? {}).map(
                    ([variable, secret]) => [variable, readSecret(secret, secrets)],
                )),
            }),
        ])),
    );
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
        stdin: environments.apply((env) => JSON.stringify({
            provisioner,
            traefik: TRAEFIK_IP,
            apps: Object.fromEntries(Object.entries(apps).map(([app, { port, host }]) => [app, {
                port,
                env: {
                    ...env[app],
                    PORT: String(port),
                    NODE_ENV: "production",
                    // The names .amp/box.yaml apps read; see deploy.mjs.
                    AMP_DEPLOYMENT_NAME: app,
                    AMP_DEPLOYMENT_URL: host ? `https://${host}/` : `http://${address}:${port}/`,
                    AMP_DEPLOYMENT_DATA_DIRECTORY: `/var/lib/toolbox/${app}/data`,
                },
            }])),
        })),
        triggers: [crypto.createHash("sha256").update(provisioner).digest("hex")],
        logging: "none",
        addPreviousOutputInEnv: false,
    }, {
        parent: machine,
        protect: false,
        dependsOn: [machine.machine],
        additionalSecretOutputs: ["stdout", "stderr"],
        customTimeouts: { create: "15m", update: "15m" },
    });

    const provider = ctx.consulProvider;
    const node = new consul.Node("toolbox-node", {
        name: "toolbox-svc",
        address,
    }, { provider, dependsOn: [provision] });

    for (const [app, { port, host, access }] of Object.entries(apps)) {
        if (!host) continue;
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
}
