import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as pulumi from "@pulumi/pulumi";
import * as command from "@pulumi/command";
import { ProxmoxMachine } from "../../framework/proxmox-machine";
import { ip, ServiceContext } from "../../framework";
import { lxcPassword, readSecret } from "../../infisical";

export const name = "llama-cpp";
export const provides = ["llama-cpp-setup"];

export function register(ctx: ServiceContext): void {
    const config = new pulumi.Config(name);
    if (!config.getBoolean("enabled")) return;
    const secrets = { ...ctx.infisicalConfig, secretPath: "/llama-cpp" };

    const vmId = 223;
    const address = ip(vmId);
    const machine = new ProxmoxMachine(name, {
        type: "lxc",
        nodeName: "tower",
        vmId,
        ip: address,
        cpu: 2,
        cpuLimit: 2,
        memory: 8192,
        swap: 1024,
        disk: 32,
        // Debian 13 systemd needs mount namespaces for its services.
        nesting: true,
        tags: ["ai", "llama"],
        // Tower keeps amdgpu; the container only needs the render node for Vulkan.
        devicePassthroughs: [{ path: "/dev/dri/renderD128", mode: "0666" }],
        sshKeys: [ctx.sshKey],
        password: lxcPassword(name, secrets),
    }, { provider: ctx.provider, protect: true });

    // Stage one creates only the protected LXC. Enroll its SSH host key through
    // pct on tower, then set llama-cpp:sshHostKey to provision llama.cpp.
    const hostKey = config.get("sshHostKey");
    if (!hostKey) return;

    // Keep the RX 550 out of runtime suspend on tower, so the models' weights
    // stay resident in VRAM instead of being evicted to system memory when idle.
    const hostGpu = fs.readFileSync(path.join(__dirname, "host-gpu.sh"), "utf8");
    const runHostGpu = (action: string) =>
        `ACTION=${action} sh -s <<'HOST_GPU'\n${hostGpu}\nHOST_GPU`;
    const towerGpu = new command.remote.Command("llama-cpp-tower-gpu", {
        connection: {
            host: "192.168.0.9",
            user: "root",
            privateKey: ctx.sshPrivateKey,
            hostKey: config.require("towerHostKey"),
            dialErrorLimit: 20,
            perDialTimeout: 10,
        },
        create: runHostGpu("create"),
        update: runHostGpu("create"),
        delete: runHostGpu("delete"),
        triggers: [crypto.createHash("sha256").update(hostGpu).digest("hex")],
        addPreviousOutputInEnv: false,
    }, { parent: machine, dependsOn: [machine.machine] });

    const provisioner = fs.readFileSync(path.join(__dirname, "provision.py"), "utf8");
    const sttServer = fs.readFileSync(path.join(__dirname, "stt_server.py"), "utf8");
    const install = `set -eu
if ! command -v python3 >/dev/null 2>&1; then
    apt-get update -qq </dev/null
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends python3 ca-certificates </dev/null
fi
python3 -c 'import json,sys; payload=json.load(sys.stdin); namespace={"__name__":"provisioner"}; exec(compile(payload.pop("provisioner"), "provision.py", "exec"), namespace); namespace["main"](payload)'
`;
    const provision = new command.remote.Command("llama-cpp-provision", {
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
        // The gw host key (scope host: tower) reports metrics to ai.raygen.dev.
        stdin: readSecret("GW_AGENT_TOKEN", secrets).apply((gwAgentToken) =>
            JSON.stringify({ provisioner, gwAgentToken, sttServer }),
        ),
        triggers: [crypto.createHash("sha256").update(provisioner).update(sttServer).digest("hex")],
        logging: "none",
        addPreviousOutputInEnv: false,
    }, {
        parent: machine,
        // The container is protected; the provisioning command may be replaced
        // when the pinned installer or model changes.
        protect: false,
        dependsOn: [machine.machine, towerGpu],
        additionalSecretOutputs: ["stdout", "stderr"],
        customTimeouts: { create: "30m", update: "30m" },
    });
    ctx.commands.set("llama-cpp-setup", provision);
}
