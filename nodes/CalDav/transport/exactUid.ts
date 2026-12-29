import type { IExecuteFunctions } from 'n8n-workflow';
import { XMLValidator } from '../vendor';
import {
	absoluteUrl,
	canonicalUrl,
	davRequest,
	buildUidQueryReport,
	extractResponses,
	getFirstPropstat,
	isInCalendar,
	parseICalEvent,
	xmlParser,
} from '../GenericFunctions';

/** The addresses of all events with this UID in a calendar. */
export async function findUid(ctx: IExecuteFunctions, calendar: string, uid: string) {
	const query = buildUidQueryReport(uid, true);
	const { body } = await davRequest.call(ctx, 'REPORT', calendar, query, { Depth: '1' });
	if (XMLValidator.validate(body) !== true || !Object.hasOwn(xmlParser.parse(body), 'multistatus'))
		throw new Error('UID lookup failed');
	const found = new Map<string, string>();
	for (const row of extractResponses(body)) {
		const data = getFirstPropstat(row)?.prop?.['calendar-data'];
		if (!row.href) throw new Error('Missing resource URL');
		const url = absoluteUrl(row.href, calendar);
		if (!isInCalendar(url, calendar)) throw new Error('UID lookup returned a different calendar');
		const raw = data
			? typeof data === 'string'
				? data
				: data['#text']
			: (await davRequest.call(ctx, 'GET', url)).body;
		const parsed = parseICalEvent(raw, url);
		if (!parsed?.uid) throw new Error('UID lookup returned invalid data');
		// CalDAV text-match is a substring search. Never patch a near match.
		if (parsed.uid === uid) found.set(canonicalUrl(url), url);
	}
	return [...found.values()];
}

export async function exactUid(
	ctx: IExecuteFunctions,
	calendar: string,
	uid: string,
): Promise<string | undefined> {
	const found = await findUid(ctx, calendar, uid);
	if (found.length > 1) throw new Error('Multiple events have the same UID');
	return found[0];
}
