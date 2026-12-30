import { describe, expect, it } from 'vitest';
import { calDavServer, calendarFile, vevent, home, work } from './server';
import { parseICalEvent } from '../nodes/CalDav/GenericFunctions';
const source = work + 'original.ics';
const target = home + 'meeting.ics';
const file = (offset: string) =>
	calendarFile(
		[
			'BEGIN:VTIMEZONE',
			'TZID:Office',
			'BEGIN:STANDARD',
			'DTSTART:19700101T000000',
			'TZOFFSETFROM:' + offset,
			'TZOFFSETTO:' + offset,
			'END:STANDARD',
			'END:VTIMEZONE',
		].join('\r\n'),
		vevent(
			'meeting',
			'DTSTART;TZID=Office:20270324T100000',
			'DTEND;TZID=Office:20270324T110000',
			'SUMMARY:Offsite',
		),
	);
it('keeps the target when a second client changes the custom timezone while the move fails', async () => {
	const initial = file('+0300'),
		edited = file('+0200');
	const times = [initial, edited].map(
		(raw) => parseICalEvent(raw, target, undefined, 'UTC')?.start,
	);
	expect(times).toEqual(['2027-03-24T07:00:00.000Z', '2027-03-24T08:00:00.000Z']);
	const dav = calDavServer({
		files: { [source]: initial },
		answer: ({ method, url, body }, files) => {
			if (method === 'MOVE') return { statusCode: 405 };
			if (method === 'PUT' && url === target) {
				files.set(target, { body, etag: '"v1"' });
				return { statusCode: 201 };
			}
			if (method === 'DELETE' && url === source) {
				files.set(target, { body: edited, etag: '"v2"' });
				files.set(source, { body: initial, etag: '"source-v2"' });
				return { statusCode: 412 };
			}
		},
	});
	await expect(
		dav.run('move', { eventUrl: source, targetCalendar: home, requireEtag: true }),
	).rejects.toThrow();
	expect(dav.read(source)).toBe(initial);
	expect(dav.read(target)).toBe(edited);
});
const floating = (zone: string) =>
	calendarFile(
		'X-WR-TIMEZONE:' + zone,
		vevent('meeting', 'DTSTART:20270324T100000', 'DTEND:20270324T110000', 'SUMMARY:Offsite'),
	);
it.each([
	[
		'custom VTIMEZONE',
		file('+0300'),
		file('+0200'),
		'2027-03-24T07:00:00.000Z',
		'2027-03-24T08:00:00.000Z',
	],
	[
		'X-WR-TIMEZONE',
		floating('Europe/Berlin'),
		floating('Europe/London'),
		'2027-03-24T09:00:00.000Z',
		'2027-03-24T10:00:00.000Z',
	],
])(
	'imports a change affecting only the %s and skips the next identical import',
	async (_, first, second, oldTime, newTime) => {
		const dav = calDavServer({ zone: 'Europe/Berlin' });
		const run = (ics: string) => dav.run('import', { ics, duplicateHandling: 'update' });
		const read = async () => (await dav.run('get', { uid: 'meeting' }))[0].start;
		await run(first);
		expect(await read()).toBe(oldTime);
		const [update] = await run(second);
		expect({
			reported: update.start,
			updated: update.updated,
			stored: await read(),
		}).toEqual({ reported: newTime, updated: true, stored: newTime });
		const [again] = await run(second);
		expect(again.unchanged).toBe(true);
		expect(dav.changes().map((req) => req.method)).toEqual(['PUT', 'PUT']);
	},
);
it('does not rewrite a UTC event when only an unused calendar zone changes', async () => {
	const dav = calDavServer();
	const ics = (zone: string) =>
		floating(zone).replace('T100000', 'T100000Z').replace('T110000', 'T110000Z');
	await dav.run('import', { ics: ics('Europe/Berlin') });
	const [result] = await dav.run('import', {
		ics: ics('Europe/London'),
		duplicateHandling: 'update',
	});
	expect(result.unchanged).toBe(true);
	expect(dav.changes()).toHaveLength(1);
});
it('does not write changes to an unused custom time zone', async () => {
	const dav = calDavServer();
	const ics = (offset: string) => file(offset).replaceAll(';TZID=Office', '');
	await dav.run('import', { ics: ics('+0300') });
	const [result] = await dav.run('import', { ics: ics('+0200'), duplicateHandling: 'update' });
	expect(result.unchanged).toBe(true);
	expect(dav.changes()).toHaveLength(1);
});
describe('a server that stores the zone differently', () => {
	// Such a server does not name the version of a file, because it is not the one that was sent.
	const reformat = (ics: string) =>
		ics
			.replace('BEGIN:STANDARD', 'TZURL:http://tz.example.test/Office\r\nBEGIN:STANDARD')
			.replace('END:STANDARD', 'TZNAME:OFF\r\nEND:STANDARD')
			.replace(/X-WR-TIMEZONE:.*\r\n/, '');
	const reformatting = (files = {}, more?: (request: any) => any) =>
		calDavServer({
			files,
			answer: (request, stored) => {
				const answer = more?.(request);
				if (answer || request.method !== 'PUT') return answer;
				const version = `"v${stored.size}-${request.body.length}"`;
				stored.set(request.url, { body: reformat(request.body), etag: version });
				return { statusCode: 201 };
			},
		});
	it('gets no second copy if a move fails', async () => {
		const dav = reformatting({ [source]: file('+0300') }, ({ method, url }) =>
			method === 'MOVE'
				? { statusCode: 405 }
				: method === 'DELETE' && url === source
					? { statusCode: 403 }
					: undefined,
		);
		await expect(dav.run('move', { eventUrl: source, targetCalendar: home })).rejects.toThrow(
			'nothing has changed',
		);
		expect(dav.urls()).toEqual([source]);
	});
	it.each([
		['a custom zone', file('+0300')],
		['the zone of the calendar', floating('Europe/Berlin')],
	])('is not written to again by the same import with %s', async (_, ics) => {
		const dav = reformatting();
		for (const _ of [1, 2, 3]) await dav.run('import', { ics, duplicateHandling: 'update' });
		expect(dav.changes()).toHaveLength(1);
	});
});
