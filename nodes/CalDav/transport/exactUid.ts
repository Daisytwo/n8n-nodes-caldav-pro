import type { IExecuteFunctions } from 'n8n-workflow';
import { XMLValidator } from 'fast-xml-parser';
import {
	absoluteUrl,
	davRequest,
	buildUidQueryReport,
	extractResponses,
	getFirstPropstat,
	parseICalEvent,
	xmlParser,
} from '../GenericFunctions';

// CalDAV text-match is a substring search. Never patch a near match.
export async function exactUid(ctx: IExecuteFunctions, calendar: string, uid: string) {
	const query = buildUidQueryReport(uid).replace('<d:getetag/>', '<d:getetag/><c:calendar-data/>');
	const { body } = await davRequest.call(ctx, 'REPORT', calendar, query, { Depth: '1' });
	if (XMLValidator.validate(body) !== true || !Object.hasOwn(xmlParser.parse(body), 'multistatus'))
		throw new Error('UID lookup failed');
	const found = new Set<string>();
	for (const row of extractResponses(body)) {
		const data = getFirstPropstat(row)?.prop?.['calendar-data'];
		if (!row.href) throw new Error('Missing resource URL');
		const url = absoluteUrl(row.href, calendar);
		if (!url.startsWith(calendar)) throw new Error('UID lookup returned a different calendar');
		const raw = data
			? typeof data === 'string'
				? data
				: data['#text']
			: (await davRequest.call(ctx, 'GET', url)).body;
		const parsed = parseICalEvent(raw, url);
		if (!parsed?.uid) throw new Error('UID lookup returned invalid data');
		if (parsed.uid === uid) found.add(url);
	}
	if (found.size > 1) throw new Error('Multiple events have the same UID');
	return [...found][0] as string | undefined;
}
