import { randomUUID } from 'crypto';
import type { IExecuteFunctions, IDataObject } from 'n8n-workflow';
import {
	buildICalEvent,
	etagValue,
	hasExplicitOffset,
	ifMatchHeader,
	parseWrittenDate,
	patchICalEvent,
	patchOccurrence,
	removeOccurrence,
	workflowDate,
	zoneOffsetMinutes,
	type DavResponse,
	type EventDetails,
	type PatchEventInput,
} from '../GenericFunctions';
import {
	addAttachments,
	eventObject,
	eventRecord,
	importedObjects,
	respond,
	sameContent,
} from '../helpers/calendarObject';
import { httpStatus, nodeError } from '../helpers/errors';
import { EventSession } from '../helpers/eventSession';
import { checkAttendees, findOrganizer, SILENT } from '../helpers/scheduling';
import { guardRecurringSeries, locateEvent, rethrowWriteError } from '../helpers/write';
import { exactUid } from '../transport/exactUid';
import { targetCalendar, transferEvent } from './transferEvent';

/** The node fields that describe an event. */
function readFields(session: EventSession, keepStoredZone = false): PatchEventInput {
	const extra = session.param('additionalFields', {}) as IDataObject;
	const optional = (name: string) =>
		extra[name] === undefined || extra[name] === null ? undefined : String(extra[name]);
	/**
	 * n8n stores an added but empty list as {}. The field promises to clear the list
	 * then. Earlier node versions ignored it, and a workflow with such a leftover
	 * must not start to remove attendees.
	 */
	const list = (name: string, entry: string): any => {
		if (extra[name] === undefined || extra[name] === null) return undefined;
		const entries = (extra[name] as IDataObject)[entry];
		return entries ?? (session.version >= 3 ? [] : undefined);
	};
	const start = session.text('start');
	const end = session.text('end');
	const naive = start && end && [start, end].some((date) => !hasExplicitOffset(date));
	const workflowZone = naive ? session.zone : undefined;
	return {
		summary: session.text('summary') || undefined,
		start: start || undefined,
		end: end || undefined,
		description: optional('description'),
		location: optional('location'),
		// An Update leaves the choice to the stored event. Create and Upsert describe
		// the whole event, so the same input must always mean the same time.
		timezone: optional('timezone')?.trim() || (keepStoredZone ? undefined : workflowZone),
		fallbackTimezone: workflowZone,
		allDay: extra.allDay as boolean | undefined,
		rrule: optional('rrule'),
		attendees: list('attendees', 'attendee') as EventDetails['attendees'],
		reminders: list('reminders', 'reminder') as EventDetails['reminders'],
		transparency: optional('transparency'),
		categories: optional('categories'),
		status: optional('status'),
	};
}

/**
 * The zone a new series should repeat in when only an offset was given.
 *
 * An offset fixes one instant but not how the series behaves once the clocks
 * change: stored in UTC, a 10:00 series created in winter shows 11:00 in summer. If the
 * workflow zone has exactly this offset at the start, use its rules. Any other
 * offset, and an explicit "Z", says nothing about a zone and stays in UTC.
 */
function seriesZone(start: string, zone: string): string | undefined {
	const offset = parseWrittenDate(start)?.offset;
	if (offset === undefined || /(z|gmt|utc)$/i.test(start.trim())) return;
	return zoneOffsetMinutes(workflowDate(start, zone), zone) === offset ? zone : undefined;
}

/**
 * Turn on invitations for an event, and return the headers that suppress them if
 * they are turned off. Without the option, everything is up to the server.
 */
async function applyInvitations(
	session: EventSession,
	fields: PatchEventInput,
	stored?: string,
	slot = '',
): Promise<Record<string, string>> {
	const extra = session.param('additionalFields', {}) as IDataObject;
	if (extra.sendInvitations === undefined) return {};
	if (extra.sendInvitations !== true) return SILENT;
	const { ctx, server, user, zone } = session;
	const requested = String(extra.organizerEmail ?? '');
	const { organizer, own } = await findOrganizer(ctx, server, user, requested);
	checkAttendees(fields.attendees);
	const current = stored && eventRecord(stored, '', undefined, zone, slot).organizer?.email;
	if (!current) fields.organizer = organizer;
	else if (!own.includes(current.toLowerCase()))
		throw new Error(
			`Only the organizer can invite to this event, and that is ${current}. Turn off Send Invitations to change your own copy.`,
		);
	return {};
}

/** Write a changed event, unless it says the same as the stored one. */
async function replaceEvent(
	session: EventSession,
	url: string,
	existing: DavResponse,
	changed: string,
	options: {
		info: IDataObject;
		headers?: Record<string, string>;
		slot?: string;
		/** Refuses a change to a whole series that was not asked for. */
		guard?: () => void;
	},
): Promise<IDataObject> {
	const { info, headers, slot = '', guard } = options;
	const unchanged = sameContent(existing.body, changed, slot, session.zone);
	if (!unchanged) guard?.();
	if (session.preview)
		return session.describe(changed, url, unchanged ? 'none' : 'update', { occurrence: slot });
	// Every write raises SEQUENCE and can notify attendees and triggers.
	if (unchanged)
		return session.result(url, existing, { ...info, updated: false, unchanged: true }, slot);
	const response = await session.save(url, changed, existing, headers);
	return session.result(url, response, { ...info, updated: true }, slot);
}

interface Storage {
	uid: string;
	/** What to do with an event that already has this UID. */
	policy: string;
	create: () => string | Promise<string>;
	change: (stored: string) => string | Promise<string>;
	info: IDataObject;
	headers: () => Record<string, string>;
}

/** Store an event under its UID: create it, or handle the one that is already there. */
async function storeEvent(
	session: EventSession,
	{ uid, policy, create, change, info, headers }: Storage,
): Promise<IDataObject | undefined> {
	const { ctx, item, calendar, operation, zone } = session;
	const found = policy === 'allow' ? undefined : await exactUid(ctx, calendar, uid);
	if (!found) {
		const raw = await create();
		const url = `${calendar}${encodeURIComponent(uid)}.ics`;
		if (session.preview) return session.describe(raw, url, 'create');
		const response = await session.save(url, raw, undefined, headers());
		return session.result(url, response, {
			uid,
			url,
			...info,
			...(operation !== 'create' ? { created: true } : {}),
		});
	}
	if (policy === 'skip') return;
	if (policy === 'error') throw new Error('An event with this UID already exists');
	const existing = await session.read(found);
	if (eventObject(existing.body).uid !== uid) throw new Error('The UID changed during lookup');
	if (policy === 'return')
		return {
			...eventRecord(existing.body, found, etagValue(existing.headers.etag), zone),
			existing: true,
		} as unknown as IDataObject;
	if (!ifMatchHeader(existing.headers.etag))
		throw new Error('Updating a duplicate requires a strong ETag');
	const changed = await change(existing.body);
	return replaceEvent(session, found, existing, changed, {
		info: { uid, url: found, ...info },
		headers: headers(),
		guard: () => guardRecurringSeries.call(ctx, existing.body, item, 'update'),
	});
}

function duplicateHandling(session: EventSession): string {
	const policy = String(session.param('duplicateHandling', 'allow'));
	if (!['allow', 'skip', 'return', 'update', 'error'].includes(policy))
		throw new Error('Unknown duplicate handling');
	return policy;
}

async function createEvent(session: EventSession): Promise<IDataObject | undefined> {
	const extra = session.param('additionalFields', {}) as IDataObject;
	const fields = readFields(session);
	const { summary, start, end } = fields;
	for (const [label, value] of Object.entries({ Summary: summary, Start: start, End: end }))
		if (!value?.trim()) throw new Error(`${label} is required to create an event.`);
	const upsert = session.operation === 'upsert';
	const policy = upsert ? 'update' : duplicateHandling(session);
	const requested = upsert ? session.text('externalId') : String(extra.uid ?? '').trim();
	if (policy !== 'allow' && !requested)
		throw new Error('A stable UID is required for duplicate handling or upsert');
	const uid = requested || randomUUID();
	const attach = (raw: string) =>
		extra.attachments === undefined ? raw : addAttachments(raw, String(extra.attachments));
	let headers: Record<string, string> = {};
	return storeEvent(session, {
		uid,
		policy,
		create: async () => {
			headers = await applyInvitations(session, fields);
			const timezone =
				fields.timezone ?? (fields.rrule ? seriesZone(start!, session.zone) : undefined);
			return attach(
				buildICalEvent({ ...fields, timezone, uid, summary: summary!, start: start!, end: end! }),
			);
		},
		change: async (stored) => {
			headers = await applyInvitations(session, fields, stored);
			return attach(patchICalEvent(stored, fields));
		},
		info: { summary, start, end },
		headers: () => headers,
	});
}

/** Store every event of an ICS file. Nobody is invited again by restoring a backup. */
async function importEvents(session: EventSession): Promise<IDataObject[]> {
	const policy = duplicateHandling(session);
	const objects = importedObjects(session.text('ics'));
	const results: IDataObject[] = [];
	for (const [i, { uid, text }] of objects.entries()) {
		const { summary, start, end } = eventRecord(text, '', undefined, session.zone);
		const failed = (error: unknown): never => {
			if (objects.length === 1) throw error;
			throw nodeError(
				session.ctx.getNode(),
				new Error(
					`Event ${i + 1} of ${objects.length} (${summary ?? uid}) was not imported: ${(error as Error).message} ` +
						`Events stored before it: ${i}.` +
						(i ? ' To continue, set Duplicate Handling to Skip or Update.' : ''),
				),
				session.item,
			);
		};
		const result = await storeEvent(session, {
			uid,
			policy,
			create: () => text,
			change: () => text,
			info: { summary, start, end },
			headers: () => SILENT,
		}).catch(failed);
		if (result) results.push(result);
	}
	return results;
}

async function changeEvent(session: EventSession, slot: string): Promise<IDataObject> {
	const { ctx, item, calendar, server, operation, zone } = session;
	const transfer = operation === 'move' || operation === 'duplicate';
	const destination = transfer ? await targetCalendar(session) : '';
	const located = await locateEvent.call(ctx, item, calendar, server);
	const url = located.eventUrl;
	const existing = await session.read(url);
	const { uid } = eventObject(existing.body);
	// Earlier node versions let Event URL win over a UID that names another event.
	if (located.uid && located.uid !== uid && (session.version >= 3 || !session.text('eventUrl')))
		throw new Error('Stored UID does not match the requested UID');
	if (operation === 'export') return { uid, url, ics: existing.body };
	if (operation !== 'duplicate') session.requireEtag(existing);
	const guard = slot
		? undefined
		: (verb: 'delete' | 'update' | 'move' | 'duplicate' | 'respond') =>
				guardRecurringSeries.call(ctx, existing.body, item, verb);

	if (transfer) {
		guard?.(operation);
		return transferEvent(session, destination, url, existing, uid, slot);
	}
	if (operation === 'delete') {
		guard?.('delete');
		const rest = slot ? removeOccurrence(existing.body, slot, zone) : '';
		if (session.preview)
			return session.describe(existing.body, url, 'delete', { occurrence: slot });
		if (rest) await session.save(url, rest, existing);
		else
			await session.remove(url, existing).catch((error) => {
				if (httpStatus(error) === '412')
					throw new Error('Event was modified by someone else, so it was not deleted.');
				rethrowWriteError.call(ctx, error, item, calendar);
			});
		return { uid, url, deleted: true, ...(slot ? { recurrenceId: slot } : {}) };
	}
	if (operation === 'respond') {
		const response = session.text('response');
		const changed = respond(existing.body, session.text('attendeeEmail'), response);
		return replaceEvent(session, url, existing, changed, {
			info: { uid, url, response },
			guard: () => guard?.('respond'),
		});
	}
	const fields = readFields(session, true);
	if (Boolean(fields.start) !== Boolean(fields.end))
		throw new Error('Start and End must be updated together.');
	if (slot && fields.rrule !== undefined)
		throw new Error('Recurrence rules apply to the entire series');
	const headers = await applyInvitations(session, fields, existing.body, slot);
	let changed = slot
		? patchOccurrence(existing.body, slot, fields, zone)
		: patchICalEvent(existing.body, fields);
	const { attachments } = session.param('additionalFields', {}) as IDataObject;
	if (attachments !== undefined) changed = addAttachments(changed, String(attachments), slot, zone);
	const { summary, start, end } = fields;
	return replaceEvent(session, url, existing, changed, {
		info: { uid, url, summary, start, end, recurrenceId: slot || undefined },
		headers,
		slot,
		guard: () => guard?.('update'),
	});
}

/** Carry out one write operation. Import returns an item per event, and Skip none. */
export async function writeEvent(
	ctx: IExecuteFunctions,
	item: number,
	calendar: string,
	server: string,
	user: string,
	operation: string,
): Promise<IDataObject[]> {
	const session = new EventSession(ctx, item, calendar, server, user, operation);
	if (operation === 'import') return importEvents(session);
	if (operation === 'create' || operation === 'upsert')
		return [await createEvent(session)].filter((result) => result !== undefined);
	if (!['update', 'delete', 'move', 'duplicate', 'respond', 'export'].includes(operation))
		throw new Error(`Unknown event operation: ${operation}`);
	const slot = ['move', 'update', 'delete', 'duplicate'].includes(operation)
		? session.text('recurrenceId')
		: '';
	if (slot && session.param('entireSeries', false))
		throw new Error('Choose either Occurrence or Entire Series');
	return [await changeEvent(session, slot)];
}
