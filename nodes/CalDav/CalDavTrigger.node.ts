import { NodeOperationError } from 'n8n-workflow';
import type {
	INodeType,
	INodeTypeDescription,
	IPollFunctions,
	INodeExecutionData,
	ILoadOptionsFunctions,
	IDataObject,
} from 'n8n-workflow';
import {
	absoluteUrl,
	buildTimeRangeReport,
	davRequest,
	discoverCalendars,
	parseCalendarQueryResponse,
	resourceName,
	simplifyEvent,
} from './GenericFunctions';
import { dayAt, dayMs } from './helpers/window';
import { changes, type Snapshot } from './transport/changes';
import { integer } from './transport/query';

type State = { key: string; snapshot?: Snapshot; seen?: Record<string, number>; last?: number };
export class CalDavTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'CalDAV Trigger',
		name: 'calDavTrigger',
		group: ['trigger'],
		version: 1,
		icon: 'file:calDav.svg',
		polling: true,
		description: 'Watch for CalDAV changes or upcoming event boundaries',
		defaults: { name: 'CalDAV Trigger' },
		inputs: [],
		outputs: ['main'],
		credentials: [{ name: 'calDavApi', required: true }],
		properties: [
			{
				displayName: 'Calendar Name or ID',
				name: 'calendar',
				type: 'options',
				default: '',
				required: true,
				typeOptions: { loadOptionsMethod: 'getCalendars' },
				description:
					'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>',
			},
			{
				displayName: 'Trigger On',
				name: 'triggerOn',
				type: 'options',
				default: 'changed',
				options: [
					{ name: 'Calendar Changed', value: 'changed' },
					{ name: 'Event Created', value: 'created' },
					{ name: 'Event Deleted', value: 'deleted' },
					{ name: 'Event Ends Soon', value: 'ends' },
					{ name: 'Event Starts Soon', value: 'starts' },
					{ name: 'Event Updated', value: 'updated' },
				],
			},
			{
				displayName: 'Emit Existing Events',
				name: 'emitExisting',
				type: 'boolean',
				default: false,
				displayOptions: { show: { triggerOn: ['created', 'changed'] } },
				description: 'Whether to emit existing events as created on the first poll',
			},
			{
				displayName: 'Minutes Before',
				name: 'minutesBefore',
				type: 'number',
				default: 30,
				typeOptions: { minValue: 1, maxValue: 10080 },
				displayOptions: { show: { triggerOn: ['starts', 'ends'] } },
			},
		],
	};
	methods = {
		loadOptions: {
			async getCalendars(this: ILoadOptionsFunctions) {
				const cred = await this.getCredentials('calDavApi');
				return (
					await discoverCalendars.call(this, String(cred.serverUrl), String(cred.username))
				).map((c) => ({ name: c.displayName, value: c.url }));
			},
		},
	};
	async poll(this: IPollFunctions): Promise<INodeExecutionData[][] | null> {
		const cred = await this.getCredentials('calDavApi');
		const server = String(cred.serverUrl);
		const url = absoluteUrl(String(this.getNodeParameter('calendar', '')), server);
		if (!url || url === server) throw new NodeOperationError(this.getNode(), 'Select one calendar');
		const calendar = url.endsWith('/') ? url : url + '/';
		const mode = String(this.getNodeParameter('triggerOn', 'changed'));
		const manual = this.getMode() === 'manual';
		const data = this.getWorkflowStaticData('node');
		const key = JSON.stringify([
			calendar,
			mode,
			this.getNode().credentials?.calDavApi?.id,
			this.getTimezone(),
			this.getNodeParameter('minutesBefore', 30),
		]);
		const previous = data.state as State | undefined;
		const state: State = !manual && previous?.key === key ? previous : { key };
		let output: IDataObject[] = [];
		let next: State;
		if (mode === 'starts' || mode === 'ends') {
			const now = Date.now();
			const lead =
				integer(this.getNodeParameter('minutesBefore', 30), 'Minutes Before', 1, 10080) * 60000;
			const from = new Date(now - dayMs),
				to = new Date(now + lead + dayMs);
			const response = await davRequest.call(
				this,
				'REPORT',
				calendar,
				buildTimeRangeReport(from.toISOString(), to.toISOString()),
				{ Depth: '1' },
			);
			const zone = this.getTimezone();
			const seen = Object.fromEntries(
				Object.entries(state.seen ?? {}).filter(([, expiry]) => expiry > now),
			);
			for (const event of parseCalendarQueryResponse(
				response.body,
				calendar,
				server,
				from,
				to,
				zone,
				true,
				(resource) =>
					this.logger?.warn?.('Skipping invalid calendar object: ' + resourceName(resource)),
			)) {
				if (event.status?.toUpperCase() === 'CANCELLED') continue;
				const date = mode === 'starts' ? event.start : event.end;
				if (!date) continue;
				const at = event.allDay ? +dayAt(date, zone) : Date.parse(date);
				const id = JSON.stringify([event.uid, event.recurrenceId, at]);
				if (!Number.isFinite(at) || at < now || at > now + lead || seen[id]) continue;
				seen[id] = at + dayMs;
				output.push({ ...simplifyEvent(event), change: mode });
			}
			next = { key, seen };
		} else {
			const report = await changes(
				this,
				calendar,
				state.snapshot,
				manual || this.getNodeParameter('emitExisting', false) === true,
			);
			output = report.output.filter((e) => manual || mode === 'changed' || e.change === mode);
			next = { key, snapshot: report.snapshot };
		}
		if (!manual) data.state = next as unknown as IDataObject;
		return output.length
			? [
					output.map((json) => ({
						json: { ...json, calendarUrl: calendar, ...(manual ? { preview: true } : {}) },
					})),
				]
			: null;
	}
}
