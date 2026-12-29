// Public entry point retained for smoke-test.js and existing consumers.
import type { IExecuteFunctions } from 'n8n-workflow';
import { XMLValidator } from './vendor';
import type { CalDavEvent } from './types';
import { calendarDiagnostic } from './CalendarDiagnostics';
import {
	type RequestCtx,
	absoluteUrl,
	canonicalUrl,
	SERVER_HREF,
	davRequest,
	getFirstPropstat,
	extractResponses,
	etagValue,
	isCutOff,
	xmlParser,
} from './transport/request';
import { expandCalendarObject } from './helpers/recurrence';
import { openCalendar } from './helpers/timezone';
export * from './types';
export * from './transport/request';
export * from './transport/discovery';
export * from './helpers/timezone';
export * from './helpers/builder';
export * from './helpers/recurrence';

export function escapeXml(value: string): string {
	return value
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&apos;');
}

/**
 * Request calendar data for exact UID comparisons during invitation review.
 * The original URL lookup needs only the href and ETag.
 */
export function buildUidQueryReport(uid: string, includeData = false): string {
	return `<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop>
    <d:getetag/>${includeData ? '<c:calendar-data/>' : ''}
  </d:prop>
  <c:filter>
    <c:comp-filter name="VCALENDAR">
      <c:comp-filter name="VEVENT">
        <c:prop-filter name="UID">
          <c:text-match collation="i;octet">${escapeXml(uid)}</c:text-match>
        </c:prop-filter>
      </c:comp-filter>
    </c:comp-filter>
  </c:filter>
</c:calendar-query>`;
}

/**
 * Find the resource URL of a single event.
 *
 * A UID is not a filename. Only events this node created live at
 * <calendar>/<uid>.ics — anything added from a calendar app is stored under a
 * name the server chose, so addressing it by UID used to 404.
 *
 * Order of preference:
 *   1. an explicit URL, as returned in the "url" field of every read operation
 *   2. a UID lookup via calendar-query, matched on the complete UID
 *   3. the historical <uid>.ics convention, so servers that reject the query
 *      still work for events this node wrote. The caller has to check the UID
 *      of whatever it finds there.
 */
export async function resolveEventUrl(
	this: RequestCtx,
	calendarUrl: string,
	uid: string,
	explicitUrl?: string,
	serverUrl?: string,
): Promise<string> {
	const explicit = (explicitUrl ?? '').trim();
	// A path belongs to the server of the calendar, which on iCloud is not the Server URL.
	if (explicit) return absoluteUrl(explicit, calendarUrl || serverUrl!, 'Event URL');

	const logger = (this as IExecuteFunctions).logger;
	const matches = new Map<string, string>();
	if (uid) {
		try {
			const { body } = await davRequest.call(
				this,
				'REPORT',
				calendarUrl,
				buildUidQueryReport(uid, true),
				{ Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' },
			);
			for (const row of extractResponses(body)) {
				// text-match is a substring search: asking for "meeting" also returns
				// "team-meeting". Compare the stored UID, and let no unrelated or
				// unreadable row decide the outcome for the event we want.
				try {
					if (!row.href) continue;
					const url = absoluteUrl(String(row.href), calendarUrl || serverUrl!, SERVER_HREF);
					const data = getFirstPropstat(row)?.prop?.['calendar-data'];
					const raw =
						(typeof data === 'string' ? data : data?.['#text']) ||
						(await davRequest.call(this, 'GET', url, undefined, { Accept: 'text/calendar' })).body;
					if (storedUid(raw) === uid) matches.set(canonicalUrl(url), url);
				} catch (e) {
					logger?.debug(`[CalDAV] skipped a UID lookup result: ${calendarDiagnostic(e).cause}`);
				}
			}
			if (!matches.size) logger?.debug('[CalDAV] UID not found by query; trying <uid>.ics');
		} catch (e) {
			logger?.debug(`[CalDAV] UID lookup failed: ${calendarDiagnostic(e).cause}; trying <uid>.ics`);
		}
		if (matches.size > 1)
			throw new Error('Multiple events have the same UID. Use the Event URL to select one.');
		if (matches.size) return [...matches.values()][0];
	}
	return `${calendarUrl}${encodeURIComponent(uid)}.ics`;
}

/** The UID of a stored event. Works even if its dates cannot be read. */
function storedUid(raw: string): string | undefined {
	const uid = openCalendar(raw).getFirstSubcomponent('vevent')?.getFirstPropertyValue('uid');
	return uid ? String(uid) : undefined;
}

/**
 * Drop the verbose `raw` payload. A recurring series repeats the same full
 * VCALENDAR on every expanded occurrence, which is pure noise for most
 * workflows and burns context when the node is used as an AI Agent tool.
 */
export function simplifyEvent(event: CalDavEvent): Omit<CalDavEvent, 'raw'> {
	const copy = { ...event };
	delete copy.raw;
	return copy;
}

/**
 * Build the REPORT request body for a calendar-query with an optional time-range.
 * timeMin/timeMax are ISO 8601 strings; converted to iCal UTC format YYYYMMDDTHHMMSSZ.
 */
export function buildTimeRangeReport(timeMin: string, timeMax: string): string {
	const toIcal = (iso: string) => {
		const d = new Date(iso);
		return (
			`${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}T` +
			`${String(d.getUTCHours()).padStart(2, '0')}${String(d.getUTCMinutes()).padStart(2, '0')}${String(d.getUTCSeconds()).padStart(2, '0')}Z`
		);
	};
	return `<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop>
    <d:getetag/>
    <c:calendar-data/>
  </d:prop>
  <c:filter>
    <c:comp-filter name="VCALENDAR">
      <c:comp-filter name="VEVENT">
        <c:time-range start="${toIcal(timeMin)}" end="${toIcal(timeMax)}"/>
      </c:comp-filter>
    </c:comp-filter>
  </c:filter>
</c:calendar-query>`;
}

/** Why a calendar object is missing or incomplete in a result. */
export type ObjectProblem =
	| 'INVALID_CALENDAR_OBJECT'
	| 'RECURRENCE_LIMIT_REACHED'
	| 'RESULT_INCOMPLETE';

/**
 * Parse a multistatus REPORT response into CalDavEvent records.
 *
 * Pass the queried window as rangeStart/rangeEnd to have recurring series
 * expanded into their individual occurrences; omit it to get series masters.
 *
 * With `onProblem`, an unreadable object is skipped and an endless series cut
 * off, and the caller is told about it. Without it, a strict call throws.
 */
export function parseCalendarQueryResponse(
	xml: string,
	calendarUrl: string,
	serverUrl: string,
	rangeStart?: Date,
	rangeEnd?: Date,
	localZone?: string,
	strict = false,
	onProblem?: (url: string, problem: ObjectProblem) => void,
): CalDavEvent[] {
	if (
		strict &&
		(XMLValidator.validate(xml) !== true || !Object.hasOwn(xmlParser.parse(xml), 'multistatus'))
	)
		throw new Error('Invalid calendar response');
	const events: CalDavEvent[] = [];
	const read = (r: any, url: string) => {
		const ps = getFirstPropstat(r);
		const prop = ps?.prop;
		if (!prop || (strict && ps.status && !/ 2\d\d/.test(ps.status))) {
			if (strict) throw new Error('Missing calendar properties');
			return;
		}
		const calData = prop['calendar-data'];
		const raw = typeof calData === 'string' ? calData : calData?.['#text'];
		if (!raw) {
			if (strict) throw new Error('Missing event data');
			return;
		}
		const records = expandCalendarObject(
			raw,
			url,
			etagValue(prop.getetag),
			rangeStart,
			rangeEnd,
			localZone,
			strict,
			onProblem && (() => onProblem(url, 'RECURRENCE_LIMIT_REACHED')),
		);
		if (strict && records.some((event) => !event.uid || !event.start || !event.end))
			throw new Error('Incomplete event');
		events.push(...records);
	};
	for (const r of extractResponses(xml)) {
		if (!r.href) {
			if (strict) throw new Error('Missing resource URL');
			continue;
		}
		const url = absoluteUrl(r.href, calendarUrl || serverUrl, SERVER_HREF);
		if (isCutOff(r)) {
			if (strict && !onProblem)
				throw new Error(
					'The server returned only part of the events. Choose a shorter period to get all of them.',
				);
			onProblem?.(url, 'RESULT_INCOMPLETE');
			continue;
		}
		if (!onProblem) {
			read(r, url);
			continue;
		}
		try {
			read(r, url);
		} catch {
			onProblem(url, 'INVALID_CALENDAR_OBJECT');
		}
	}
	return events;
}
