import * as fs from "fs";
import * as path from "path";
import * as pulumi from "@pulumi/pulumi";
import * as proxmox from "@muhlba91/pulumi-proxmoxve";
import * as command from "@pulumi/command";
import { ip, GATEWAY } from "../../framework";
import type { ServiceContext } from "../../framework";
import { readSecret } from "../../infisical";

// ── ServiceModule contract ─────────────────────────────────────────────────────
export const name = "pbs";
export const provides = ["pbs-setup"];
export const dependencies: string[] = [];

export function register(ctx: ServiceContext): void {
    if (!ctx.pbsBackupPassword || !ctx.proxmoxEndpoint || !ctx.proxmoxUsername || !ctx.proxmoxPassword) {
        throw new Error("pbs module requires pbsBackupPassword, proxmoxEndpoint, proxmoxUsername, proxmoxPassword in ServiceContext");
    }

    // inspiron's local storage is not shared with optiplex — download the cloud
    // image directly to inspiron so the disk import stays node-local.
    const pbsCloudImage = new proxmox.download.File("pbs-cloud-image", {
        contentType: "import",
        datastoreId: "local",
        nodeName: "inspiron",
        url: "https://cloud.debian.org/images/cloud/bookworm/latest/debian-12-genericcloud-amd64.qcow2",
        fileName: "debian-12-genericcloud-amd64.qcow2",
        // See the matching note in index.ts — "latest" moves, and the resulting
        // size-mismatch replacement is what has been failing every deploy.
        overwrite: false,
        overwriteUnmanaged: true,
    }, { provider: ctx.provider });

    const pbsCloudInit = new proxmox.FileLegacy("pbs-cloud-init", {
        contentType: "snippets",
        datastoreId: "local",
        nodeName: "inspiron",
        sourceRaw: {
            fileName: "pbs-cloud-init.yaml",
            data: `#cloud-config
users:
  - name: root
    ssh_authorized_keys:
      - ${ctx.sshKey}
packages:
  - qemu-guest-agent
runcmd:
  - systemctl enable --now qemu-guest-agent
  - sed -i '/PermitRootLogin/d' /etc/ssh/sshd_config
  - echo 'PermitRootLogin prohibit-password' >> /etc/ssh/sshd_config
  - systemctl restart sshd
`,
        },
    }, { provider: ctx.provider });

    createPbs({
        provider: ctx.provider,
        sshKey: ctx.sshKey,
        sshPrivateKey: ctx.sshPrivateKey,
        debianCloudImageId: pbsCloudImage.id,
        cloudInitSnippetId: pbsCloudInit.id,
        pbsBackupPassword: pulumi.output(ctx.pbsBackupPassword),
        proxmoxEndpoint: pulumi.output(ctx.proxmoxEndpoint),
        proxmoxUsername: pulumi.output(ctx.proxmoxUsername),
        proxmoxPassword: pulumi.output(ctx.proxmoxPassword),
        // Posts to the Amp thread that looks after the homelab.
        alertUrl: readSecret("PROXMOX_ALERT_WEBHOOK_URL", { ...ctx.infisicalConfig, secretPath: "/proxmox-alerts" }),
    });
}

const PBS_VMID = 100;
const PBS_IP = ip(PBS_VMID);
const PBS_STORAGE_ID = "pbs";

// Proxmox fills in this template. It leaves out the message, because a backup
// message holds the whole log and the receiver drops large requests.
const ALERT_BODY = `{"type":"{{ fields.type }}","severity":"{{ severity }}","title":"{{ escape title }}","fields":{{ json fields }} }`;

export interface PbsArgs {
	provider: proxmox.Provider;
	sshKey: string;
	sshPrivateKey: pulumi.Output<string>;
	debianCloudImageId: pulumi.Input<string>;
	cloudInitSnippetId: pulumi.Input<string>;
	pbsBackupPassword: pulumi.Output<string>;
	proxmoxEndpoint: pulumi.Output<string>;
	proxmoxUsername: pulumi.Output<string>;
	proxmoxPassword: pulumi.Output<string>;
	alertUrl: pulumi.Output<string>;
}

// Helper that builds an authenticated curl prefix outputting ticket/CSRF
// Both storage registration and backup job share the same auth pattern.
function pveApiScript(endpoint: string): string {
	return `
set -euo pipefail
ENDPOINT="${endpoint}"
ENDPOINT="\${ENDPOINT%/}"
AUTH=$(curl -sf -k -X POST "$ENDPOINT/api2/json/access/ticket" \\
    --data-urlencode "username=$_PVE_USER" \\
    --data-urlencode "password=$_PVE_PASS")
TICKET=$(printf '%s' "$AUTH" | jq -r '.data.ticket')
CSRF=$(printf '%s' "$AUTH" | jq -r '.data.CSRFPreventionToken')
`.trimStart();
}

export function createPbs({
	provider,
	sshKey,
	sshPrivateKey,
	debianCloudImageId,
	cloudInitSnippetId,
	pbsBackupPassword,
	proxmoxEndpoint,
	proxmoxUsername,
	proxmoxPassword,
	alertUrl,
}: PbsArgs): void {
	const pbsScriptPath = path.join(__dirname, "pbs-setup.sh");

	const pbsVm = new proxmox.VmLegacy("proxmox-backup-server", {
		nodeName: "inspiron",
		vmId: PBS_VMID,
		name: "proxmox-backup-server",

		stopOnDestroy: true,

		agent: {
			enabled: true,
			trim: true,
			type: "virtio",
		},

		cpu: {
			cores: 2,
			type: "host",
		},

		memory: {
			dedicated: 2048,
		},

		disks: [
			{
				datastoreId: "local-lvm",
				interface: "scsi0",
				importFrom: debianCloudImageId,
				size: 12,
				discard: "on",
				ssd: true,
			},
			{
				datastoreId: "local-lvm",
				interface: "scsi1",
				size: 400,
			},
		],

		networkDevices: [
			{
				bridge: "vmbr0",
				model: "virtio",
			},
		],

		initialization: {
			datastoreId: "local-lvm",
			ipConfigs: [{ ipv4: { address: `${PBS_IP}/24`, gateway: GATEWAY } }],
			userDataFileId: cloudInitSnippetId,
		},

		cdrom: {
			fileId: "none",
		},

		operatingSystem: {
			type: "l26",
		},

		tags: ["backup", "system"],

		onBoot: true,
		started: true,
	}, { provider, ignoreChanges: ["disks"] });

	const pbsSetup = new command.local.Command("pbs-setup", {
		create: `
key=$(mktemp)
chmod 600 "$key"
printf '%s\n' "$_SSH_KEY" > "$key"
echo "Waiting for SSH on ${PBS_IP}..."
for i in $(seq 1 40); do
  if ssh -i "$key" -o StrictHostKeyChecking=no -o ConnectTimeout=5 -o BatchMode=yes root@${PBS_IP} echo ok 2>/dev/null; then
    break
  fi
  echo "  attempt $i/40..."
  sleep 5
done
ssh -i "$key" -o StrictHostKeyChecking=no root@${PBS_IP} "PBS_BACKUP_PASSWORD=$_PBS_PASSWORD bash -s" < "${pbsScriptPath}"
rc=$?
rm -f "$key"
exit $rc
		`.trim(),
		environment: {
			_SSH_KEY: sshPrivateKey,
			_PBS_PASSWORD: pbsBackupPassword,
		},
	}, { dependsOn: [pbsVm] });

	const pbsFingerprint = new command.local.Command("pbs-fingerprint", {
		create: `
key=$(mktemp)
chmod 600 "$key"
printf '%s\n' "$_SSH_KEY" > "$key"
echo "Waiting for PBS certificate..." >&2
for i in $(seq 1 30); do
  fp=$(ssh -i "$key" -o StrictHostKeyChecking=no -o ConnectTimeout=5 root@${PBS_IP} \
    "proxmox-backup-manager cert info 2>/dev/null | grep -i Fingerprint | sed 's/.*: //'" 2>/dev/null)
  if [ -n "$fp" ]; then
    rm -f "$key"
    printf '%s' "$fp"
    exit 0
  fi
  sleep 5
done
rm -f "$key"
exit 1
		`.trim(),
		environment: {
			_SSH_KEY: sshPrivateKey,
		},
	}, { dependsOn: [pbsSetup] });

	const maintenanceScript = fs.readFileSync(path.join(__dirname, "pbs-maintenance.sh"), "utf-8");
	new command.local.Command("pbs-maintenance", {
		interpreter: ["/bin/bash", "-c"],
		create: `
set -euo pipefail
key=$(mktemp)
trap 'rm -f "$key"' EXIT
chmod 600 "$key"
printf '%s\n' "$_SSH_KEY" > "$key"
{ printf 'ALERT_URL=%q\nALERT_BODY=%q\n' "$_ALERT_URL" "$_ALERT_BODY"; printf '%s\n' "$_SCRIPT"; } |
  ssh -i "$key" -o StrictHostKeyChecking=no -o ConnectTimeout=10 root@${PBS_IP} bash -s
		`.trim(),
		environment: {
			_SSH_KEY: sshPrivateKey,
			_SCRIPT: maintenanceScript,
			_ALERT_URL: alertUrl,
			_ALERT_BODY: ALERT_BODY,
		},
	}, { dependsOn: [pbsSetup] });

	// proxmoxve:storage:Pbs and proxmoxve:backup:Job both panic in v8.1.0 due to
	// a nil int assertion in resourceComputeIDOverride. Use the Proxmox REST API directly.
	const commonEnv = {
		_PVE_USER: proxmoxUsername,
		_PVE_PASS: proxmoxPassword,
	};

	const storageRegister = new command.local.Command("pbs-storage-register", {
		interpreter: ["/bin/bash", "-c"],
		create: pulumi.interpolate`
${pveApiScript("$_PVE_ENDPOINT")}
STATUS=$(curl -s -o /dev/null -w "%{http_code}" -k \\
    -H "Cookie: PVEAuthCookie=$TICKET" \\
    "$ENDPOINT/api2/json/storage/${PBS_STORAGE_ID}")
if [ "$STATUS" = "200" ]; then exit 0; fi
curl -sf -k -X POST "$ENDPOINT/api2/json/storage" \\
    -H "CSRFPreventionToken: $CSRF" \\
    -H "Cookie: PVEAuthCookie=$TICKET" \\
    --data-urlencode "storage=${PBS_STORAGE_ID}" \\
    --data-urlencode "type=pbs" \\
    --data-urlencode "server=${PBS_IP}" \\
    --data-urlencode "datastore=main" \\
    --data-urlencode "username=root@pam" \\
    --data-urlencode "password=$_PBS_PASS" \\
    --data-urlencode "fingerprint=${pbsFingerprint.stdout.apply(s => s.trim())}" \\
    --data-urlencode "content=backup" > /dev/null
		`.apply(s => s.trim()),
		delete: pulumi.interpolate`
${pveApiScript("$_PVE_ENDPOINT")}
curl -sf -k -X DELETE "$ENDPOINT/api2/json/storage/${PBS_STORAGE_ID}" \\
    -H "CSRFPreventionToken: $CSRF" \\
    -H "Cookie: PVEAuthCookie=$TICKET" > /dev/null || true
		`.apply(s => s.trim()),
		environment: {
			...commonEnv,
			_PVE_ENDPOINT: proxmoxEndpoint,
			_PBS_PASS: pbsBackupPassword,
		},
	}, { dependsOn: [pbsFingerprint] });

	// PBS prunes on its own schedule (pbs-maintenance.sh). Pruning at the end of
	// each backup timed out on the slow disk and marked good backups as failed.
	new command.local.Command("pbs-backup-job", {
		interpreter: ["/bin/bash", "-c"],
		create: pulumi.interpolate`
${pveApiScript("$_PVE_ENDPOINT")}
STATUS=$(curl -s -o /dev/null -w "%{http_code}" -k \\
    -H "Cookie: PVEAuthCookie=$TICKET" \\
    "$ENDPOINT/api2/json/cluster/backup/nightly-backup")
if [ "$STATUS" = "200" ]; then
  REQUEST=(-X PUT "$ENDPOINT/api2/json/cluster/backup/nightly-backup")
else
  REQUEST=(-X POST "$ENDPOINT/api2/json/cluster/backup" --data-urlencode "id=nightly-backup")
fi
curl -sf -k "\${REQUEST[@]}" \\
    -H "CSRFPreventionToken: $CSRF" \\
    -H "Cookie: PVEAuthCookie=$TICKET" \\
    --data-urlencode "storage=${PBS_STORAGE_ID}" \\
    --data-urlencode "schedule=*-*-* 02:00" \\
    --data-urlencode "all=1" \\
    --data-urlencode "exclude=100" \\
    --data-urlencode "mode=snapshot" \\
    --data-urlencode "compress=zstd" \\
    --data-urlencode "notification-mode=notification-system" \\
    --data-urlencode "prune-backups=keep-all=1" > /dev/null
		`.apply(s => s.trim()),
		delete: pulumi.interpolate`
${pveApiScript("$_PVE_ENDPOINT")}
curl -sf -k -X DELETE "$ENDPOINT/api2/json/cluster/backup/nightly-backup" \\
    -H "CSRFPreventionToken: $CSRF" \\
    -H "Cookie: PVEAuthCookie=$TICKET" > /dev/null || true
		`.apply(s => s.trim()),
		environment: {
			...commonEnv,
			_PVE_ENDPOINT: proxmoxEndpoint,
		},
	}, { dependsOn: [storageRegister] });

	// Mail from the hosts never arrives, so failures go to a webhook instead.
	// This covers failed backups, fencing, replication and mail for root.
	new command.local.Command("proxmox-failure-alerts", {
		interpreter: ["/bin/bash", "-c"],
		create: `
${pveApiScript("$_PVE_ENDPOINT")}
API="$ENDPOINT/api2/json/cluster/notifications"
b64() { printf '%s' "$1" | base64 -w0; }
upsert() {
  local path=$1 name=$2; shift 2
  local request=(-X POST "$API/$path" --data-urlencode "name=$name")
  if curl -sf -k -o /dev/null -H "Cookie: PVEAuthCookie=$TICKET" "$API/$path/$name"; then
    request=(-X PUT "$API/$path/$name")
  fi
  curl -sSf -k "\${request[@]}" \\
    -H "CSRFPreventionToken: $CSRF" -H "Cookie: PVEAuthCookie=$TICKET" "$@" > /dev/null
}
ORIGIN=$(printf '%s' "$_ALERT_URL" | cut -d/ -f1-3)
upsert endpoints/webhook homelab-thread \\
  --data-urlencode "method=post" \\
  --data-urlencode "url=$ORIGIN/{{ secrets.path }}" \\
  --data-urlencode "header=name=Content-Type,value=$(b64 application/json)" \\
  --data-urlencode "body=$(b64 "$_ALERT_BODY")" \\
  --data-urlencode "secret=name=path,value=$(b64 "\${_ALERT_URL#"$ORIGIN/"}")"
upsert matchers homelab-failures \\
  --data-urlencode "target=homelab-thread" \\
  --data-urlencode "match-severity=warning,error,unknown"
upsert matchers default-matcher --data-urlencode "disable=1"
		`.trim(),
		environment: {
			...commonEnv,
			_PVE_ENDPOINT: proxmoxEndpoint,
			_ALERT_URL: alertUrl,
			_ALERT_BODY: ALERT_BODY,
		},
	});
}
