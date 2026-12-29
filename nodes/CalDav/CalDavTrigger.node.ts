import { NodeOperationError } from 'n8n-workflow';
import type {
	INodeType,
	INodeTypeDescription,
	IPollFunctions,
	INodeExecutionData,
	ILoadOptionsFunctions,
	INodePropertyOptions,
	IDataObject,
} from 'n8n-workflow';
import {
	absoluteUrl,
	buildTimeRangeReport,
	davRequest,
	parseCalendarQueryResponse,
	simplifyEvent,
} from './GenericFunctions';
import { MAIN } from './connection';
import { calendarOptions, requireResourceCredentials } from './helpers/credentials';
import { nodeError } from './helpers/errors';
import { dayAt, dayMs } from './helpers/window';
import { changes, sampleEvents, type Snapshot } from './transport/changes';
import { integer, logProblem } from './transport/query';

type State = { key: string; snapshot?: Snapshot; seen?: Record<string, number>; last?: number };
export class CalDavTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'CalDAV Trigger',
		name: 'calDavTrigger',
		group: ['trigger'],
		version: 1,
		icon: 'file:calDav.svg',
		subtitle: '={{$parameter["triggerOn"]}}',
		polling: true,
		description: 'Watch for CalDAV changes or upcoming event boundaries',
		defaults: { name: 'CalDAV Trigger' },
		inputs: [],
		outputs: [MAIN],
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
			async getCalendars(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				return calendarOptions(this);
			},
		},
	};

	async poll(this: IPollFunctions): Promise<INodeExecutionData[][] | null> {
		try {
			return await runPoll(this);
		} catch (error) {
			throw nodeError(this.getNode(), error);
		}
	}
}

async function runPoll(ctx: IPollFunctions): Promise<INodeExecutionData[][] | null> {
	const cred = await requireResourceCredentials.call(ctx, 'calDavApi');
	const server = String(cred.serverUrl);
	const url = absoluteUrl(String(ctx.getNodeParameter('calendar', '')), server);
	if (!url || url === server) throw new NodeOperationError(ctx.getNode(), 'Select one calendar');
	const calendar = url.endsWith('/') ? url : url + '/';
	const mode = String(ctx.getNodeParameter('triggerOn', 'changed'));
	const manual = ctx.getMode() === 'manual';
	const data = ctx.getWorkflowStaticData('node');
	const key = JSON.stringify([
		calendar,
		mode,
		ctx.getNode().credentials?.calDavApi?.id,
		ctx.getTimezone(),
		ctx.getNodeParameter('minutesBefore', 30),
	]);
	const previous = data.state as State | undefined;
	const state: State = !manual && previous?.key === key ? previous : { key };
	let output: IDataObject[];
	let next: State = { key };
	if (mode === 'starts' || mode === 'ends') {
		const result = await upcoming(ctx, calendar, server, mode, state.seen ?? {});
		output = result.output;
		next = { key, seen: result.seen };
	} else if (manual) {
		output = (await sampleEvents(ctx, calendar, 10)).map((event) =>
			mode === 'deleted'
				? { change: mode, url: event.url, uid: event.uid, etag: event.etag }
				: { ...event, change: mode === 'updated' ? mode : 'created' },
		);
	} else {
		const report = await changes(
			ctx,
			calendar,
			state.snapshot,
			ctx.getNodeParameter('emitExisting', false) === true,
		);
		output = report.output.filter((e) => mode === 'changed' || e.change === mode);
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

/** Events whose start or end lies within the lead time and was not reported before. */
async function upcoming(
	ctx: IPollFunctions,
	calendar: string,
	server: string,
	mode: 'starts' | 'ends',
	reported: Record<string, number>,
): Promise<{ output: IDataObject[]; seen: Record<string, number> }> {
	const now = Date.now();
	const lead =
		integer(ctx.getNodeParameter('minutesBefore', 30), 'Minutes Before', 1, 10080) * 60000;
	const from = new Date(now - dayMs),
		to = new Date(now + lead + dayMs);
	const response = await davRequest.call(
		ctx,
		'REPORT',
		calendar,
		buildTimeRangeReport(from.toISOString(), to.toISOString()),
		{ Depth: '1' },
	);
	const zone = ctx.getTimezone();
	const seen = Object.fromEntries(Object.entries(reported).filter(([, expiry]) => expiry > now));
	const output: IDataObject[] = [];
	for (const event of parseCalendarQueryResponse(
		response.body,
		calendar,
		server,
		from,
		to,
		zone,
		true,
		(resource, problem) => logProblem(ctx.logger, resource, problem),
	)) {
		if (event.status?.toUpperCase() === 'CANCELLED') continue;
		const date = mode === 'starts' ? event.start : event.end;
		if (!date) continue;
		const at = event.allDay ? +dayAt(date, zone) : Date.parse(date);
		const id = JSON.stringify([event.uid, event.recurrenceId, at]);
		if (!Number.isFinite(at) || at < now || at > now + lead || seen[id]) continue;
		seen[id] = at + dayMs;
		output.push({ ...(simplifyEvent(event) as unknown as IDataObject), change: mode });
	}
	return { output, seen };
}
