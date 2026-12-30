import { NodeOperationError, type IExecuteFunctions } from 'n8n-workflow';
import {
	absoluteUrl,
	canonicalUrl,
	discoverCalendars,
	isInCalendar,
	resolveEventUrl,
	seriesRecurrenceRule,
} from '../GenericFunctions';
import { httpStatus, nodeError } from './errors';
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
	const body = String((error as { description?: unknown }).description ?? '');
	if (httpStatus(error) === '403' && /supported-calendar-component/.test(body)) {
		throw new NodeOperationError(
			this.getNode(),
			`The calendar does not accept this type of entry: ${calendarUrl}`,
			{
				itemIndex,
				description:
					'Some calendars only take events, others only tasks. Pick another calendar, or create one that takes both.',
			},
		);
	}
	if (httpStatus(error) === '403') {
		throw new NodeOperationError(
			this.getNode(),
			`The calendar rejected the write (403 Forbidden): ${calendarUrl}`,
			{
				itemIndex,
				description:
					'This is usually a read-only calendar — one shared with you, or a subscribed feed. Read-only calendars are marked 🔒 in the Calendar dropdown, and Calendar > Get Many reports "readOnly": true for them. Pick a calendar you own. iCloud also answers this way if the calendar only takes events and you write a task.',
			},
		);
	}
	throw nodeError(this.getNode(), error, itemIndex);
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
	const [target] = canonicalUrl(url).split('?');
	const calendar = canonicalUrl(calendarUrl).replace(/\/+$/, '');
	const parent = (value: string) => value.slice(0, value.lastIndexOf('/') + 1);
	return (
		target.endsWith('/') ||
		`${calendar}/`.startsWith(`${target}/`) ||
		// Calendars lie next to each other, events lie inside them.
		parent(target) === parent(calendar)
	);
}

/** Whether the allow or block list of the credential hides the calendar of an event. */
async function isHidden(
	ctx: IExecuteFunctions,
	eventUrl: string,
	serverUrl: string,
): Promise<boolean> {
	const { username, calendarAllowList, calendarBlockList } = await ctx.getCredentials('calDavApi');
	if (![calendarAllowList, calendarBlockList].some((list) => String(list ?? '').trim()))
		return false;
	const visible = await discoverCalendars.call(ctx, serverUrl, String(username));
	return !visible.some((calendar) => isInCalendar(eventUrl, calendar.url));
}

/**
 * Work out which resource an operation should act on, from whichever of
 * Event URL / Event UID the caller supplied.
 *
 * An Event URL has to belong to the selected calendar. An AI Agent gets the
 * calendar from the workflow's author, but fills the URL itself. Workflows built
 * before version 3 can rely on other calendars, so there only hidden ones are
 * refused.
 */
export async function locateEvent(
	this: IExecuteFunctions,
	itemIndex: number,
	calendarUrl: string,
	serverUrl: string,
): Promise<{ uid: string; eventUrl: string }> {
	// An expression can yield nothing, for example after a search without a result.
	const text = (name: string) => String(this.getNodeParameter(name, itemIndex, '') ?? '').trim();
	const uid = text('uid');
	const explicitUrl = text('eventUrl');
	const refuse = (message: string, description: string): never => {
		throw new NodeOperationError(this.getNode(), message, { itemIndex, description });
	};
	if (!uid && !explicitUrl)
		refuse(
			'Either Event UID or Event URL is required to identify the event.',
			'Read operations return both — pass the "url" field through for the most reliable result.',
		);
	if (!explicitUrl)
		return {
			uid,
			eventUrl: await resolveEventUrl.call(this, calendarUrl, uid, undefined, serverUrl),
		};
	const eventUrl = checkedUrl.call(this, explicitUrl, calendarUrl, 'Event URL', itemIndex);
	if (isCollectionUrl(eventUrl, calendarUrl))
		refuse(
			'Event URL points to a calendar, not to a single event.',
			'Use the "url" field of an event from a read operation, not "calendarUrl".',
		);
	if (!isInCalendar(eventUrl, calendarUrl)) {
		if (this.getNode().typeVersion >= 3)
			refuse(
				'Event URL belongs to a different calendar than the selected one.',
				'Select the calendar that contains the event. For events from several calendars, use the "calendarUrl" field of the read operation as an expression in Calendar.',
			);
		if (await isHidden(this, eventUrl, serverUrl))
			refuse(
				'Event URL belongs to a calendar that the credential hides.',
				'Check the Calendar Allow-List and Block-List in the CalDAV credential.',
			);
	}
	return { uid, eventUrl };
}
