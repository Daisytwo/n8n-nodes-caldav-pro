import type { IExecuteFunctions, IDataObject } from 'n8n-workflow';
import { eventRecord } from '../helpers/calendarObject';
import { buildPaddedReport } from '../transport/query';
import {
	canonicalUrl,
	etagValue,
	buildUidQueryReport,
	discoverCalendars,
	davRequest,
	invitationResources,
} from '../GenericFunctions';
import {
	busyWindows,
	day,
	decide,
	digest,
	eventDetails,
	previewWindows,
	readInvitation,
	type Window,
} from '../helpers/invitation';

function overlap(a: Window, b: Window) {
	return a.start < b.end && b.start < a.end;
}
const iso = (t: number) => new Date(t).toISOString();
const slash = (s: string) => (s.endsWith('/') ? s : s + '/');
type Resource = ReturnType<typeof invitationResources>[number];
async function report(ctx: IExecuteFunctions, calendar: string, body: string) {
	const result = await davRequest.call(ctx, 'REPORT', calendar, body, { Depth: '1' });
	if (result.statusCode !== 207) throw new Error('Expected CalDAV REPORT with status 207');
	return invitationResources(result.body, calendar);
}
function sorted<T>(values: T[]) {
	return values.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

export async function syncInvitation(
	ctx: IExecuteFunctions,
	index: number,
	server: string,
	user: string,
	selected: string,
	apply: boolean,
): Promise<IDataObject> {
	const raw = String(ctx.getNodeParameter('invitationIcs', index, ''));
	const approved = apply && ctx.getNodeParameter('approved', index, false) === true;
	const expected = apply ? String(ctx.getNodeParameter('reviewId', index, '')) : '';
	if (apply && !approved) return { status: 'declined', applied: false };
	if (apply && !expected) throw new Error('A preview review ID is required');
	const inv = readInvitation(raw, ctx.getTimezone() || 'UTC');
	const { uid, organizer } = inv;
	const base = {
		eventUid: uid,
		organizer,
		method: inv.method,
		applied: false,
		requiresApproval: false,
	};
	const skip = (reason: string, extra: IDataObject = {}) => ({
		...base,
		status: 'skipped',
		reason,
		...extra,
	});
	const calendars = await discoverCalendars.call(ctx, server, user);
	const target = calendars.find((c) => canonicalUrl(slash(c.url)) === canonicalUrl(selected));
	if (!target) throw new Error('The target must be one of the visible calendars');
	const calendar = slash(target.url);
	if (target.readOnly) return skip('readOnly');
	const matches: (Resource & { calendar: string })[] = [];
	for (const url of new Set(calendars.map((c) => slash(c.url)))) {
		const resources = await report(ctx, url, buildUidQueryReport(uid, true));
		for (const entry of resources) {
			// CalDAV text-match is a substring search. Check exact UIDs locally.
			if (eventDetails(entry.raw).uid === uid) matches.push({ ...entry, calendar: url });
		}
	}
	if (matches.length > 1 || (matches.length === 1 && matches[0].calendar !== calendar))
		return skip('duplicateAcrossCalendars', { matches: matches.map((m) => m.calendar) });
	const stored = matches[0];
	if (stored && !stored.etag) return skip('missingStrongEtag');
	const state = ctx.getWorkflowStaticData('global');
	const historyKey = 'invitation_' + digest(JSON.stringify([user, calendar, uid, organizer]));
	const previous = state[historyKey] as { sequence: number; until: number } | undefined;
	const decision = decide(inv, stored?.raw);
	if (decision.action === 'skip') return skip(decision.reason || 'unchanged');
	if (
		!stored &&
		previous &&
		previous.until > Date.now() &&
		Number(inv.master?.getFirstPropertyValue('sequence') ?? 0) <= previous.sequence
	)
		return skip('previouslyCancelled');
	const { windows, checkedUntil } = previewWindows(inv, decision);
	const conflicts: { calendar: string; summary: string; start: string; end: string }[] = [];
	if (windows.length) {
		const range = {
			start: Math.min(...windows.map((w) => w.start)),
			end: Math.max(...windows.map((w) => w.end)),
		};
		const query = buildPaddedReport(range.start, range.end);
		for (const c of calendars) {
			for (const r of await report(ctx, slash(c.url), query)) {
				if (r.url === stored?.url) continue;
				const event = eventDetails(r.raw);
				if (event.uid === uid) return skip('duplicateAcrossCalendars');
				for (const slot of busyWindows(r.raw, inv.fallback, range)) {
					if (windows.some((w) => overlap(w, slot)))
						conflicts.push({
							calendar: c.displayName,
							summary: event.summary,
							start: iso(slot.start),
							end: iso(slot.end),
						});
					if (conflicts.length > 100) return skip('tooManyConflicts');
				}
			}
		}
	}
	const { action, version, summary, series } = decision;
	const before = stored ? eventDetails(stored.raw) : undefined;
	const changes = inv.events.map((e) => ({
		recurrenceId: String(e.getFirstPropertyValue('recurrence-id') || ''),
		start: String(e.getFirstPropertyValue('dtstart') || ''),
		end: String(e.getFirstPropertyValue('dtend') || ''),
		timezone: String(e.getFirstProperty('dtstart')?.getParameter('tzid') || ''),
		rule: String(e.getFirstPropertyValue('rrule') || ''),
		summary: String(e.getFirstPropertyValue('summary') || ''),
		location: String(e.getFirstPropertyValue('location') || ''),
		duration: String(e.getFirstPropertyValue('duration') || ''),
		excluded: e.getAllProperties('exdate').flatMap((p) => p.getValues().map(String)),
		added: e.getAllProperties('rdate').flatMap((p) => p.getValues().map(String)),
		cancelled:
			inv.method === 'CANCEL' ||
			String(e.getFirstPropertyValue('status')).toUpperCase() === 'CANCELLED',
	}));
	const review = {
		...base,
		calendar,
		calendarName: target.displayName,
		action,
		sequence: version,
		summary,
		series,
		before,
		changes,
		checkedUntil,
		slotsChecked: windows.length,
		conflicts: sorted(conflicts),
	};
	const reviewId = digest(
		JSON.stringify([
			review,
			raw,
			stored?.url,
			stored?.etag,
			stored?.raw,
			user,
			inv.fallback,
			sorted(calendars.map((c) => c.url)),
		]),
	);
	if (!apply)
		return JSON.parse(
			JSON.stringify({
				...review,
				reviewId,
				invitationIcs: raw,
				status: 'preview',
				requiresApproval: true,
			}),
		);
	if (expected !== reviewId)
		throw new Error('The invitation, calendar or conflicts changed. Request a fresh review.');
	if (conflicts.length && ctx.getNodeParameter('allowConflicts', index, false) !== true)
		return skip('conflicts', { conflicts });
	if (action === 'delete' && ctx.getNodeParameter('allowDelete', index, false) !== true)
		return skip('deleteNotEnabled');
	if (
		series &&
		(action === 'delete' || action === 'update') &&
		ctx.getNodeParameter('entireSeries', index, false) !== true
	)
		return skip('seriesNotEnabled');
	const url = stored?.url || calendar + digest(uid) + '.ics';
	if (ctx.getNodeParameter('dryRun', index, false) === true) {
		return {
			...base,
			url,
			reviewId,
			action,
			sequence: version,
			status: 'dryRun',
			dryRun: true,
			changesApplied: false,
			operation: 'applyInvitation',
			wouldAffect: action.endsWith('Occurrence') ? 'occurrence' : series ? 'entireSeries' : 'event',
		};
	}
	const condition: Record<string, string> = stored
		? { 'If-Match': stored.etag! }
		: { 'If-None-Match': '*' };
	const response = await davRequest.call(
		ctx,
		action === 'delete' ? 'DELETE' : 'PUT',
		url,
		decision.body,
		{ 'Content-Type': 'text/calendar; charset=utf-8', ...condition },
	);
	if (![200, 201, 204].includes(response.statusCode))
		throw new Error('Unexpected CalDAV write response. Recheck the calendar.');
	if (action === 'delete') {
		for (const [key, value] of Object.entries(state)) {
			if (
				/^invitation_[a-f0-9]{64}$/.test(key) &&
				Number((value as IDataObject)?.until) < Date.now()
			)
				delete state[key];
		}
		state[historyKey] = { sequence: version!, until: Date.now() + 366 * day };
	} else if (previous) delete state[historyKey];
	const result: IDataObject = {
		eventUid: uid,
		url,
		action,
		status: 'applied',
		applied: true,
		sequence: version,
		reviewId,
		operation: 'applyInvitation',
		success: true,
		etag: etagValue(response.headers.etag),
	};
	if (action !== 'delete' && ctx.getNodeParameter('returnFullEvent', index, false) === true) {
		try {
			const saved = await davRequest.call(ctx, 'GET', url, undefined, { Accept: 'text/calendar' });
			const record = eventRecord(saved.body, url, etagValue(saved.headers.etag), inv.fallback);
			if (record.uid !== uid) throw new Error('Unexpected event UID');
			return { ...record, ...result, etag: record.etag ?? result.etag };
		} catch {
			// The write already committed. Do not retry it after a failed readback.
			return { ...result, warning: 'WRITE_SUCCEEDED_READBACK_FAILED' };
		}
	}
	return result;
}
