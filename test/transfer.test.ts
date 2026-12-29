import { describe, expect, it } from 'vitest';
import { calDavServer, calendarFile, event, home, oneHour, vevent, work } from './server';

const source = work + 'a.ics';
const meeting = event(
	'meeting',
	...oneHour,
	'ORGANIZER:mailto:me@example.org',
	'ATTENDEE;PARTSTAT=ACCEPTED:mailto:anna@example.org',
);
const series = event('series', ...oneHour, 'RRULE:FREQ=WEEKLY;COUNT=3', 'SUMMARY:Team');
const second = '2027-03-31T08:00:00.000Z';
const target = { eventUrl: source, targetCalendar: home };
const moveFails = (statusCode: number) => (request: { method: string }) =>
	request.method === 'MOVE' ? { statusCode } : undefined;

describe('moving an event', () => {
	it('lets the server move it, so that no meeting is cancelled', async () => {
		const dav = calDavServer({ files: { [source]: meeting } });
		const [item] = await dav.run('move', target);
		expect(item).toMatchObject({
			moved: true,
			uid: 'meeting',
			oldUrl: source,
			newUrl: home + 'meeting.ics',
		});
		expect(dav.changes()).toMatchObject([
			{
				method: 'MOVE',
				url: source,
				headers: {
					Destination: home + 'meeting.ics',
					Overwrite: 'F',
					'If-Match': '"1"',
					'Schedule-Reply': 'F',
				},
			},
		]);
		expect(dav.urls()).toEqual([home + 'meeting.ics']);
		// Answers of the attendees and everything else stay exactly as they were.
		expect(dav.read(home + 'meeting.ics')).toBe(meeting);
	});
	it.each([400, 403, 405, 409, 500, 501, 502])(
		'copies and deletes without notifying anybody if MOVE fails with %i',
		async (status) => {
			const dav = calDavServer({ files: { [source]: meeting }, answer: moveFails(status) });
			expect((await dav.run('move', target))[0].moved).toBe(true);
			expect(dav.changes().map(({ method, url }) => [method, url])).toEqual([
				['MOVE', source],
				['PUT', home + 'meeting.ics'],
				['DELETE', source],
			]);
			for (const { headers } of dav.changes()) expect(headers['Schedule-Reply']).toBe('F');
			expect(dav.urls()).toEqual([home + 'meeting.ics']);
		},
	);
	it('takes the copy back if the source calendar refuses to delete', async () => {
		const dav = calDavServer({
			files: { [source]: meeting },
			answer: ({ method, url }) =>
				method === 'MOVE' || (method === 'DELETE' && url === source)
					? { statusCode: 403 }
					: undefined,
		});
		await expect(dav.run('move', target)).rejects.toThrow('nothing has changed');
		expect(dav.urls()).toEqual([source]);
	});
	it.each([500, 504])('names both places if a deletion ends with %i', async (statusCode) => {
		const dav = calDavServer({
			files: { [source]: meeting },
			answer: ({ method }) =>
				method === 'MOVE' ? { statusCode: 405 } : method === 'DELETE' ? { statusCode } : undefined,
		});
		// The server can have deleted the event before it failed, so the copy stays.
		await expect(dav.run('move', target)).rejects.toThrow(
			`Target copy exists at ${home}meeting.ics; verify whether the source still exists at ${source}`,
		);
		expect(dav.urls()).toContain(home + 'meeting.ics');
	});
	it('stops if the target calendar already has this event', async () => {
		const files = { [source]: meeting, [home + 'other-name.ics']: meeting };
		const dav = calDavServer({ files });
		await expect(dav.run('move', target)).rejects.toThrow('already contains this event');
		expect(dav.changes()).toEqual([]);
	});
	it.each([
		[
			'the destination exists',
			{ [home + 'meeting.ics']: event('x', ...oneHour) },
			'already exists',
		],
		['the event was changed', {}, 'modified by someone else'],
	])('explains a refused condition when %s', async (_name, files, message) => {
		const dav = calDavServer({
			files: { [source]: meeting, ...files },
			answer: moveFails(412),
		});
		await expect(dav.run('move', target)).rejects.toThrow(message);
		expect(dav.read(source)).toBe(meeting);
	});
	it('overwrites nothing if the server has moved the event but reports an error', async () => {
		const dav = calDavServer({
			files: { [source]: meeting },
			answer: ({ method }, files) => {
				if (method !== 'MOVE') return;
				files.set(home + 'meeting.ics', files.get(source)!);
				files.delete(source);
				return { statusCode: 500 };
			},
		});
		await expect(dav.run('move', target)).rejects.toThrow('No event was overwritten');
		expect(dav.urls()).toEqual([home + 'meeting.ics']);
		expect(dav.read(home + 'meeting.ics')).toBe(meeting);
	});
	it('passes other errors on instead of copying', async () => {
		const dav = calDavServer({ files: { [source]: meeting }, answer: moveFails(503) });
		await expect(dav.run('move', target)).rejects.toMatchObject({ httpCode: '503' });
		expect(dav.changes()).toHaveLength(1);
	});
	it('recognizes the same calendar in another spelling', async () => {
		const calendar = 'https://dav.example.org/cal/a%40b/';
		const dav = calDavServer({ files: { [calendar + 'a.ics']: meeting } });
		await expect(
			dav.run('move', {
				calendar,
				eventUrl: calendar + 'a.ics',
				targetCalendar: 'https://dav.example.org/cal/a@b',
			}),
		).rejects.toThrow('identical');
	});
	it('moves a series only on request and then with all of its dates', async () => {
		const files = { [source]: series };
		await expect(calDavServer({ files }).run('move', target)).rejects.toThrow('every occurrence');
		const dav = calDavServer({ files });
		await dav.run('move', { ...target, entireSeries: true });
		expect(dav.read(home + 'series.ics')).toBe(series);
	});
});

describe('one date of a series', () => {
	it('moves as an event of its own and is cancelled in the series', async () => {
		const dav = calDavServer({ files: { [source]: series } });
		const [item] = await dav.run('move', { ...target, recurrenceId: second });
		expect(item).toMatchObject({ moved: true, sourceUid: 'series', sourceRecurrenceId: second });
		expect(item.uid).not.toBe('series');
		expect(dav.changes().map(({ method }) => method)).toEqual(['PUT', 'PUT']);
		for (const { headers } of dav.changes()) expect(headers['Schedule-Reply']).toBe('F');
		expect(dav.read(source)).toContain('EXDATE;TZID=Europe/Berlin:20270331T100000');
		const [copy] = await dav.run('get', { calendar: home, eventUrl: item.newUrl });
		expect(copy).toMatchObject({ summary: 'Team', start: second });
		expect(copy.rrule).toBeUndefined();
	});
	it('takes its own changes along when duplicated', async () => {
		const changed = calendarFile(
			vevent('series', ...oneHour, 'RRULE:FREQ=WEEKLY;COUNT=3', 'SUMMARY:Team'),
			vevent(
				'series',
				'RECURRENCE-ID:20270331T080000Z',
				'DTSTART:20270331T120000Z',
				'DTEND:20270331T130000Z',
				'SUMMARY:Special',
			),
		);
		const dav = calDavServer({ files: { [source]: changed } });
		const [item] = await dav.run('duplicate', { ...target, recurrenceId: second });
		expect(item.duplicated).toBe(true);
		expect(dav.read(source)).toBe(changed);
		expect(await dav.run('get', { calendar: home, eventUrl: item.newUrl })).toMatchObject([
			{ summary: 'Special', start: '2027-03-31T12:00:00.000Z' },
		]);
		expect(dav.changes()[0].headers['Schedule-Reply']).toBe('F');
	});
	it('gives an invitation to a single date a life of its own', async () => {
		const single = event('series', 'RECURRENCE-ID:20270331T080000Z', ...oneHour);
		const dav = calDavServer({ files: { [source]: single } });
		const [item] = await dav.run('duplicate', target);
		expect(dav.read(item.newUrl)).not.toContain('RECURRENCE-ID');
	});
});

it('previews a move without a request that changes something', async () => {
	const dav = calDavServer({ files: { [source]: series } });
	const [item] = await dav.run('move', { ...target, recurrenceId: second, dryRun: true });
	expect(item).toMatchObject({
		dryRun: true,
		action: 'move',
		wouldAffect: 'occurrence',
		oldUrl: source,
		event: { summary: 'Team', start: second },
	});
	expect(dav.changes()).toEqual([]);
});
