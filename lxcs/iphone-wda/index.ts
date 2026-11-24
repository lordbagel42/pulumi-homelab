import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import * as pulumi from "@pulumi/pulumi";
import * as command from "@pulumi/command";
import { ProxmoxMachine } from "../../framework/proxmox-machine";
import { ip, ServiceContext } from "../../framework";
import { lxcPassword } from "../../infisical";
import { ansibleProvision } from "../../utils/ansible";

export const name = "iphone-wda";
export const provides = ["iphone-wda-setup"];

// Always-on launcher for WebDriverAgent on raygen's iPhone, which is plugged into
// optiplex by USB. See README.md.
export function register(ctx: ServiceContext): void {
    const config = new pulumi.Config(name);
    if (!config.getBoolean("enabled")) return;
    if (!ctx.proxmoxPassword) throw new Error("iphone-wda needs proxmoxPassword for the host USB setup");

    const VMID = 221;
    const address = ip(VMID);
    const machine = new ProxmoxMachine(
        name,
        {
            type: "lxc",
            nodeName: "optiplex",
            vmId: VMID,
            ip: address,
            cpu: 1,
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
        extraVars: { iphone_ip: config.get("iphoneIp") ?? "192.168.0.29" },
        dependsOn: [hostUsb],
    });
    ctx.commands.set("iphone-wda-setup", provision);
}
