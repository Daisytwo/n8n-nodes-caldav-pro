import { XMLValidator } from 'fast-xml-parser';
import type { IPollFunctions, IDataObject } from 'n8n-workflow';
import {
	absoluteUrl,
	davRequest,
	escapeXml,
	extractResponses,
	getFirstPropstat,
	parseICalEvent,
	simplifyEvent,
	xmlParser,
} from '../GenericFunctions';

type ObjectInfo = { etag: string; uid?: string };
export type Snapshot = { token?: string; entries: Record<string, ObjectInfo> };
const listing =
	'<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"/></c:comp-filter></c:filter></c:calendar-query>';
const sync = (token: string) =>
	'<d:sync-collection xmlns:d="DAV:"><d:sync-token>' +
	escapeXml(token) +
	'</d:sync-token><d:sync-level>1</d:sync-level><d:prop><d:getetag/></d:prop></d:sync-collection>';

async function fetchReport(ctx: IPollFunctions, url: string, previous?: Snapshot) {
	const report = async (body: string) => davRequest.call(ctx, 'REPORT', url, body, { Depth: '1' });
	if (!previous || previous.token) {
		try {
			const { body } = await report(sync(previous?.token ?? ''));
			if (XMLValidator.validate(body) !== true) throw new Error('Invalid sync response');
			const token = xmlParser.parse(body).multistatus?.['sync-token'];
			if (typeof token === 'string' && token) return { body, token, incremental: !!previous };
		} catch (err) {
			// Invalidated sync tokens require a full rescan. Do not lose the old snapshot on network errors.
			if (!['400', '403', '405', '409', '501'].includes(err.httpCode)) throw err;
			if (previous?.token && ['403', '409'].includes(err.httpCode)) return fetchReport(ctx, url);
		}
	}
	const { body } = await report(listing);
	if (XMLValidator.validate(body) !== true || !Object.hasOwn(xmlParser.parse(body), 'multistatus'))
		throw new Error('Invalid ETag listing');
	return { body, token: undefined, incremental: false };
}
export async function changes(
	ctx: IPollFunctions,
	calendar: string,
	previous?: Snapshot,
	emitExisting = false,
) {
	const { body, token, incremental } = await fetchReport(ctx, calendar, previous);
	const old = previous?.entries ?? {};
	const entries: Record<string, ObjectInfo> = incremental ? { ...old } : {};
	const output: IDataObject[] = [];
	for (const row of extractResponses(body)) {
		if (!row.href) throw new Error('Incomplete collection listing');
		const url = absoluteUrl(row.href, calendar);
		if (!url.startsWith(calendar)) throw new Error('Unexpected collection member');
		if (url === calendar) {
			if (row.status && !/ 2\d\d/.test(row.status)) throw new Error('Incomplete sync report');
			continue;
		}
		if (incremental && / 404\b/.test(row.status)) {
			delete entries[url];
			continue;
		}
		const prop = getFirstPropstat(row);
		const etag = prop?.prop?.getetag;
		if (!etag || (prop.status && !/ 2\d\d/.test(prop.status)))
			throw new Error('Missing ETag in sync response');
		if (old[url]?.etag === etag) {
			entries[url] = old[url];
			continue;
		}
		const response = await davRequest.call(ctx, 'GET', url, undefined, { Accept: 'text/calendar' });
		if (!/BEGIN:VEVENT/i.test(response.body) && /BEGIN:(VTODO|VJOURNAL)/i.test(response.body)) {
			entries[url] = { etag };
			continue;
		}
		const event = parseICalEvent(response.body, url, etag, ctx.getTimezone());
		if (!event?.uid) throw new Error('Invalid calendar object during sync');
		entries[url] = { etag, uid: event.uid };
		if (previous || emitExisting)
			output.push({ ...simplifyEvent(event), change: old[url]?.uid ? 'updated' : 'created' });
	}
	for (const [url, info] of Object.entries(old)) {
		if (!entries[url]?.uid && info.uid)
			output.push({ change: 'deleted', url, uid: info.uid, etag: info.etag });
	}
	return { output, snapshot: { token, entries } };
}
