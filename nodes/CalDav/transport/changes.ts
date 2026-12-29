import { XMLValidator } from '../vendor';
import type { IPollFunctions, IDataObject } from 'n8n-workflow';
import {
	absoluteUrl,
	canonicalUrl,
	davRequest,
	escapeXml,
	etagValue,
	extractResponses,
	getFirstPropstat,
	openCalendar,
	parseICalEvent,
	pollBudget,
	resourceName,
	SERVER_HREF,
	simplifyEvent,
	xmlParser,
} from '../GenericFunctions';
import { httpStatus } from '../helpers/errors';

/** `refused` marks an event the server lists but that could not be read yet. */
type ObjectInfo = { etag: string; uid?: string; refused?: boolean };
export type Snapshot = { token?: string; entries: Record<string, ObjectInfo> };
type Member = { url: string; etag: string };
/** One line of a listing. Without an ETag, the resource is gone. */
type Row = { url: string; etag?: string };

const eventQuery = (properties: string) =>
	'<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/>' +
	properties +
	'</d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"/></c:comp-filter></c:filter></c:calendar-query>';
/** Only the UID of every event. Servers that cannot shorten an event send all of it. */
const UID_DATA =
	'<c:calendar-data><c:comp name="VCALENDAR"><c:comp name="VEVENT"><c:prop name="UID"/></c:comp></c:comp></c:calendar-data>';
const syncReport = (token: string) =>
	'<d:sync-collection xmlns:d="DAV:"><d:sync-token>' +
	escapeXml(token) +
	'</d:sync-token><d:sync-level>1</d:sync-level><d:prop><d:getetag/></d:prop></d:sync-collection>';

const text = (value: any): string => String(value?.['#text'] ?? value ?? '');
const calendarData = (row: any): string =>
	text(getFirstPropstat(row)?.prop?.['calendar-data']) || '';
/** Errors that say nothing about the request itself. The next poll tries again. */
const isTemporary = (error: unknown) =>
	!/^[45]\d\d$/.test(httpStatus(error)) ||
	['401', '429', '502', '503', '504'].includes(httpStatus(error));

async function report(ctx: IPollFunctions, calendar: string, body: string) {
	return davRequest.call(ctx, 'REPORT', calendar, body, { Depth: '1' });
}

function readRows(calendar: string, body: string): { rows: Row[]; truncated: boolean } {
	const rows: Row[] = [];
	const collection = canonicalUrl(calendar);
	let truncated = false;
	for (const row of extractResponses(body)) {
		if (!row.href) throw new Error('Incomplete collection listing');
		const url = absoluteUrl(text(row.href), calendar, SERVER_HREF);
		const status = text(row.status);
		if (canonicalUrl(url).replace(/\/*$/, '/') === collection) {
			// Too many changes for one answer. The new token continues after these.
			if (/ 507\b/.test(status)) truncated = true;
			else if (status && !/ 2\d\d/.test(status)) throw new Error('Incomplete sync report');
			continue;
		}
		if (!canonicalUrl(url).startsWith(collection)) throw new Error('Unexpected collection member');
		if (/ 404\b/.test(status)) {
			rows.push({ url });
			continue;
		}
		const part = getFirstPropstat(row);
		const etag = text(part?.prop?.getetag);
		if (!etag || (part.status && !/ 2\d\d/.test(part.status)))
			throw new Error('Missing ETag in sync response');
		rows.push({ url, etag });
	}
	return { rows, truncated };
}

/** The changes since a sync token, or everything without one. Undefined if not supported. */
async function readSync(
	ctx: IPollFunctions,
	calendar: string,
	since = '',
): Promise<{ rows: Row[]; token: string } | undefined> {
	const rows: Row[] = [];
	let token = since;
	for (let part = 0; part < 1000; part++) {
		const { body } = await report(ctx, calendar, syncReport(token));
		if (XMLValidator.validate(body) !== true) throw new Error('Invalid sync response');
		const next = text(xmlParser.parse(body).multistatus?.['sync-token']);
		if (!next) return undefined;
		const result = readRows(calendar, body);
		rows.push(...result.rows);
		if (!result.truncated) return { rows, token: next };
		// The server gets stuck in its own list. A plain one can still be complete.
		if (next === token) return undefined;
		token = next;
	}
	// The next poll goes on from here. The first one has to know everything, though,
	// or existing events would look new later.
	return since ? { rows, token } : undefined;
}

async function readEventRows(ctx: IPollFunctions, calendar: string) {
	const { body } = await report(ctx, calendar, eventQuery(''));
	if (XMLValidator.validate(body) !== true || !Object.hasOwn(xmlParser.parse(body), 'multistatus'))
		throw new Error('Invalid ETag listing');
	return readRows(calendar, body);
}

interface Listing {
	rows: Row[];
	token?: string;
	/** Whether the rows are changes to the previous snapshot rather than everything. */
	incremental: boolean;
}

async function readListing(
	ctx: IPollFunctions,
	calendar: string,
	previous?: Snapshot,
): Promise<Listing> {
	if (!previous || previous.token) {
		const sync = await readSync(ctx, calendar, previous?.token).catch((error) => {
			// Do not lose the old snapshot on network errors.
			if (isTemporary(error)) throw error;
			// A token can expire. Then everything has to be compared once.
			return previous?.token ? readListing(ctx, calendar) : undefined;
		});
		if (sync) return { incremental: !!previous, ...sync };
	}
	const { rows, truncated } = await readEventRows(ctx, calendar);
	if (truncated)
		throw new Error(
			'The server listed only part of this calendar. The missing events would look deleted, so nothing was compared.',
		);
	return { rows, incremental: false };
}

/**
 * The UID of every event in a calendar with a single request.
 *
 * The first poll only has to remember what exists. Reading thousands of events
 * in batches, or even one by one, takes longer than n8n lets a poll run.
 */
async function readUids(
	ctx: IPollFunctions,
	calendar: string,
): Promise<Map<string, string> | undefined> {
	const uids = new Map<string, string>();
	const response = await report(ctx, calendar, eventQuery(UID_DATA)).catch((error) => {
		if (isTemporary(error)) throw error;
		return undefined;
	});
	if (!response || XMLValidator.validate(response.body) !== true) return;
	for (const row of extractResponses(response.body)) {
		try {
			const event = openCalendar(calendarData(row)).getFirstSubcomponent('vevent');
			const uid = event?.getFirstPropertyValue('uid');
			if (uid) uids.set(canonicalUrl(absoluteUrl(text(row.href), calendar)), String(uid));
		} catch {
			// Read separately, which also tells whether it is an event at all.
		}
	}
	return uids;
}

const batchSize = 100;

// Use one REPORT per batch. A provider may omit individual members or
// not implement multiget at all. Only those missing bodies need a GET.
async function multiget(ctx: IPollFunctions, calendar: string, batch: Member[]) {
	const requested = new Map(batch.map(({ url }) => [canonicalUrl(url), url]));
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
	const result = await report(ctx, calendar, body).catch((error) => {
		// The listing has just worked, so any other HTTP error is about multiget
		// itself. Some servers answer an unsupported report with a plain 500.
		if (isTemporary(error)) throw error;
		return undefined;
	});
	if (result?.statusCode !== 207 || XMLValidator.validate(result.body) !== true) return bodies;
	for (const row of extractResponses(result.body)) {
		if (!row.href) continue;
		const url = requested.get(canonicalUrl(absoluteUrl(text(row.href), calendar)));
		const status = text(getFirstPropstat(row)?.status);
		if (!url || (status && !/ 200\b/.test(status))) continue;
		const raw = calendarData(row);
		if (raw) bodies.set(url, raw);
	}
	return bodies;
}

/**
 * Read events, or learn the status with which the server refuses one. After `until`
 * the remaining ones are left out.
 */
async function readBodies(
	ctx: IPollFunctions,
	calendar: string,
	members: Member[],
	until = Infinity,
) {
	const bodies = new Map<string, string>();
	const refused = new Map<string, string>();
	let supportsBatch = true;
	for (let offset = 0; offset < members.length; offset += batchSize) {
		if (offset && Date.now() >= until) break;
		const batch = members.slice(offset, offset + batchSize);
		if (supportsBatch && batch.length > 1) {
			const found = await multiget(ctx, calendar, batch);
			supportsBatch = found.size > 0;
			for (const [url, raw] of found) bodies.set(url, raw);
		}
		const missing = batch.filter(({ url }) => !bodies.has(url)).map(({ url }) => url);
		let failed = false;
		const read = async () => {
			while (missing.length && !failed) {
				const url = missing.shift()!;
				await davRequest.call(ctx, 'GET', url, undefined, { Accept: 'text/calendar' }).then(
					({ body }) => bodies.set(url, body),
					(error) => {
						const status = httpStatus(error);
						// A private or just deleted event must not hold back all the others.
						if (['403', '404', '410'].includes(status)) return refused.set(url, status);
						failed = true;
						throw error;
					},
				);
			}
		};
		await Promise.all(Array.from({ length: Math.min(5, missing.length) }, read));
	}
	return { bodies, refused };
}

const isTask = (raw: string) => !/BEGIN:VEVENT/i.test(raw) && /BEGIN:(VTODO|VJOURNAL)/i.test(raw);

/** Read an event for the output. Undefined if a workflow could not use it. */
function readEvent(ctx: IPollFunctions, raw: string, { url, etag }: Member) {
	const event = parseICalEvent(raw, url, etagValue(etag), ctx.getTimezone());
	return event?.uid && event.start && event.end ? simplifyEvent(event) : undefined;
}

export async function changes(
	ctx: IPollFunctions,
	calendar: string,
	previous?: Snapshot,
	emitExisting = false,
) {
	// Leave half of the time for the last batch. The next poll goes on with the rest,
	// where one that takes too long would start from the beginning every time.
	const until = Date.now() + (pollBudget(ctx) ?? Infinity) / 2;
	const { rows, token, incremental } = await readListing(ctx, calendar, previous);
	const old = previous?.entries ?? {};
	const entries: Record<string, ObjectInfo> = incremental ? { ...old } : {};
	const output: IDataObject[] = [];
	const spellings = new Map(Object.keys(old).map((url) => [canonicalUrl(url), url]));
	const pending = new Map<string, Member>();
	for (const row of rows) {
		const url = spellings.get(canonicalUrl(row.url)) ?? row.url;
		pending.delete(url);
		if (!row.etag) delete entries[url];
		// UID and ETag of an unchanged event are known already.
		else if (old[url]?.etag === row.etag && !old[url].refused) entries[url] = old[url];
		else pending.set(url, { url, etag: row.etag });
	}
	// A sync report lists only changes, so ask again for events refused earlier.
	for (const [url, { etag, refused }] of Object.entries(entries))
		if (refused && !pending.has(url)) pending.set(url, { url, etag });

	if (!previous && !emitExisting && pending.size) {
		const uids = await readUids(ctx, calendar);
		for (const { url, etag } of uids ? [...pending.values()] : []) {
			const uid = uids!.get(canonicalUrl(url));
			if (!uid) continue;
			entries[url] = { etag, uid };
			pending.delete(url);
		}
	}
	const members = [...pending.values()];
	const emit = !!previous || emitExisting;
	const { bodies, refused } = await readBodies(ctx, calendar, members, emit ? until : Infinity);
	for (const member of members) {
		const { url, etag } = member;
		const known = old[url];
		const raw = bodies.get(url);
		if (raw === undefined) {
			const status = refused.get(url);
			if (status && !known?.refused)
				ctx.logger?.warn?.(`Skipping calendar object refused with ${status}: ${resourceName(url)}`);
			// Keep its UID: only a later listing can tell that it is gone.
			entries[url] = { etag, uid: known?.uid, refused: true };
			continue;
		}
		if (isTask(raw)) {
			entries[url] = { etag };
			continue;
		}
		const event = readEvent(ctx, raw, member);
		if (!event) {
			// Remember that we saw this ETag. Keeping the last UID prevents a
			// spurious deletion while the server is holding an unreadable copy.
			entries[url] = { etag, uid: known?.uid };
			ctx.logger?.warn?.('Skipping invalid calendar object: ' + resourceName(url));
			continue;
		}
		entries[url] = { etag, uid: event.uid };
		if (emit)
			output.push({
				...(event as unknown as IDataObject),
				change: known?.uid ? 'updated' : 'created',
			});
	}
	for (const [url, info] of Object.entries(old)) {
		if (!entries[url]?.uid && info.uid)
			output.push({ change: 'deleted', url, uid: info.uid, etag: etagValue(info.etag) });
	}
	return { output, snapshot: { token, entries } };
}

/** A few existing events, to build a workflow with before anything has changed. New ones come last. */
export async function sampleEvents(
	ctx: IPollFunctions,
	calendar: string,
	count: number,
): Promise<IDataObject[]> {
	const members = (await readEventRows(ctx, calendar)).rows
		.filter((row): row is Member => !!row.etag)
		.slice(-count);
	const { bodies } = await readBodies(ctx, calendar, members);
	return members
		.map((member) => readEvent(ctx, bodies.get(member.url) ?? '', member))
		.filter((event) => event !== undefined) as unknown as IDataObject[];
}
