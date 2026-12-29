import { describe, expect, it } from 'vitest';
import { expandCalendarObject, parseICalEvent } from '../nodes/CalDav/GenericFunctions';
import { calDavServer, calendarFile, event, home, in2027, oneHour, vevent, work } from './server';
import { HOST_ZONES, withTZ } from './helpers';

const file = work + 'a.ics';
/** The local start of every date between two days, read as the node would. */
function dates(ics: string, from: string, to: string, zone = 'Europe/Berlin') {
	return expandCalendarObject(ics, '', '', new Date(from), new Date(to), zone, true).map(
		({ startLocal }) => startLocal,
	);
}
const summer2027 = (ics: string) => dates(ics, '2027-06-01', '2027-08-01');
const wednesdays = ['DTSTART;TZID=Europe/Berlin:20270602T100000', 'DURATION:PT1H'];
const at10 = (...days: string[]) => days.map((day) => `2027-${day}T10:00:00+02:00`);

describe('the end of a series', () => {
	// No VTIMEZONE here. Without one, ical.js once compared UTC and local time.
	it.each([
		['the last date in UTC', 'UNTIL=20270616T080000Z'],
		['the last date as a day', 'UNTIL=20270616'],
		['the last date without a zone', 'UNTIL=20270616T100000'],
		['a number of dates', 'COUNT=3'],
	])('includes %s', (_name, end) => {
		const ics = event('s', ...wednesdays, `RRULE:FREQ=WEEKLY;${end}`);
		for (const host of HOST_ZONES)
			withTZ(host, () => expect(summer2027(ics)).toEqual(at10('06-02', '06-09', '06-16')));
	});
	it('keeps the first date if the rule ends before it', () => {
		const ics = event('s', ...wednesdays, 'RRULE:FREQ=WEEKLY;UNTIL=20270101T000000Z');
		expect(summer2027(ics)).toEqual(at10('06-02'));
	});
	it('applies to all-day events in every zone', () => {
		const ics = event('s', 'DTSTART;VALUE=DATE:20270602', 'RRULE:FREQ=DAILY;UNTIL=20270604');
		for (const zone of HOST_ZONES)
			expect(dates(ics, '2027-06-01', '2027-08-01', zone)).toEqual([
				'2027-06-02',
				'2027-06-03',
				'2027-06-04',
			]);
	});
});

describe('exceptions of a series', () => {
	const daily = (...lines: string[]) =>
		event('s', ...wednesdays, 'RRULE:FREQ=DAILY;COUNT=5', ...lines);
	it.each([
		['local time', ['EXDATE;TZID=Europe/Berlin:20270604T100000']],
		['UTC', ['EXDATE:20270604T080000Z']],
		['a day', ['EXDATE;VALUE=DATE:20270604']],
		['another zone', ['EXDATE;TZID=Asia/Tokyo:20270604T170000']],
		['a repeated entry', ['EXDATE:20270604T080000Z', 'EXDATE:20270604T080000Z']],
	])('are cancelled in %s', (_name, lines) => {
		expect(summer2027(daily(...lines))).toEqual(at10('06-02', '06-03', '06-05', '06-06'));
	});
	it('stay cancelled next to an entry that matches no date', () => {
		const lines = ['EXDATE:20270603T010000Z', 'EXDATE:20270604T080000Z', 'EXDATE:20270606T080000Z'];
		expect(summer2027(daily(...lines))).toEqual(at10('06-02', '06-03', '06-05'));
	});
	it.each(['RECURRENCE-ID:20270604T080000Z', 'RECURRENCE-ID;TZID=Europe/Berlin:20270604T100000'])(
		'replace their date with %s',
		(id) => {
			const ics = calendarFile(
				vevent('s', ...wednesdays, 'RRULE:FREQ=DAILY;COUNT=3'),
				vevent('s', id, 'DTSTART:20270710T080000Z', 'SUMMARY:Moved'),
			);
			expect(summer2027(ics)).toEqual(at10('06-02', '06-03', '07-10'));
		},
	);
});

describe('additional dates', () => {
	it('are listed together with the first one and only once', () => {
		const rdate = 'RDATE:20270610T080000Z';
		expect(summer2027(event('s', ...wednesdays, rdate, rdate))).toEqual(at10('06-02', '06-10'));
	});
	it('do not repeat a date of the rule', () => {
		const lines = ['RRULE:FREQ=DAILY;COUNT=2', 'RDATE:20270603T080000Z,20270610T080000Z'];
		expect(summer2027(event('s', ...wednesdays, ...lines))).toEqual(
			at10('06-02', '06-03', '06-10'),
		);
	});
});

it('changes and cancels an additional date that is given in another zone', async () => {
	// 5:00 in New York is 11:00 in Berlin.
	const rdate = 'RDATE;TZID=America/New_York:20270610T050000';
	const dav = calDavServer({ files: { [file]: event('s', ...wednesdays, rdate) } });
	const day = { timeMin: '2027-06-10', timeMax: '2027-06-11', returnAll: true };
	const [found] = await dav.run('getAll', day);
	expect(found.startLocal).toBe('2027-06-10T11:00:00+02:00');
	const date = { eventUrl: file, recurrenceId: found.recurrenceId };
	await dav.run('update', { ...date, summary: 'Workshop' });
	const { startLocal, endLocal } = found;
	expect(await dav.run('getAll', day)).toMatchObject([
		{ summary: 'Workshop', startLocal, endLocal },
	]);
	await dav.run('delete', date);
	expect(await dav.run('getAll', day)).toEqual([]);
});

describe('an additional date with a length of its own', () => {
	const first = ['DTSTART;TZID=Europe/Berlin:20270501T110000', 'SUMMARY:Team'];
	const end = 'DTEND;TZID=Europe/Berlin:20270501T120000';
	const day = { timeMin: '2027-05-08', timeMax: '2027-05-09', returnAll: true };
	const check = { resource: 'availability', timeMin: '2027-05-08T12:30:00' };
	const forms = [
		'RDATE;VALUE=PERIOD:20270508T090000Z/20270508T120000Z',
		'RDATE;VALUE=PERIOD:20270508T090000Z/PT3H',
		'RDATE;VALUE=PERIOD;TZID=America/New_York:20270508T050000/20270508T080000',
		'RDATE;VALUE=PERIOD:20270508T110000/PT3H',
		'RDATE:20270605T090000Z\r\nRDATE;VALUE=PERIOD:20270507T090000Z/PT1H,20270508T090000Z/PT3H',
	];
	it.each(forms)('takes as long as it says: %s', async (rdate) => {
		const dav = calDavServer({ files: { [file]: event('s', ...first, end, rdate) } });
		expect(await dav.run('getAll', day)).toMatchObject([
			{ startLocal: '2027-05-08T11:00:00+02:00', endLocal: '2027-05-08T14:00:00+02:00' },
		]);
		for (const [timeMax, available] of [
			['2027-05-08T13:00:00', false],
			['2027-05-08T15:00:00', false],
		])
			expect((await dav.run('check', { ...check, timeMax }))[0].available).toBe(available);
		const later = { timeMin: '2027-05-08T14:00:00', timeMax: '2027-05-08T15:00:00' };
		expect((await dav.run('check', { ...check, ...later }))[0].available).toBe(true);
	});
	it.each([[end], ['DURATION:PT1H'], []])(
		'keeps its length if only its title changes, next to %s',
		async (...length) => {
			for (const rdate of forms) {
				const dav = calDavServer({ files: { [file]: event('s', ...first, ...length, rdate) } });
				await dav.run('update', {
					eventUrl: file,
					recurrenceId: '2027-05-08T09:00:00Z',
					summary: 'Workshop',
				});
				expect(await dav.run('getAll', day)).toMatchObject([
					{ summary: 'Workshop', endLocal: '2027-05-08T14:00:00+02:00' },
				]);
				// One date has either an end or a duration.
				const [, changed] = dav.read(file)!.split('BEGIN:VEVENT').slice(1);
				expect(changed).not.toContain('DURATION');
			}
		},
	);
	it('is found days after it began', async () => {
		const rule = 'RRULE:FREQ=WEEKLY;COUNT=2';
		const rdate = 'RDATE;VALUE=PERIOD:20270520T090000Z/P5D';
		const dav = calDavServer({ files: { [file]: event('s', ...first, end, rule, rdate) } });
		const range = { timeMin: '2027-05-24T10:00:00Z', timeMax: '2027-05-24T11:00:00Z' };
		expect((await dav.run('check', { ...check, ...range }))[0].conflicts).toMatchObject([
			{ startLocal: '2027-05-20T11:00:00+02:00', endLocal: '2027-05-25T11:00:00+02:00' },
		]);
	});
	it('counts days by the calendar and hours exactly', () => {
		const ends = (length: string) =>
			expandCalendarObject(
				event(
					's',
					...first,
					end,
					`RDATE;VALUE=PERIOD;TZID=Europe/Berlin:20271030T200000/${length}`,
				),
				'',
				'',
				new Date('2027-10-30'),
				new Date('2027-11-01'),
				'UTC',
				true,
			).map(({ endLocal }) => endLocal);
		expect(ends('P1D')).toEqual(['2027-10-31T20:00:00+01:00']);
		expect(ends('PT24H')).toEqual(['2027-10-31T19:00:00+01:00']);
	});
	it('takes its length along when it moves', async () => {
		const dav = calDavServer({ files: { [file]: event('s', ...first, end, forms[1]) } });
		const [{ newUrl }] = await dav.run('move', {
			eventUrl: file,
			recurrenceId: '2027-05-08T09:00:00Z',
			targetCalendar: home,
		});
		expect((await dav.run('get', { calendar: home, eventUrl: newUrl }))[0]).toMatchObject({
			start: '2027-05-08T09:00:00.000Z',
			end: '2027-05-08T12:00:00.000Z',
		});
		expect(await dav.run('getAll', day)).toEqual([]);
	});
});

describe('the length of a date', () => {
	const night = 'DTSTART;TZID=Europe/Berlin:20270326T220000';
	const ends = (...lines: string[]) =>
		expandCalendarObject(
			event('s', night, ...lines, 'RRULE:FREQ=DAILY;COUNT=2'),
			'',
			'',
			new Date('2027-03-20'),
			new Date('2027-04-01'),
			'Europe/Berlin',
		).map(({ endLocal }) => endLocal);
	// Clocks go forward in the night of the second date.
	it('is exact with DTEND', () => {
		expect(ends('DTEND;TZID=Europe/Berlin:20270327T060000')).toEqual([
			'2027-03-27T06:00:00+01:00',
			'2027-03-28T07:00:00+02:00',
		]);
	});
	it('is exact with a duration in hours and nominal with one in days', () => {
		expect(ends('DURATION:PT8H')[1]).toBe('2027-03-28T07:00:00+02:00');
		expect(ends('DURATION:P1D')[1]).toBe('2027-03-28T22:00:00+02:00');
	});
});

describe('long series', () => {
	const hourly = (count: string) =>
		event('s', 'DTSTART:20270101T000000Z', `RRULE:FREQ=HOURLY${count}`, 'SUMMARY:Hour');
	const year = { ...in2027, timeMax: '2029-01-01' };
	it.each([
		['20200106T080000', 'HOURLY', 24 * 7],
		['20150105T080000', 'DAILY', 7],
		['20150105T080000', 'DAILY;INTERVAL=2', 4],
		['19990104T080000', 'WEEKLY;BYDAY=MO,TH', 2],
		['20260101T000000', 'MINUTELY;INTERVAL=30', 2 * 24 * 7],
	])('that began in %s and repeat %s have all dates of a week', (start, rule, count) => {
		const ics = event('s', `DTSTART;TZID=Europe/Berlin:${start}`, `RRULE:FREQ=${rule}`);
		expect(dates(ics, '2027-06-06T22:00:00Z', '2027-06-13T22:00:00Z')).toHaveLength(count);
	});
	it('are complete up to 10000 dates', async () => {
		const dav = calDavServer({ files: { [file]: hourly(';COUNT=10000') } });
		const items = await dav.run('getAll', year);
		expect(items).toHaveLength(10000);
		expect(items[0].calendarReport).toBeUndefined();
	});
	it('are cut off after that, which the result says', async () => {
		const dav = calDavServer({ files: { [file]: hourly(';COUNT=10001') } });
		const [result] = await dav.run('getAll', { ...year, aggregate: true });
		expect(result.events).toHaveLength(10000);
		expect(result).toMatchObject({
			complete: false,
			warnings: [{ code: 'RECURRENCE_LIMIT_REACHED', url: file }],
		});
		expect(dav.warnings).toContain('Too many dates in one series, later ones are missing: a.ics');
	});
	it('never look like free time', async () => {
		const dav = calDavServer({ files: { [file]: hourly('') } });
		await expect(dav.run('check', { ...year, resource: 'availability' })).rejects.toThrow('limit');
		await expect(dav.run('getAll', { ...year, calendarError: 'stop' })).rejects.toThrow('limit');
	});
});

describe('an invitation to single dates of a series', () => {
	const single = event(
		's',
		'RECURRENCE-ID:20270331T080000Z',
		'DTSTART:20270331T080000Z',
		'DTEND:20270331T090000Z',
		'SUMMARY:Guest',
		'ORGANIZER:mailto:boss@example.org',
		'ATTENDEE:mailto:me@example.org',
	);
	const slot = '2027-03-31T08:00:00.000Z';
	const open = () => calDavServer({ files: { [file]: single } });
	it('is found and shown', async () => {
		expect(await open().run('getAll', in2027)).toMatchObject([
			{ summary: 'Guest', start: slot, recurrenceId: slot },
		]);
		expect(await open().run('get', { uid: 's' })).toMatchObject([{ summary: 'Guest' }]);
		expect(parseICalEvent(single, '')?.start).toBe(slot);
	});
	it('can be changed, answered and exported', async () => {
		const dav = open();
		await dav.run('update', { eventUrl: file, summary: 'New' });
		await dav.run('respond', {
			eventUrl: file,
			attendeeEmail: 'me@example.org',
			response: 'DECLINED',
		});
		expect(dav.read(file)).toContain('SUMMARY:New');
		expect(dav.read(file)).toContain('PARTSTAT=DECLINED');
		expect((await dav.run('export', { eventUrl: file }))[0].ics).toBe(dav.read(file));
	});
	it.each([{}, { recurrenceId: slot }])('can be deleted with %o', async (scope) => {
		const dav = open();
		expect((await dav.run('delete', { eventUrl: file, ...scope }))[0].deleted).toBe(true);
		expect(dav.urls()).toEqual([]);
	});
});

it('shows the date that will be deleted with its own changes', async () => {
	const ics = calendarFile(
		vevent('s', ...oneHour, 'RRULE:FREQ=WEEKLY;COUNT=4', 'SUMMARY:Team'),
		vevent(
			's',
			'RECURRENCE-ID;TZID=Europe/Berlin:20270331T100000',
			'DTSTART;TZID=Europe/Berlin:20270331T130000',
			'DTEND;TZID=Europe/Berlin:20270331T140000',
			'SUMMARY:Special',
		),
	);
	const dav = calDavServer({ files: { [file]: ics } });
	const options = { eventUrl: file, recurrenceId: '2027-03-31T08:00:00.000Z' };
	expect(await dav.run('delete', { ...options, dryRun: true })).toMatchObject([
		{ event: { summary: 'Special', startLocal: '2027-03-31T13:00:00+02:00' } },
	]);
	expect(dav.changes()).toEqual([]);
	await dav.run('delete', options);
	expect(
		(await dav.run('getAll', in2027)).map(({ startLocal }) => startLocal.slice(0, 16)),
	).toEqual(['2027-03-24T10:00', '2027-04-07T10:00', '2027-04-14T10:00']);
});
