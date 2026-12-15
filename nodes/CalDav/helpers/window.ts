import { NodeOperationError, type IExecuteFunctions } from 'n8n-workflow';
import {
	workflowDate,
	localDateString,
	wallClockToInstant,
	zoneOffsetMinutes,
	eventMatchesText,
	type CalDavEvent,
} from '../GenericFunctions';
/**
 * Read one end of a time window, rejecting garbage with a message that names
 * the field. Without this an unparseable date reaches the REPORT body as
 * "NaNNaNNaN" and comes back as an opaque 400 from the server.
 */
function readWindowBound(
	this: IExecuteFunctions,
	itemIndex: number,
	parameter: string,
	label: string,
): Date {
	const raw = this.getNodeParameter(parameter, itemIndex) as string;
	const parsed = workflowDate(raw, this.getTimezone());
	if (Number.isNaN(parsed.getTime())) {
		throw new NodeOperationError(this.getNode(), `${label} is not a valid date: "${raw}"`, {
			itemIndex,
			description: 'Expected ISO 8601, for example "2026-04-20T00:00:00+02:00".',
		});
	}
	return parsed;
}

/**
 * The window a read operation asks for, plus the predicate applied on top of it.
 *
 * Get Many, Get Next and Search differ only in those two things, and they differ
 * in exactly the same way whether the events come from a CalDAV server or from a
 * subscribed feed — so both resources read their window here.
 */
export function readWindow(
	this: IExecuteFunctions,
	itemIndex: number,
	operation: string,
): { rangeStart: Date; rangeEnd: Date; accept?: (event: CalDavEvent) => boolean } {
	if (operation === 'getNext') {
		const lookaheadDays = this.getNodeParameter('lookaheadDays', itemIndex, 30) as number;
		if (!Number.isFinite(lookaheadDays) || lookaheadDays <= 0) {
			throw new NodeOperationError(
				this.getNode(),
				`Lookahead Days must be a positive number, got ${lookaheadDays}.`,
				{
					itemIndex,
					// The minValue in the UI does not constrain expressions.
					description: 'A zero or negative window can never contain an event.',
				},
			);
		}
		const rangeStart = new Date();
		const rangeEnd = new Date(rangeStart.getTime() + lookaheadDays * 24 * 60 * 60 * 1000);
		// A series can start before "now" and still have an occurrence inside the
		// window; only drop the ones already past.
		const today = localDateString(rangeStart, this.getTimezone());
		return {
			rangeStart,
			rangeEnd,
			accept: (event) => {
				if (!event.start) return true;
				if (event.allDay) return event.end ? event.end > today : event.start >= today;
				return new Date(event.start) >= rangeStart;
			},
		};
	}

	const range = String(this.getNodeParameter('timeRange', itemIndex, 'custom'));
	const { rangeStart, rangeEnd } =
		range === 'custom'
			? {
					rangeStart: readWindowBound.call(this, itemIndex, 'timeMin', 'Time Min'),
					rangeEnd: readWindowBound.call(this, itemIndex, 'timeMax', 'Time Max'),
				}
			: relativeWindow(
					range,
					String(this.getNodeParameter('slotTimezone', itemIndex, '') || this.getTimezone()),
				);
	// An inverted or empty window is silently answered with an empty result by
	// the server, which reads as "no events" rather than as the mistake it is.
	if (rangeEnd.getTime() <= rangeStart.getTime()) {
		throw new NodeOperationError(
			this.getNode(),
			`Time Max must be after Time Min (got ${rangeStart.toISOString()} to ${rangeEnd.toISOString()}).`,
			{
				itemIndex,
				description:
					'The window is empty or reversed, so it can never match an event. Check the order of the two fields.',
			},
		);
	}
	if (operation === 'search') {
		const query = this.getNodeParameter('query', itemIndex) as string;
		return { rangeStart, rangeEnd, accept: (event) => eventMatchesText(event, query) };
	}
	return { rangeStart, rangeEnd };
}

export const dayMs = 86400000;
export function dayAt(date: string, zone: string, minutes = 0) {
	const [year, month, day] = date.split('-').map(Number);
	return wallClockToInstant(
		{ year, month, day, hour: Math.floor(minutes / 60), minute: minutes % 60, second: 0 },
		zone,
	);
}
export function localIso(ms: number, zone: string) {
	const offset = zoneOffsetMinutes(new Date(ms), zone);
	const abs = Math.abs(offset);
	return (
		new Date(ms + offset * 60000).toISOString().slice(0, 19) +
		(offset < 0 ? '-' : '+') +
		String(Math.floor(abs / 60)).padStart(2, '0') +
		':' +
		String(abs % 60).padStart(2, '0')
	);
}
export function relativeWindow(name: string, zone: string, now = new Date()) {
	const today = Date.parse(localDateString(now, zone));
	const monday = today - ((new Date(today).getUTCDay() + 6) % 7) * dayMs;
	const date = new Date(today);
	const month = (delta: number) => Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + delta, 1);
	const windows: Record<string, [number, number]> = {
		today: [today, today + dayMs],
		yesterday: [today - dayMs, today],
		tomorrow: [today + dayMs, today + 2 * dayMs],
		thisWeek: [monday, monday + 7 * dayMs],
		nextWeek: [monday + 7 * dayMs, monday + 14 * dayMs],
		weekend: [monday + 5 * dayMs, monday + 7 * dayMs],
		nextSeven: [today, today + 7 * dayMs],
		thisMonth: [month(0), month(1)],
		nextMonth: [month(1), month(2)],
	};
	if (!Object.hasOwn(windows, name)) throw new Error('Unknown Time Range');
	const [start, end] = windows[name].map((ms) =>
		dayAt(new Date(ms).toISOString().slice(0, 10), zone),
	);
	return { rangeStart: start, rangeEnd: end };
}
