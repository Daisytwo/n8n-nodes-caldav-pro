// Public entry point retained for smoke-test.js and existing consumers.
import type { IExecuteFunctions } from 'n8n-workflow';
import { XMLValidator } from 'fast-xml-parser';
import type { CalDavEvent } from './types';
import {
	type RequestCtx,
	absoluteUrl,
	SERVER_HREF,
	davRequest,
	getFirstPropstat,
	extractResponses,
	etagValue,
	xmlParser,
} from './transport/request';
import { expandCalendarObject } from './helpers/recurrence';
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
 *   2. a UID lookup via calendar-query
 *   3. the historical <uid>.ics convention, so servers that reject the query
 *      still work for events this node wrote
 */
export async function resolveEventUrl(
	this: RequestCtx,
	calendarUrl: string,
	uid: string,
	explicitUrl?: string,
	serverUrl?: string,
): Promise<string> {
	const explicit = (explicitUrl ?? '').trim();
	if (explicit) return absoluteUrl(explicit, serverUrl || calendarUrl, 'Event URL');

	const logger = (this as IExecuteFunctions).logger;
	if (uid) {
		try {
			const resp = await davRequest.call(this, 'REPORT', calendarUrl, buildUidQueryReport(uid), {
				Depth: '1',
				'Content-Type': 'application/xml; charset=utf-8',
			});
			const hrefs = extractResponses(resp.body)
				.map((r) => r.href)
				.filter(Boolean)
				.map(String);
			if (hrefs.length > 1) {
				logger?.debug(`[CalDAV] UID ${uid} matched ${hrefs.length} resources; using the first`);
			}
			if (hrefs.length) return absoluteUrl(hrefs[0], serverUrl || calendarUrl, SERVER_HREF);
			logger?.debug(`[CalDAV] UID ${uid} not found by query; falling back to <uid>.ics`);
		} catch (e) {
			logger?.debug(`[CalDAV] UID lookup failed (${(e as Error).message}); falling back`);
		}
	}
	return `${calendarUrl}${encodeURIComponent(uid)}.ics`;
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

/**
 * Parse a multistatus REPORT response into CalDavEvent records.
 *
 * Pass the queried window as rangeStart/rangeEnd to have recurring series
 * expanded into their individual occurrences; omit it to get series masters.
 */
export function parseCalendarQueryResponse(
	xml: string,
	calendarUrl: string,
	serverUrl: string,
	rangeStart?: Date,
	rangeEnd?: Date,
	localZone?: string,
	strict = false,
	onInvalid?: (url: string) => void,
): CalDavEvent[] {
	if (
		strict &&
		(XMLValidator.validate(xml) !== true || !Object.hasOwn(xmlParser.parse(xml), 'multistatus'))
	)
		throw new Error('Invalid calendar response');
	const responses = extractResponses(xml);
	const events: CalDavEvent[] = [];
	for (const r of responses) {
		const href = r.href;
		if (!href) {
			if (strict) throw new Error('Missing resource URL');
			continue;
		}
		const url = absoluteUrl(href, serverUrl || calendarUrl, SERVER_HREF);
		try {
			const ps = getFirstPropstat(r);
			const prop = ps?.prop;
			if (!prop || (strict && ps.status && !/ 2\d\d/.test(ps.status))) {
				if (strict) throw new Error('Missing calendar properties');
				continue;
			}
			const calData = prop['calendar-data'];
			const raw = typeof calData === 'string' ? calData : calData?.['#text'];
			if (!raw) {
				if (strict) throw new Error('Missing event data');
				continue;
			}
			const etag = etagValue(prop.getetag);
			const records = expandCalendarObject(raw, url, etag, rangeStart, rangeEnd, localZone, strict);
			if (strict && records.some((event) => !event.uid || !event.start || !event.end))
				throw new Error('Incomplete event');
			events.push(...records);
		} catch (error) {
			if (!onInvalid) throw error;
			onInvalid(url);
		}
	}
	return events;
}
