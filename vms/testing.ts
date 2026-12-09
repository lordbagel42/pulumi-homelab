import { VmDefinition } from "../vm-config";

// IDs 100–199 (DHCP / ephemeral VMs)
//
// `b` (101) is ADOPTED, not stack-created: it was provisioned by hand on
// 2026-12-09 (see vms/b/README.md for the full provisioning log) before this
// entry existed. A real `pulumi up` will try to create vmId 101 and conflict
// with the live VM until the resource is imported into stack state — do that
// first (`pulumi import` on the VmLegacy/Vm resource named `b`), or comment
// this entry back out.
export const testingVms: VmDefinition[] = [
	{
		name: "b",
		vmId: 101,
		nodeName: "inspiron",
		cpuCores: 2,
		memoryMb: 1536,
		diskGb: 64,
		ipAddress: "dhcp",
		category: "satellite",
		tags: ["b-the-agent"],
	},
];
