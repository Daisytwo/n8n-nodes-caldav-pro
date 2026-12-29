import { describe, expect, it } from 'vitest';
import {
	buildICalEvent,
	expandCalendarObject,
	hasExplicitOffset,
	parseICalEvent,
	workflowDate,
} from '../nodes/CalDav/GenericFunctions';
import { ICAL } from '../nodes/CalDav/vendor';
import { calDavServer, calendarFile, event, home, in2027, oneHour, vevent, work } from './server';
import { HOST_ZONES, line, withTZ } from './helpers';

const file = work + 'a.ics';
const berlin = 'Europe/Berlin';
const read = (ics: string, zone = berlin) => parseICalEvent(ics, '', undefined, zone)!;

describe('dates in node fields', () => {
	const iso = (value: string) => workflowDate(value, berlin).toISOString();
	it.each([
		['2027-05-04T14:00:00', '2027-05-04T12:00:00.000Z'],
		['2027-05-04 14:00', '2027-05-04T12:00:00.000Z'],
		['2027-05-04', '2027-05-03T22:00:00.000Z'],
		['2027-05-04T14:00:00Z', '2027-05-04T14:00:00.000Z'],
		['2027-05-04T14:00:00.250+0200', '2027-05-04T12:00:00.250Z'],
		['2027-05-04T14:00-05', '2027-05-04T19:00:00.000Z'],
		['2027-05-04T24:00', '2027-05-04T22:00:00.000Z'],
		['2027-5-4 9:05', '2027-05-04T07:05:00.000Z'],
		['2027/05/04 14:00 UTC', '2027-05-04T14:00:00.000Z'],
		['Tue May 04 2027 14:00:00 GMT+0200 (CEST)', '2027-05-04T12:00:00.000Z'],
		['Tue, 04 May 2027 14:00:00 +0200', '2027-05-04T12:00:00.000Z'],
		['Tue, 04 May 2027 14:00:00 GMT', '2027-05-04T14:00:00.000Z'],
	])('reads %s', (written, instant) => {
		for (const host of HOST_ZONES) withTZ(host, () => expect(iso(written)).toBe(instant));
	});
	// Date.parse reads the first ones as 5 April and moves the others to another day.
	it.each([
		'04.05.2027 14:00',
		'04/05/2027',
		'4 May 2027 14:00',
		'2027-05/04',
		'2027-04-31',
		'2027-02-29T10:00:00Z',
		'2027-13-01',
		'2027-05-04T25:00',
		'2027-05-04T14:60',
		'2027-05-04T14:00+25:00',
		'20270504',
		'tomorrow',
		'',
	])('refuses %o', async (written) => {
		expect(workflowDate(written, berlin).getTime()).toBeNaN();
		const dav = calDavServer();
		const fields = { summary: 'x', start: written, end: '2028-01-01' };
		await expect(dav.run('create', fields)).rejects.toThrow(/Invalid ISO 8601 date|required/);
		expect(dav.requests).toEqual([]);
	});
	it('knows whether an offset was given', () => {
		expect(['2027-05-04T14:00Z', '2027-05-04T14:00+02:00'].every(hasExplicitOffset)).toBe(true);
		expect(['2027-05-04T14:00', '2027-05-04'].some(hasExplicitOffset)).toBe(false);
	});
	it('reads a window in the zone chosen for availability', async () => {
		const busy = event('b', 'DTSTART:20270715T130000Z', 'DTEND:20270715T140000Z');
		const dav = calDavServer({ files: { [file]: busy } });
		const check = (slotTimezone: string) =>
			dav.run('check', {
				resource: 'availability',
				timeMin: '2027-07-15T09:00:00',
				timeMax: '2027-07-15T10:00:00',
				slotTimezone,
			});
		expect(await check('America/New_York')).toMatchObject([
			{ startLocal: '2027-07-15T09:00:00-04:00', available: false },
		]);
		expect((await check(berlin))[0].available).toBe(true);
	});
});

describe('times without a zone', () => {
	const floating = event('f', 'DTSTART:20270707T090000', 'DTEND:20270707T100000');
	it('mean the workflow zone, wherever n8n runs', () => {
		for (const host of HOST_ZONES)
			withTZ(host, () => {
				expect(read(floating)).toMatchObject({
					start: '2027-07-07T07:00:00.000Z',
					startLocal: '2027-07-07T09:00:00+02:00',
				});
				expect(read(floating, 'Asia/Tokyo').start).toBe('2027-07-07T00:00:00.000Z');
			});
	});
	it('mean the zone of the calendar if it names one', () => {
		const ics = floating.replace('VERSION', 'X-WR-TIMEZONE:Asia/Tokyo\r\nVERSION');
		expect(read(ics).start).toBe('2027-07-07T00:00:00.000Z');
	});
	it.each(['UTC', berlin])('stay without one in a series when written back in %s', async (zone) => {
		const lines = ['DTSTART:20270707T090000', 'DTEND:20270707T100000'];
		const ics = event('f', ...lines, 'RRULE:FREQ=DAILY;COUNT=3');
		const dav = calDavServer({ files: { [file]: ics }, zone });
		const [, second] = await dav.run('getAll', in2027);
		await dav.run('delete', { eventUrl: file, recurrenceId: second.recurrenceId });
		expect(line(dav.read(file)!, 'EXDATE')).toBe('EXDATE:20270708T090000');
		expect(await dav.run('getAll', in2027)).toHaveLength(2);
	});
});

describe('the hour that occurs twice in autumn', () => {
	it('is the first one', () => {
		const ics = event(
			'a',
			'DTSTART;TZID=Europe/Berlin:20271031T023000',
			'DTEND;TZID=Europe/Berlin:20271031T033000',
		);
		expect(read(ics)).toMatchObject({
			start: '2027-10-31T00:30:00.000Z',
			end: '2027-10-31T02:30:00.000Z',
		});
	});
	it.each([
		['2027-10-31T02:30:00+02:00', 'DTSTART;TZID=Europe/Berlin:20271031T023000'],
		['2027-10-31T02:30:00+01:00', 'DTSTART:20271031T013000Z'],
	])('is stored so that %s keeps its meaning', (start, expected) => {
		const input = { uid: 'a', summary: 'x', start, end: '2027-10-31T04:00:00+01:00' };
		const ics = buildICalEvent({ ...input, timezone: berlin });
		expect(line(ics, 'DTSTART')).toBe(expected);
		expect(read(ics).start).toBe(new Date(start).toISOString());
	});
	it('reads a time that spring skips with the offset before the change', () => {
		expect(workflowDate('2027-03-28T02:30:00', berlin).toISOString()).toBe(
			'2027-03-28T01:30:00.000Z',
		);
	});
});

describe('the VTIMEZONE of a new event', () => {
	const build = (timezone: string, extra = {}) =>
		buildICalEvent({
			uid: 'z',
			summary: 'x',
			start: '2027-01-15T12:00:00',
			end: '2027-01-15T13:00:00',
			timezone,
			...extra,
		});
	// Calendar apps read these definitions, so ical.js has to get the right times from them alone.
	it.each([
		'Europe/Berlin',
		'America/New_York',
		'Australia/Lord_Howe',
		'America/Santiago',
		'Africa/Casablanca',
		'Asia/Kolkata',
		'Pacific/Auckland',
	])('describes %s for the next ten years', (tzid) => {
		const ics = build(tzid, { rrule: 'FREQ=WEEKLY' });
		const definition = new ICAL.Component(ICAL.parse(ics)).getFirstSubcomponent('vtimezone')!;
		const zone = new ICAL.Timezone(definition);
		for (let day = Date.UTC(2027, 0, 15, 12); day < Date.UTC(2037, 0, 1); day += 7 * 86400000) {
			const time = ICAL.Time.fromJSDate(new Date(day), true);
			time.zone = zone;
			const wall = new Date(day).toISOString().slice(0, 19);
			expect([wall, time.toJSDate()]).toEqual([wall, workflowDate(wall, tzid)]);
		}
	});
	it('comes first and only once per zone', () => {
		const ics = build(berlin);
		expect(ics.match(/BEGIN:VTIMEZONE/g)).toHaveLength(1);
		expect(ics.indexOf('BEGIN:VTIMEZONE')).toBeLessThan(ics.indexOf('BEGIN:VEVENT'));
		expect(ics).toContain('TZID:Europe/Berlin');
	});
	it('is left out for UTC and whole days', () => {
		expect(build('UTC')).toContain('DTSTART:20270115T120000Z');
		expect(build('UTC')).not.toContain('VTIMEZONE');
		expect(build(berlin, { allDay: true })).not.toContain('VTIMEZONE');
	});
	it('is added on a change, but never replaces the one that is there', async () => {
		const own = 'BEGIN:VTIMEZONE\r\nTZID:Europe/Berlin\r\nX-OWN:1\r\nEND:VTIMEZONE';
		const dav = calDavServer({
			files: {
				[file]: event('without', ...oneHour),
				[work + 'b.ics']: calendarFile(own, vevent('with', ...oneHour)),
			},
		});
		for (const eventUrl of [file, work + 'b.ics'])
			await dav.run('update', { eventUrl, summary: 'New' });
		expect(dav.read(file)).toContain('BEGIN:DAYLIGHT');
		expect(dav.read(work + 'b.ics')).toContain('X-OWN:1');
		expect(dav.read(work + 'b.ics')!.match(/BEGIN:VTIMEZONE/g)).toHaveLength(1);
	});
});

it('gives the same result in every zone of the host', async () => {
	const files = {
		[file]: event('a', ...oneHour, 'RRULE:FREQ=WEEKLY;UNTIL=20270407T080000Z'),
		[work + 'b.ics']: event('b', 'DTSTART:20270325T090000', 'DURATION:PT1H'),
		[home + 'c.ics']: event('c', 'DTSTART;VALUE=DATE:20270326'),
	};
	const previous = process.env.TZ;
	const results: any[][] = [];
	for (const host of HOST_ZONES) {
		process.env.TZ = host;
		results.push(await calDavServer({ files }).run('getAll', { ...in2027, calendar: '__ALL__' }));
	}
	if (previous === undefined) delete process.env.TZ;
	else process.env.TZ = previous;
	expect(results[0].map(({ start }) => start)).toEqual([
		'2027-03-24T09:00:00.000Z',
		'2027-03-25T08:00:00.000Z',
		'2027-03-26',
		'2027-03-31T08:00:00.000Z',
		'2027-04-07T08:00:00.000Z',
	]);
	for (const result of results) expect(result).toEqual(results[0]);
});

it('never reads a time that names an unknown zone in the zone of the host', () => {
	const ics = event('u', 'DTSTART;TZID=Office:20270707T090000');
	for (const host of HOST_ZONES)
		withTZ(host, () =>
			expect(
				expandCalendarObject(ics, '', '', new Date('2027-07-07'), new Date('2027-07-08'), berlin),
			).toMatchObject([{ start: '2027-07-07T07:00:00.000Z' }]),
		);
});
