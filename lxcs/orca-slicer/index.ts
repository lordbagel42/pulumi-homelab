import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as pulumi from "@pulumi/pulumi";
import * as command from "@pulumi/command";
import * as consul from "@pulumi/consul";
import { ProxmoxMachine } from "../../framework/proxmox-machine";
import { ip, ServiceContext } from "../../framework";
import { lxcPassword } from "../../infisical";
import { CLOUDFLARED_IP, TRAEFIK_IP } from "../hashistack";

export const name = "orca-slicer";
export const dependencies = ["consul-setup", "traefik-setup"];

export function register(ctx: ServiceContext): void {
    const config = new pulumi.Config(name);
    if (!config.getBoolean("enabled")) return;
    if (!ctx.consulProvider) throw new Error("orca-slicer requires Consul");

    const address = ip(225);
    const machine = new ProxmoxMachine(name, {
        type: "lxc",
        nodeName: "tower",
        protection: true,
        vmId: 225,
        ip: address,
        cpu: 4,
        cpuLimit: 4,
        memory: 6144,
        swap: 1024,
        disk: 40,
        nesting: true,
        dnsServers: ["192.168.0.1"],
        tags: ["orca-slicer"],
        sshKeys: [ctx.sshKey],
        password: lxcPassword(name, { ...ctx.infisicalConfig, secretPath: "/orca-slicer" }),
    }, { provider: ctx.provider, protect: true });

    // The LXC is intentionally a separate stage. Add its SSH host key after
    // creation, then Pulumi can provision it and register the route.
    const hostKey = config.get("sshHostKey");
    if (!hostKey) return;

    const provisioner = fs.readFileSync(path.join(__dirname, "../toolbox/provision.py"), "utf8");
    const install = `set -eu
if ! command -v python3 >/dev/null 2>&1; then
    apt-get update -qq </dev/null
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends python3 ca-certificates </dev/null
fi
python3 -c 'import json,sys; payload=json.load(sys.stdin); namespace={"__name__":"provisioner"}; exec(compile(payload.pop("provisioner"), "provision.py", "exec"), namespace); namespace["main"](payload)'
`;
    const provision = new command.remote.Command("orca-slicer-provision", {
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
        logging: "none",
    }, {
        parent: machine,
        dependsOn: [machine.machine],
        additionalSecretOutputs: ["stdout", "stderr"],
        customTimeouts: { create: "15m", update: "15m" },
    });

    const node = new consul.Node("orca-slicer-node", {
        name: "orca-slicer-svc",
        address,
    }, { provider: ctx.consulProvider, dependsOn: [provision] });

    new consul.Service("orca-slicer-service", {
        name,
        node: node.name,
        address,
        port: 80,
        tags: [
            "traefik.enable=true",
            "traefik.http.routers.orca-slicer.rule=Host(`orca.bagelindustries.com`)",
            "traefik.http.routers.orca-slicer.entrypoints=web",
            "traefik.http.routers.orca-slicer.priority=200",
            "traefik.http.services.orca-slicer.loadbalancer.server.port=80",
            "traefik.http.routers.orca-slicer.middlewares=orca-slicer-tunnel-only@consulcatalog",
            `traefik.http.middlewares.orca-slicer-tunnel-only.ipallowlist.sourcerange=${CLOUDFLARED_IP}/32`,
        ],
    }, { provider: ctx.consulProvider, dependsOn: [node] });

    new consul.Service("bambu-api-serveros-service", {
        name: "bambu-api-serveros",
        node: node.name,
        address,
        port: 80,
        tags: [
            "traefik.enable=true",
            "traefik.http.routers.bambu-api-serveros.rule=Host(`bambuapi.raygen.dev`) || Host(`bambu.raygen.dev`)",
            "traefik.http.routers.bambu-api-serveros.entrypoints=web",
            "traefik.http.routers.bambu-api-serveros.priority=210",
            "traefik.http.services.bambu-api-serveros.loadbalancer.server.port=80",
            "traefik.http.routers.bambu-api-serveros.middlewares=bambu-api-serveros-tunnel-only@consulcatalog",
            `traefik.http.middlewares.bambu-api-serveros-tunnel-only.ipallowlist.sourcerange=${CLOUDFLARED_IP}/32`,
        ],
    }, { provider: ctx.consulProvider, dependsOn: [node] });

    new consul.Service("bambu-api-serveros-v1-service", {
        name: "bambu-api-serveros-v1",
        node: node.name,
        address,
        port: 80,
        tags: [
            "traefik.enable=true",
            "traefik.http.routers.bambu-api-serveros-v1.rule=Host(`bambu.raygen.dev`) && PathPrefix(`/v1`)",
            "traefik.http.routers.bambu-api-serveros-v1.entrypoints=web",
            "traefik.http.routers.bambu-api-serveros-v1.priority=220",
            "traefik.http.services.bambu-api-serveros-v1.loadbalancer.server.port=80",
            "traefik.http.routers.bambu-api-serveros-v1.middlewares=bambu-api-serveros-v1-host@consulcatalog,bambu-api-serveros-tunnel-only@consulcatalog",
            "traefik.http.middlewares.bambu-api-serveros-v1-host.headers.customrequestheaders.Host=bambuapi.raygen.dev",
            `traefik.http.middlewares.bambu-api-serveros-tunnel-only.ipallowlist.sourcerange=${CLOUDFLARED_IP}/32`,
        ],
    }, { provider: ctx.consulProvider, dependsOn: [node] });
}
