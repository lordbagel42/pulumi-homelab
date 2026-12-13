import * as fs from "fs";
import * as path from "path";
import * as pulumi from "@pulumi/pulumi";
import * as command from "@pulumi/command";
import { ProxmoxMachine } from "../../framework/proxmox-machine";
import { ip, ServiceContext } from "../../framework";
import { managedSecret } from "../../infisical";

export const name = "wire-pod";

// kercre123/wire-pod main as of 2026-11-17.
const WIRE_POD_COMMIT = "213093a748fd923fa7e98d558872d7ad7276ee7c";

export function register(ctx: ServiceContext): void {
    const config = new pulumi.Config(name);
    if (!config.getBoolean("enabled")) return;
    const secrets = { ...ctx.infisicalConfig, secretPath: "/wire-pod" };

    const address = ip(222);
    const machine = new ProxmoxMachine(
        name,
        {
            type: "lxc",
            vmId: 222,
            ip: address,
            cpu: 2,
            memory: 2048,
            swap: 1024,
            disk: 16,
            // Debian 13 systemd needs mount namespaces for its services.
            nesting: true,
            tags: ["vector", "wire-pod"],
            sshKeys: [ctx.sshKey],
            password: managedSecret("WIRE_POD_ROOT_PASSWORD", secrets),
        },
        // The robot pins this server's generated certificate; keep the container.
        { provider: ctx.provider, protect: true },
    );

    // Enroll the guest's host key through Proxmox before provisioning over SSH.
    const hostKey = config.get("sshHostKey");
    if (!hostKey) return;

    const install = `bash -s -- ${WIRE_POD_COMMIT} ${address}`;
    new command.remote.Command(
        "wire-pod-provision",
        {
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
            stdin: fs.readFileSync(path.join(__dirname, "install.sh"), "utf8"),
            addPreviousOutputInEnv: false,
        },
        {
            parent: machine,
            dependsOn: [machine.machine],
            customTimeouts: { create: "30m", update: "30m" },
        },
    );
}
