import { randomUUID } from 'crypto';
import { NodeOperationError, type IExecuteFunctions, type IDataObject } from 'n8n-workflow';
import {
	hasExplicitOffset,
	zoneOffsetMinutes,
	buildICalEvent,
	davRequest,
	etagValue,
	ifMatchHeader,
	patchICalEvent,
	patchOccurrence,
	removeOccurrence,
	resolveDefaultCalendar,
	seriesRecurrenceRule,
	type BuildEventInput,
} from '../GenericFunctions';
import { checkedUrl, guardRecurringSeries, locateEvent, rethrowWriteError } from '../helpers/write';
import {
	addAttachments,
	copyCalendar,
	eventObject,
	eventRecord,
	respond,
} from '../helpers/calendarObject';
import { exactUid } from '../transport/exactUid';

const content = { 'Content-Type': 'text/calendar; charset=utf-8' };
type Stored = Awaited<ReturnType<typeof davRequest>>;
function fields(ctx: IExecuteFunctions, i: number, keepStoredZone = false) {
	const extra = ctx.getNodeParameter('additionalFields', i, {}) as IDataObject;
	const text = (k: string) => String(ctx.getNodeParameter(k, i, '') ?? '');
	const start = text('start').trim(),
		end = text('end').trim();
	const timezone = String(extra.timezone ?? '').trim() || undefined;
	const workflowZone =
		start && end && (!hasExplicitOffset(start) || !hasExplicitOffset(end))
			? ctx.getTimezone()
			: undefined;
	return {
		summary: text('summary') || undefined,
		start: start || undefined,
		end: end || undefined,
		description: extra.description as string | undefined,
		location: extra.location as string | undefined,
		// An Update leaves the choice to the stored event. Create and Upsert describe
		// the whole event, so the same input must always mean the same time.
		timezone: timezone ?? (keepStoredZone ? undefined : workflowZone),
		fallbackTimezone: workflowZone,
		allDay: extra.allDay as boolean | undefined,
		rrule: extra.rrule as string | undefined,
		attendees: (extra.attendees as IDataObject)?.attendee as BuildEventInput['attendees'],
		reminders: (extra.reminders as IDataObject)?.reminder as BuildEventInput['reminders'],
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
	const at = new Date(start);
	if (!hasExplicitOffset(start) || /z$/i.test(start) || Number.isNaN(+at)) return;
	const [, sign, hours, minutes] = /([+-])(\d{2}):?(\d{2})$/.exec(start)!;
	const offset = (Number(hours) * 60 + Number(minutes)) * (sign === '-' ? -1 : 1);
	return zoneOffsetMinutes(at, zone) === offset ? zone : undefined;
}
export async function writeEvent(
	ctx: IExecuteFunctions,
	i: number,
	calendar: string,
	server: string,
	op: string,
): Promise<IDataObject | undefined> {
	const param = (name: string, fallback: unknown = '') => ctx.getNodeParameter(name, i, fallback);
	const text = (name: string) => String(param(name) ?? '').trim();
	const preview = param('dryRun', false) === true;
	const full = param('returnFullEvent', false) === true;
	const slot = ['move', 'update', 'delete', 'duplicate'].includes(op) ? text('recurrenceId') : '';
	if (slot && param('entireSeries', false))
		throw new Error('Choose either Occurrence or Entire Series');
	const zone = ctx.getTimezone();
	const get = async (url: string) => {
		try {
			return await davRequest.call(ctx, 'GET', url, undefined, { Accept: 'text/calendar' });
		} catch (err) {
			if (err.httpCode === '404') throw new Error('Event was not found in this calendar.');
			throw err;
		}
	};
	const save = async (url: string, raw: string, previous?: Stored) => {
		const match = ifMatchHeader(previous?.headers.etag);
		const headers: Record<string, string> = { ...content };
		if (!previous) headers['If-None-Match'] = '*';
		else if (match) headers['If-Match'] = match;
		try {
			return await davRequest.call(ctx, 'PUT', url, raw, headers);
		} catch (e) {
			if (e.httpCode === '412')
				throw new Error(
					previous
						? 'Event was modified by someone else. Read it again before retrying.'
						: 'The destination already exists. No event was overwritten.',
				);
			return rethrowWriteError.call(ctx, e, i, new URL('.', url).href);
		}
	};
	const result = async (
		url: string,
		resp: Stored,
		info: IDataObject,
		occurrence = '',
	): Promise<IDataObject> => {
		const etag = etagValue(resp.headers.etag);
		if (!full) return { ...info, etag };
		try {
			const saved = await get(url);
			return {
				...info,
				...eventRecord(saved.body, url, etagValue(saved.headers.etag) ?? etag, zone, occurrence),
				operation: op,
				success: true,
				calendarUrl: new URL('.', url).href,
			};
		} catch {
			// The write has committed. A failed readback must not invite a second create.
			return {
				...info,
				etag,
				success: true,
				operation: op,
				warning: 'WRITE_SUCCEEDED_READBACK_FAILED',
			};
		}
	};
	const dry = (raw: string, url: string, action: string, occurrence = slot) => ({
		dryRun: true,
		changesApplied: false,
		operation: op,
		action,
		url,
		wouldAffect: occurrence ? 'occurrence' : seriesRecurrenceRule(raw) ? 'entireSeries' : 'event',
		event: eventRecord(
			raw,
			url,
			undefined,
			zone,
			occurrence && action === 'update' ? occurrence : '',
		),
		...(occurrence ? { recurrenceId: occurrence } : {}),
	});
	let dest = '';
	if (op === 'move' || op === 'duplicate') {
		const target = text('targetCalendar');
		if (!target || target === '__ALL__') throw new Error('Pick a specific target calendar');
		const resolved =
			target === '__DEFAULT__'
				? await resolveDefaultCalendar.call(
						ctx,
						server,
						String((await ctx.getCredentials('calDavApi')).username),
					)
				: target;
		dest = checkedUrl.call(
			ctx,
			resolved.endsWith('/') ? resolved : resolved + '/',
			server,
			'Target Calendar',
			i,
		);
	}
	const creating = op === 'create' || op === 'upsert' || op === 'import';
	let eventUrl = '',
		uid = '',
		existing: Stored;
	const extra = param('additionalFields', {}) as IDataObject;
	if (creating) {
		const imported = op === 'import' ? text('ics') : '';
		const input = fields(ctx, i);
		if (op !== 'import') {
			for (const [label, value] of [
				['Summary', input.summary],
				['Start', input.start],
				['End', input.end],
			])
				if (!value?.trim()) throw new Error(label + ' is required to create an event.');
		}
		const policy = op === 'upsert' ? 'update' : String(param('duplicateHandling', 'allow'));
		if (!['allow', 'skip', 'return', 'update', 'error'].includes(policy))
			throw new Error('Unknown duplicate handling');
		uid =
			op === 'import'
				? eventObject(imported).uid
				: op === 'upsert'
					? text('externalId')
					: String(extra.uid || '').trim();
		if (policy !== 'allow' && !uid)
			throw new Error('A stable UID is required for duplicate handling or upsert');
		if (!uid) uid = randomUUID();
		const found = policy === 'allow' ? undefined : await exactUid(ctx, calendar, uid);
		if (!found) {
			let raw = imported
				? imported + '\r\n'
				: buildICalEvent({
						...input,
						timezone: input.timezone ?? (input.rrule ? seriesZone(input.start!, zone) : undefined),
						uid,
						summary: input.summary!,
						start: input.start!,
						end: input.end!,
					});
			if (extra.attachments !== undefined) raw = addAttachments(raw, String(extra.attachments), '');
			eventUrl = calendar + encodeURIComponent(uid) + '.ics';
			if (preview) return dry(raw, eventUrl, 'create');
			return result(eventUrl, await save(eventUrl, raw), {
				uid,
				url: eventUrl,
				summary: input.summary,
				start: input.start,
				end: input.end,
				...(op !== 'create' ? { created: true } : {}),
			});
		}
		if (policy === 'skip') return;
		if (policy === 'error') throw new Error('An event with this UID already exists');
		eventUrl = found;
		existing = await get(found);
		if (eventObject(existing.body).uid !== uid) throw new Error('The UID changed during lookup');
		if (policy === 'return')
			return {
				...eventRecord(existing.body, found, etagValue(existing.headers.etag), zone),
				existing: true,
			};
		if (!ifMatchHeader(existing.headers.etag))
			throw new Error('Updating a duplicate requires a strong ETag');
	} else {
		if (!['update', 'delete', 'move', 'duplicate', 'respond', 'export'].includes(op))
			throw new Error('Unknown event operation: ' + op);
		const located = await locateEvent.call(ctx, i, calendar, server);
		eventUrl = located.eventUrl;
		existing = await get(eventUrl);
		uid = eventObject(existing.body).uid;
		if (!text('eventUrl') && uid !== located.uid)
			throw new Error('Stored UID does not match the requested UID');
	}
	const raw = existing.body;
	if (op === 'export') return { uid, url: eventUrl, ics: raw };
	const verb =
		op === 'move' || op === 'delete' || op === 'duplicate' || op === 'respond' ? op : 'update';
	if (!slot) guardRecurringSeries.call(ctx, raw, i, verb);
	const tag = ifMatchHeader(existing.headers.etag);
	const remove = async () =>
		davRequest.call(ctx, 'DELETE', eventUrl, undefined, tag ? { 'If-Match': tag } : undefined);
	if (op === 'delete') {
		const excluded = slot ? removeOccurrence(raw, slot) : undefined;
		if (preview) return dry(raw, eventUrl, 'delete');
		if (excluded) await save(eventUrl, excluded, existing);
		else
			await remove().catch((err) => {
				if (err.httpCode === '412')
					throw new Error('Event was modified by someone else, so it was not deleted.');
				rethrowWriteError.call(ctx, err, i, calendar);
			});
		return { uid, url: eventUrl, deleted: true, ...(slot ? { recurrenceId: slot } : {}) };
	}
	if (op === 'move' || op === 'duplicate') {
		if (op === 'move' && (dest === calendar || new URL('.', eventUrl).href === dest))
			throw new Error('Source and target calendars are identical');
		const newUid = slot || op === 'duplicate' ? randomUUID() : uid;
		const targetUrl = dest + encodeURIComponent(newUid) + '.ics';
		const copy = newUid === uid ? raw : copyCalendar(raw, newUid, slot);
		const excluded = slot && op === 'move' ? removeOccurrence(raw, slot) : undefined;
		if (preview) return { ...dry(copy, targetUrl, op), oldUrl: eventUrl };
		const response = await save(targetUrl, copy);
		if (op === 'move') {
			try {
				if (excluded) await save(eventUrl, excluded, existing);
				else await remove();
			} catch {
				throw new NodeOperationError(
					ctx.getNode(),
					'Target copy exists at ' +
						targetUrl +
						'; verify whether the source still exists at ' +
						eventUrl +
						'. Manual cleanup may be required.',
					{ itemIndex: i },
				);
			}
		}
		return result(targetUrl, response, {
			uid: newUid,
			oldUrl: eventUrl,
			newUrl: targetUrl,
			...(slot ? { sourceRecurrenceId: slot, sourceUid: uid } : {}),
			...(op === 'move' ? { moved: true } : { duplicated: true }),
		});
	}
	const patch = fields(ctx, i, op === 'update');
	if (Boolean(patch.start) !== Boolean(patch.end))
		throw new Error('Start and End must be updated together.');
	if (slot && patch.rrule !== undefined)
		throw new Error('Recurrence rules apply to the entire series');
	let changed: string;
	if (op === 'respond') changed = respond(raw, text('attendeeEmail'), text('response'));
	else if (op === 'import') changed = text('ics') + '\r\n';
	else changed = slot ? patchOccurrence(raw, slot, patch) : patchICalEvent(raw, patch);
	if (extra.attachments !== undefined)
		changed = addAttachments(changed, String(extra.attachments), slot);
	if (preview) return dry(changed, eventUrl, 'update');
	const response = await save(eventUrl, changed, existing);
	return result(
		eventUrl,
		response,
		{
			uid,
			url: eventUrl,
			updated: true,
			summary: patch.summary,
			start: patch.start,
			end: patch.end,
			recurrenceId: slot || undefined,
			...(op === 'respond' ? { response: text('response') } : {}),
		},
		slot,
	);
}
