import { it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { CalDav } from '../nodes/CalDav/CalDav.node';
const folder = new URL('../examples/', import.meta.url);
const description = new CalDav().description;
for (const file of readdirSync(folder).filter((name) => name.endsWith('.json'))) {
	it(file + ' has valid connections, fixed operations and no embedded credentials', () => {
		const workflow = JSON.parse(readFileSync(new URL(file, folder), 'utf8'));
		expect(workflow.active).toBe(false);
		const nodes = new Set(workflow.nodes.map((n: any) => n.name));
		expect(nodes.size).toEqual(workflow.nodes.length);
		for (const [name, ports] of Object.entries(workflow.connections)) {
			expect(nodes.has(name)).toBe(true);
			for (const edge of Object.values(ports as object).flat(2))
				expect(nodes.has(edge.node)).toBe(true);
		}
		for (const node of workflow.nodes) {
			expect(node.credentials).toBeUndefined();
			if (!['n8n-nodes-caldav-pro.calDav', 'n8n-nodes-caldav-pro.calDavTool'].includes(node.type))
				continue;
			const { resource, operation, dryRun } = node.parameters;
			const selector = description.properties.find(
				(p) => p.name === 'operation' && p.displayOptions?.show?.resource?.includes(resource),
			);
			expect(selector?.options?.some((o) => 'value' in o && o.value === operation)).toBe(true);
			if (['create', 'import', 'upsert', 'move', 'delete', 'update'].includes(operation))
				expect(dryRun).toBe(true);
		}
	});
}
