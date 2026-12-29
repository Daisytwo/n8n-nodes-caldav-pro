import {
	NodeOperationError,
	type IExecuteFunctions,
	type IDataObject,
	type Logger,
} from 'n8n-workflow';
import {
	absoluteUrl,
	buildTimeRangeReport,
	canonicalUrl,
	davRequest,
	discoverCalendars,
	parseCalendarQueryResponse,
	resourceName,
	resolveDefaultCalendar,
	type CalDavEvent,
	type ObjectProblem,
} from '../GenericFunctions';
import { dayMs, readWindow } from '../helpers/window';

export type Entry = CalDavEvent & { calendarName?: string; calendarUrl: string };
export function integer(value: unknown, label: string, min = 0, max = 1440) {
	if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
		throw new Error(label + ' must be an integer from ' + min + ' to ' + max);
	return value;
}
export function profile(ctx: IExecuteFunctions, i: number) {
	const selected = String(ctx.getNodeParameter('outputProfile', i, 'legacy'));
	return selected === 'legacy'
		? ctx.getNodeParameter('simplify', i, true)
			? 'standard'
			: 'full'
		: selected;
}
export function present(event: IDataObject, mode: string): IDataObject {
	if (mode === 'compact') {
		const {
			uid,
			summary,
			startLocal,
			endLocal,
			calendarName,
			feedName,
			allDay,
			recurrenceId,
			calendarUrl,
			url,
		} = event;
		return {
			uid,
			title: summary,
			startLocal,
			endLocal,
			calendar: calendarName || feedName || calendarUrl,
			allDay,
			recurrenceId: recurrenceId ?? null,
			...(url ? { url } : {}),
		};
	}
	if (mode === 'full') return event;
	const { raw, ...rest } = event;
	return rest;
}

/**
 * Ask for everything in a window. Servers compare all-day events in UTC, so the
 * query covers a day more on both sides, and the caller selects the events in the
 * zone it needs.
 */
export function buildPaddedReport(start: number, end: number): string {
	return buildTimeRangeReport(
		new Date(start - dayMs).toISOString(),
		new Date(end + dayMs).toISOString(),
	);
}

const PROBLEMS: Record<ObjectProblem, string> = {
	INVALID_CALENDAR_OBJECT: 'Skipping invalid calendar object',
	RECURRENCE_LIMIT_REACHED: 'Too many dates in one series, later ones are missing',
	RESULT_INCOMPLETE: 'The server returned only part of the events',
};

/** Log what is missing from a result by file name. The path can contain the account name. */
export function logProblem(logger: Logger | undefined, url: string, code: ObjectProblem) {
	logger?.warn?.(`${PROBLEMS[code]}: ${resourceName(url)}`);
}

export async function query(
	ctx: IExecuteFunctions,
	i: number,
	serverUrl: string,
	username: string,
	operation: string,
	availability = false,
) {
	const param = (name: string, fallback: unknown) => ctx.getNodeParameter(name, i, fallback);
	const zone = String((availability && param('slotTimezone', '')) || ctx.getTimezone());
	const { rangeStart, rangeEnd, accept } = readWindow.call(ctx, i, operation, zone);
	const before = availability ? integer(param('bufferBefore', 0), 'Buffer Before') : 0;
	const after = availability ? integer(param('bufferAfter', 0), 'Buffer After') : 0;
	const concurrency = integer(param('maxConcurrency', 4), 'Max Concurrent Requests', 1, 12);
	const policy = String(
		param('calendarError', availability || ctx.getNode().typeVersion >= 2 ? 'warn' : 'skip'),
	);
	if (!['warn', 'stop', 'skip'].includes(policy)) throw new Error('Invalid calendar error policy');
	const selected = param('additionalCalendars', []);
	if (!Array.isArray(selected)) throw new Error('Select calendar URLs as a list');
	const primary = String(param('calendar', ''));
	if (!primary) throw new Error('Calendar is required');
	const all = primary === '__ALL__';
	const normalized = (url: string) =>
		absoluteUrl(url.endsWith('/') ? url : url + '/', serverUrl, 'Calendar');
	// The same calendar can be given in two spellings.
	const targets = new Map<string, { url: string; name: string }>();
	const addTarget = (value: string, name = '') => {
		const url = normalized(value);
		if (!targets.has(canonicalUrl(url))) targets.set(canonicalUrl(url), { url, name });
	};
	if (all) {
		for (const c of await discoverCalendars.call(ctx, serverUrl, username))
			addTarget(c.url, c.displayName);
	} else {
		for (const choice of [primary, ...selected]) {
			if (!choice || choice === '__ALL__')
				throw new Error('Choose individual additional calendars');
			addTarget(
				choice === '__DEFAULT__'
					? await resolveDefaultCalendar.call(ctx, serverUrl, username)
					: choice,
			);
		}
	}
	if (!targets.size) throw new Error('No visible calendars to query');
	// Include adjacent events whose buffers intersect the requested window.
	const start = new Date(+rangeStart - after * 60000);
	const end = new Date(+rangeEnd + before * 60000);
	const body = buildPaddedReport(+start, +end);
	const work = [...targets.values()];
	const rows: Entry[][] = [];
	const warnings: IDataObject[] = [];
	let failures = 0;
	let cursor = 0;
	const read = async (index: number) => {
		const { url, name } = work[index];
		const response = await davRequest.call(ctx, 'REPORT', url, body, { Depth: '1' });
		const events = parseCalendarQueryResponse(
			response.body,
			url,
			serverUrl,
			start,
			end,
			zone,
			true,
			availability || policy === 'stop'
				? undefined
				: (resource, code) => {
						logProblem(ctx.logger, resource, code);
						warnings.push({ calendar: name || url, url: resource, code });
					},
		);
		rows[index] = events
			.filter((e) => !accept || accept(e))
			.map((e) => ({ ...e, calendarName: name || undefined, calendarUrl: url }));
	};
	const tolerant = policy !== 'stop' && (all || work.length > 1);
	async function worker() {
		while (cursor < work.length) {
			const index = cursor++;
			if (!tolerant) {
				await read(index);
				continue;
			}
			try {
				await read(index);
			} catch {
				failures++;
				const { url, name } = work[index];
				warnings.push({ calendar: name || url, code: 'CALENDAR_READ_FAILED' });
			}
		}
	}
	await Promise.all(Array.from({ length: Math.min(concurrency, work.length) }, worker));
	if (failures === work.length)
		throw new NodeOperationError(
			ctx.getNode(),
			'All calendar queries failed. Availability is unknown.',
			{ itemIndex: i },
		);
	warnings.sort((a, b) => String(a.calendar).localeCompare(String(b.calendar)));
	const meta = {
		complete: !warnings.length,
		calendarsRequested: work.length,
		calendarsSucceeded: work.length - failures,
		calendarsFailed: failures,
		warnings,
	};
	const events = rows.flat().sort((a, b) => String(a.start).localeCompare(String(b.start)));
	return { events, meta, zone, rangeStart, rangeEnd, before, after, policy };
}

export async function readEvents(
	ctx: IExecuteFunctions,
	i: number,
	server: string,
	user: string,
	operation: string,
): Promise<IDataObject[]> {
	const { events, meta, policy } = await query(ctx, i, server, user, operation);
	const limit = ctx.getNodeParameter('returnAll', i, false)
		? Infinity
		: integer(ctx.getNodeParameter('limit', i, 50), 'Limit', 1, Number.MAX_SAFE_INTEGER);
	const mode = profile(ctx, i);
	const items = events.slice(0, limit).map((e) => present(e as unknown as IDataObject, mode));
	if (ctx.getNodeParameter('aggregate', i, false))
		return [{ ...meta, events: items, truncated: events.length > limit }];
	if (!meta.complete && policy === 'warn') {
		ctx.logger?.warn?.('CalDAV returned incomplete results');
		return items.length
			? items.map((item) => ({ ...item, calendarReport: meta }))
			: [{ calendarReport: meta }];
	}
	return items;
}
