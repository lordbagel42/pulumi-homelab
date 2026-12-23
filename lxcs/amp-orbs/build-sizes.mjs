#!/usr/bin/env node
// Build real sizes from the existing base; never rebuild its legacy alias here.
import { Template } from 'e2b'

for (const [name, cpuCount, memoryMB] of [
	['amp-orbs-small', 2, 4096],
	['amp-orbs-large', 8, 8192],
]) {
	const template = Template().fromTemplate(process.env.E2B_TEMPLATE || 'amp-orbs')
	const result = await Template.build(template, name, { cpuCount, memoryMB })
	console.log(`${name}: ${result.templateId} (${cpuCount} vCPU, ${memoryMB} MiB)`)
}
