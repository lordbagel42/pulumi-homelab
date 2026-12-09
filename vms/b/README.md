# `b` — vm 101 on inspiron

A small Debian 12 VM that runs **b's satellite stack** — it is one of the
machines b (the agent) operates directly. Provisioned by hand on 2026-12-09,
then adopted into this stack as a declaration (see `vms/testing.ts`).

## What it is

- **Proxmox VE 9.1.1**, cluster `homelab`, node `inspiron` (192.168.0.8)
- **vmId 101**, name `b`, on `vmbr0`, **DHCP** (currently 192.168.0.38)
- 2 vCPU (`cpu: host`), 1536 MB with ballooning, 64G on `local-lvm`
  (LVM-thin), EFI disk (SecureBoot off), cloud-init drive
- Debian 12 genericcloud image, `ciuser root`, ssh keys from inspiron's
  `authorized_keys` (cluster keys + `raygen@LEGION` + pi satellite)
- **b satellite stack**: `b-satellite.service` + `b-satellite-tunnel.service`
  (cloudflared), paired 2026-12-09, reachable at `sat-b.raygen.dev`

## Why it was provisioned by hand (adoption, not creation)

Requested as "a small VM on inspiron, hand it the display/mic/speakers".
Provisioning happened interactively because the target hardware has
constraints the stack can't express today:

- inspiron is a **Pentium G3240T** (2C/2T, 3.7G RAM) — **no VT-d / no
  IOMMU at all**, so device passthrough (PCI vfio) is impossible on this
  node, now and in the future.
- The only GPU is the onboard Haswell iGPU (8086:0402) that drives the
  host console; audio is onboard ALC662 (8086:8c20) + HDMI (8086:0c0c).
- RAM is tight: only ~600 MB free on the host after PBS (vm 100). Keep
  this VM small and ballooning.

So the display/mic/speaker goal is met **in software**: the VM serves the
dashboard, the host's display runs a kiosk browser pointed at it, and audio
is bridged host↔VM over the network. No vfio anywhere.

## Manual provisioning log (2026-12-09)

```sh
# on inspiron, as root
cd /var/lib/vz/template/iso
curl -L -o debian-12-genericcloud-amd64.qcow2 \
  'https://cloud.debian.org/images/cloud/bookworm/latest/debian-12-genericcloud-amd64.qcow2'

qm create 101 --name b --memory 1536 --balloon 512 --cores 2 --cpu host \
  --net0 virtio,bridge=vmbr0 --scsihw virtio-scsi-pci --serial0 socket \
  --vga std --boot order=scsi0 --agent enabled=1 --ostype l26
qm importdisk 101 debian-12-genericcloud-amd64.qcow2 local-lvm
qm set 101 --scsi0 local-lvm:vm-101-disk-0,ssd=1,discard=on
qm resize 101 scsi0 64G
qm set 101 --efidisk0 local-lvm:0,efitype=4m,pre-enrolled-keys=0
qm set 101 --ide2 local-lvm:cloudinit
qm set 101 --ciuser root --sshkeys /root/.ssh/authorized_keys
qm set 101 --ipconfig0 ip=dhcp
qm start 101

# inside the VM
curl -fsSL https://b.raygen.dev/eve/v1/satellite/install.sh | sh -s -- --name b
```

## TODO (next stack work)

- [ ] `pulumi import` this VM into stack state so the entry in
      `vms/testing.ts` stops being documentation-only
- [ ] qemu-guest-agent in the image (`qm guest cmd` doesn't work today)
- [ ] Kiosk/display + audio bridge automation tracked here once settled
