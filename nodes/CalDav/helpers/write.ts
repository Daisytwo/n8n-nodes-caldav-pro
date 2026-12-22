import { NodeApiError, NodeOperationError, type IExecuteFunctions } from 'n8n-workflow';
import { absoluteUrl, resolveEventUrl, seriesRecurrenceRule } from '../GenericFunctions';
/**
 * Explain a 403 from a write instead of passing "Forbidden" through.
 *
 * The usual cause is a read-only calendar — one shared with you, or a
 * subscribed feed such as a holiday calendar. Servers say nothing beyond the
 * status code, and such calendars are indistinguishable from writable ones
 * once a URL has been copied into an expression.
 */
export function rethrowWriteError(
	this: IExecuteFunctions,
	error: unknown,
	itemIndex: number,
	calendarUrl: string,
): never {
	if ((error as { httpCode?: string }).httpCode === '403') {
		throw new NodeOperationError(
			this.getNode(),
			`The calendar rejected the write (403 Forbidden): ${calendarUrl}`,
			{
				itemIndex,
				description:
					'This is usually a read-only calendar — one shared with you, or a subscribed feed. Read-only calendars are marked 🔒 in the Calendar dropdown, and Calendar > Get Many reports "readOnly": true for them. Pick a calendar you own.',
			},
		);
	}
	throw error;
}

/**
 * Refuse a write that would silently hit an entire recurring series.
 *
 * Every occurrence shares one UID and one resource, so deleting "tomorrow's
 * standup" by UID removes the whole series. That is rarely what the caller
 * meant, and when an AI Agent drives the node it is not what the *user* meant
 * either — so it has to be asked for explicitly.
 */
export function guardRecurringSeries(
	this: IExecuteFunctions,
	raw: string,
	itemIndex: number,
	verb: 'delete' | 'update' | 'move' | 'duplicate' | 'respond',
) {
	const rule = seriesRecurrenceRule(raw);
	if (!rule) return;
	if (this.getNodeParameter('entireSeries', itemIndex, false) as boolean) return;
	throw new NodeOperationError(
		this.getNode(),
		`This event is a recurring series (${rule}), so the ${verb} would affect every occurrence.`,
		{
			itemIndex,
			description:
				'Set "Occurrence" to a recurrenceId from a read operation to act on that one date only, or turn on "Entire Series" to affect all of them.',
		},
	);
}

/**
 * Origin-check a URL the caller supplied, naming the field it came from.
 *
 * "Calendar" and "Target Calendar" are options parameters, but an expression —
 * or an AI Agent filling the tool schema — can put any string in them, and the
 * credential's Basic auth rides along on whatever we then request. Checking
 * here keeps that decision ahead of the first authenticated request.
 */
export function checkedUrl(
	this: IExecuteFunctions,
	url: string,
	serverUrl: string,
	field: string,
	itemIndex: number,
): string {
	try {
		return absoluteUrl(url, serverUrl, field);
	} catch (error) {
		throw new NodeOperationError(this.getNode(), (error as Error).message, { itemIndex });
	}
}

/**
 * Whether a URL names a calendar rather than something stored in one.
 *
 * Some servers answer a request for a calendar with all of its content. With a
 * single event in it, that answer looks like the event, and deleting it would
 * remove the whole calendar.
 */
export function isCollectionUrl(url: string, calendarUrl: string): boolean {
	const path = (value: string) => {
		const { pathname } = new URL(value);
		try {
			return decodeURIComponent(pathname);
		} catch {
			return pathname;
		}
	};
	const target = path(url);
	const calendar = path(calendarUrl).replace(/\/+$/, '');
	const parent = (value: string) => value.slice(0, value.lastIndexOf('/') + 1);
	return (
		target.endsWith('/') ||
		`${calendar}/`.startsWith(`${target}/`) ||
		// Calendars lie next to each other, events lie inside them.
		parent(target) === parent(calendar)
	);
}

/**
 * Work out which resource an operation should act on, from whichever of
 * Event URL / Event UID the caller supplied.
 */
export async function locateEvent(
	this: IExecuteFunctions,
	itemIndex: number,
	calendarUrl: string,
	serverUrl: string,
): Promise<{ uid: string; eventUrl: string }> {
	const uid = (this.getNodeParameter('uid', itemIndex, '') as string).trim();
	const explicitUrl = (this.getNodeParameter('eventUrl', itemIndex, '') as string).trim();
	if (!uid && !explicitUrl) {
		throw new NodeOperationError(
			this.getNode(),
			'Either Event UID or Event URL is required to identify the event.',
			{
				itemIndex,
				description:
					'Read operations return both — pass the "url" field through for the most reliable result.',
			},
		);
	}
	// An explicit Event URL is origin-checked inside resolveEventUrl, before it
	// makes any request; surface that as a node error against this item.
	let eventUrl: string;
	try {
		eventUrl = await resolveEventUrl.call(this, calendarUrl, uid, explicitUrl, serverUrl);
	} catch (error) {
		if (error instanceof NodeOperationError || error instanceof NodeApiError) throw error;
		throw new NodeOperationError(this.getNode(), (error as Error).message, { itemIndex });
	}
	if (explicitUrl && isCollectionUrl(eventUrl, calendarUrl)) {
		throw new NodeOperationError(
			this.getNode(),
			'Event URL points to a calendar, not to a single event.',
			{
				itemIndex,
				description: 'Use the "url" field of an event from a read operation, not "calendarUrl".',
			},
		);
	}
	return { uid, eventUrl };
}
