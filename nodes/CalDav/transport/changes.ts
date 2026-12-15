import { XMLValidator } from 'fast-xml-parser';
import type { IPollFunctions, IDataObject } from 'n8n-workflow';
import {
	absoluteUrl,
	davRequest,
	escapeXml,
	extractResponses,
	getFirstPropstat,
	parseICalEvent,
	resourceName,
	simplifyEvent,
	xmlParser,
} from '../GenericFunctions';

/** `refused` marks an event the server lists but does not let us read. */
type ObjectInfo = { etag: string; uid?: string; refused?: boolean };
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
const batchSize = 100;
type Member = { url: string; etag: string };

// Use one REPORT per batch. A provider may omit individual members or
// not implement multiget at all. Only those missing bodies need a GET.
async function multiget(ctx: IPollFunctions, calendar: string, batch: Member[]) {
	const requested = new Set(batch.map((item) => item.url));
	const hrefs = batch
		.map(({ url }) => {
			const u = new URL(url);
			return '<d:href>' + escapeXml(u.pathname + u.search) + '</d:href>';
		})
		.join('');
	const body =
		'<c:calendar-multiget xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">' +
		'<d:prop><d:getetag/><c:calendar-data/></d:prop>' +
		hrefs +
		'</c:calendar-multiget>';
	const bodies = new Map<string, string>();
	try {
		const result = await davRequest.call(ctx, 'REPORT', calendar, body, { Depth: '1' });
		if (result.statusCode !== 207 || XMLValidator.validate(result.body) !== true) return;
		for (const row of extractResponses(result.body)) {
			if (!row.href) continue;
			const url = absoluteUrl(row.href, calendar);
			if (!requested.has(url)) continue;
			const part = getFirstPropstat(row);
			if (part?.status && !/ 200\b/.test(part.status)) continue;
			const data = part?.prop?.['calendar-data'];
			const raw = typeof data === 'string' ? data : data?.['#text'];
			if (raw) bodies.set(url, raw);
		}
		return bodies;
	} catch (error) {
		// The listing has just worked, so any other HTTP error is about multiget
		// itself. Some servers answer an unsupported report with a plain 500.
		const status = String(error.httpCode);
		if (!/^[45]\d\d$/.test(status) || ['401', '429', '502', '503', '504'].includes(status))
			throw error;
		return;
	}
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
	const pending: Member[] = [];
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
		if (old[url]?.etag === etag && !old[url].refused) {
			entries[url] = old[url];
			continue;
		}
		pending.push({ url, etag });
	}
	if (incremental) {
		// A sync report lists only changes, so ask again for events refused earlier.
		const listed = new Set(pending.map(({ url }) => url));
		for (const [url, { etag, refused }] of Object.entries(entries))
			if (refused && !listed.has(url)) pending.push({ url, etag });
	}
	let supportsBatch = true;
	for (let offset = 0; offset < pending.length; offset += batchSize) {
		const batch = pending.slice(offset, offset + batchSize);
		const bodies =
			supportsBatch && batch.length > 1 ? await multiget(ctx, calendar, batch) : undefined;
		if (!bodies?.size) supportsBatch = false;
		for (const { url, etag } of batch) {
			let raw = bodies?.get(url);
			try {
				raw ??= (await davRequest.call(ctx, 'GET', url, undefined, { Accept: 'text/calendar' }))
					.body;
			} catch (error) {
				// A private or just deleted event must not hold back all the others.
				// Keep its UID: only a later listing can tell that it is gone.
				if (!['403', '404', '410'].includes(error.httpCode)) throw error;
				if (!old[url]?.refused)
					ctx.logger?.warn?.(
						'Skipping calendar object refused with ' + error.httpCode + ': ' + resourceName(url),
					);
				entries[url] = { etag, uid: old[url]?.uid, refused: true };
				continue;
			}
			if (!/BEGIN:VEVENT/i.test(raw) && /BEGIN:(VTODO|VJOURNAL)/i.test(raw)) {
				entries[url] = { etag };
				continue;
			}
			const event = parseICalEvent(raw, url, etag, ctx.getTimezone());
			if (!event?.uid || !event.start || !event.end) {
				// Remember that we saw this ETag. Keeping the last UID prevents a
				// spurious deletion while the server is holding an unreadable copy.
				entries[url] = { etag, uid: old[url]?.uid };
				ctx.logger?.warn?.('Skipping invalid calendar object: ' + resourceName(url));
				continue;
			}
			entries[url] = { etag, uid: event.uid };
			if (previous || emitExisting)
				output.push({ ...simplifyEvent(event), change: old[url]?.uid ? 'updated' : 'created' });
		}
	}
	for (const [url, info] of Object.entries(old)) {
		if (!entries[url]?.uid && info.uid)
			output.push({ change: 'deleted', url, uid: info.uid, etag: info.etag });
	}
	return { output, snapshot: { token, entries } };
}
