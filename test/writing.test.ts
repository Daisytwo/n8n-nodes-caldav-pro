import { describe, expect, it } from 'vitest';
import { buildICalEvent } from '../nodes/CalDav/GenericFunctions';
import { calDavServer, event, home, oneHour, work, type ServerOptions } from './server';
import { line, lines, veventLines } from './helpers';

const file = work + 'a.ics';
const stored = event(
	'a',
	...oneHour,
	'SUMMARY:Old',
	'SEQUENCE:4',
	'ATTENDEE;PARTSTAT=ACCEPTED;CN=Anna:mailto:anna@example.org',
	'BEGIN:VALARM',
	'ACTION:DISPLAY',
	'TRIGGER:-PT15M',
	'ACKNOWLEDGED:20270101T000000Z',
	'END:VALARM',
);
const open = (options: ServerOptions = {}) =>
	calDavServer({ files: { [file]: stored }, ...options });
const add = (additionalFields: Record<string, unknown>) => ({ eventUrl: file, additionalFields });
const times = { start: '2027-05-04T14:00:00', end: '2027-05-04T15:00:00' };

describe('an update', () => {
	it.each([
		['nothing', {}],
		['the same title', { summary: 'Old' }],
		['the same times', { start: '2027-03-24T10:00:00', end: '2027-03-24T10:00:00Z' }],
		[
			'the same reminder',
			add({ reminders: { reminder: [{ minutesBefore: 15, action: 'DISPLAY' }] } }),
		],
		['the same attendee', add({ attendees: { attendee: [{ email: 'Anna@example.org' }] } })],
	])('that changes %s writes nothing', async (_name, parameters) => {
		const dav = open();
		expect(await dav.run('update', { eventUrl: file, ...parameters })).toMatchObject([
			{ uid: 'a', updated: false, unchanged: true },
		]);
		expect(dav.changes()).toEqual([]);
	});
	it('says in a preview that nothing would change', async () => {
		const [item] = await open().run('update', { eventUrl: file, summary: 'Old', dryRun: true });
		expect(item).toMatchObject({ action: 'none', changesApplied: false });
	});
	it('does not ask about the series if nothing changes', async () => {
		const series = event('s', ...oneHour, 'RRULE:FREQ=DAILY;COUNT=2', 'SUMMARY:Old');
		const dav = calDavServer({ files: { [file]: series } });
		expect((await dav.run('update', { eventUrl: file, summary: 'Old' }))[0].unchanged).toBe(true);
		await expect(dav.run('update', { eventUrl: file, summary: 'New' })).rejects.toThrow('series');
	});
	it('keeps the answers of attendees who stay', async () => {
		const dav = open();
		const attendee = [{ email: 'anna@example.org' }, { email: 'ben@example.org', name: 'Ben' }];
		await dav.run('update', add({ attendees: { attendee } }));
		expect(lines(dav.read(file)!, 'ATTENDEE')).toEqual([
			'ATTENDEE;PARTSTAT=ACCEPTED;CN=Anna:mailto:anna@example.org',
			'ATTENDEE;CN=Ben;RSVP=TRUE:mailto:ben@example.org',
		]);
	});
	it.each([{}, { attendee: [] }])('clears an added but empty list, given as %o', async (empty) => {
		const dav = open();
		await dav.run('update', add({ attendees: empty, reminders: {} }));
		expect(dav.read(file)).not.toMatch(/ATTENDEE|VALARM/);
	});
	it('ignores an empty list in workflows made before that', async () => {
		const dav = open({ version: 2 });
		const [item] = await dav.run('update', add({ attendees: {}, reminders: {} }));
		expect(item.unchanged).toBe(true);
	});
});

describe('the fields of an event', () => {
	it('store categories, status and whether it blocks time', async () => {
		const dav = calDavServer();
		const [created] = await dav.run('create', {
			summary: 'Fair',
			...times,
			additionalFields: {
				categories: 'Work, Customer ,',
				status: 'TENTATIVE',
				transparency: 'TRANSPARENT',
				uid: 'fair',
			},
			returnFullEvent: true,
		});
		expect(created).toMatchObject({
			categories: ['Work', 'Customer'],
			status: 'TENTATIVE',
			transparency: 'TRANSPARENT',
		});
		const window = { timeMin: times.start, timeMax: times.end };
		const check = async () =>
			(await dav.run('check', { resource: 'availability', ...window }))[0].available;
		expect(await check()).toBe(true);
		const change = (fields: Record<string, string>) =>
			dav.run('update', { eventUrl: created.url, additionalFields: fields });
		await change({ transparency: 'OPAQUE', categories: '' });
		expect(await check()).toBe(false);
		expect(dav.read(created.url)).not.toContain('CATEGORIES');
		await change({ status: 'CANCELLED' });
		expect(await check()).toBe(true);
	});
	it('return the organizer and the answer of every attendee', async () => {
		const ics = event(
			'm',
			...oneHour,
			'ORGANIZER;CN=Chef:mailto:boss@example.org',
			'ATTENDEE;PARTSTAT=DECLINED;ROLE=OPT-PARTICIPANT;CN=Anna:mailto:anna@example.org',
			'ATTENDEE;SCHEDULE-STATUS=5.1:mailto:ben@example.org',
		);
		expect(await calDavServer({ files: { [file]: ics } }).run('get', { uid: 'm' })).toMatchObject([
			{
				organizer: { email: 'boss@example.org', name: 'Chef' },
				attendees: ['anna@example.org', 'ben@example.org'],
				attendeeDetails: [
					{ email: 'anna@example.org', response: 'DECLINED', role: 'OPT-PARTICIPANT' },
					{ email: 'ben@example.org', response: 'NEEDS-ACTION', scheduleStatus: '5.1' },
				],
			},
		]);
	});
	it.each([
		['-PT15M', '', 15],
		['PT9H', '', -540],
		['PT0S', '', 0],
		['-PT5M', ';RELATED=END', -55],
		['20270324T083000Z', ';VALUE=DATE-TIME', 30],
	])('read a reminder at %s%s', async (trigger, parameters, minutesBefore) => {
		const alarm = ['BEGIN:VALARM', `TRIGGER${parameters}:${trigger}`, 'END:VALARM'];
		const dav = calDavServer({ files: { [file]: event('r', ...oneHour, ...alarm) } });
		expect((await dav.run('get', { uid: 'r' }))[0].reminders).toEqual([
			{ minutesBefore, action: 'DISPLAY' },
		]);
	});
	it('write a reminder after the start', async () => {
		const dav = calDavServer();
		const reminder = [{ minutesBefore: -540, action: 'DISPLAY' }];
		const [{ url }] = await dav.run('create', {
			summary: 'Birthday',
			start: '2027-05-04',
			end: '2027-05-04',
			additionalFields: { allDay: true, reminders: { reminder } },
		});
		expect(dav.read(url)).toContain('TRIGGER:PT9H');
		expect((await dav.run('get', { eventUrl: url }))[0].reminders).toEqual(reminder);
	});
});

describe('the recurrence rule', () => {
	const rule = (rrule: string, extra = {}) =>
		line(
			buildICalEvent({
				uid: 'r',
				summary: 'x',
				...times,
				timezone: 'Europe/Berlin',
				rrule,
				...extra,
			}),
			'RRULE',
		);
	it.each([
		['freq=weekly; count=3', 'RRULE:FREQ=WEEKLY;COUNT=3'],
		['RRULE:FREQ=DAILY;UNTIL=2027-05-30', 'RRULE:FREQ=DAILY;UNTIL=20270530T215959Z'],
		['FREQ=DAILY;UNTIL=20270530T140000Z', 'RRULE:FREQ=DAILY;UNTIL=20270530T140000Z'],
		['FREQ=DAILY;UNTIL=20270530T140000', 'RRULE:FREQ=DAILY;UNTIL=20270530T120000Z'],
	])('stores %s as RFC 5545 demands', (written, expected) => {
		expect(rule(written)).toBe(expected);
	});
	it('ends an all-day series on a day', () => {
		const allDay = { start: '2027-05-04', end: '2027-05-04', allDay: true };
		expect(rule('FREQ=DAILY;UNTIL=20270530T140000Z', allDay)).toBe(
			'RRULE:FREQ=DAILY;UNTIL=20270530',
		);
	});
	it.each([
		['weekly', 'not a valid part'],
		['INTERVAL=2', 'FREQ is missing'],
		['FREQ=DAILY;COUNT=0', 'COUNT must be a positive number'],
		['FREQ=DAILY;COUNT=3;COUNT=4', 'given twice'],
		['FREQ=DAILY;COUNT=3;UNTIL=20270530', 'either COUNT or UNTIL'],
		['FREQ=DAILY;UNTIL=30.05.2027', 'not a valid date'],
		['FREQ=DAILY;UNTIL=20270101', 'before the start'],
		['FREQ=DAILY;EVERY=2', 'not a valid part'],
	])('refuses %s', (written, message) => {
		expect(() => rule(written)).toThrow(message);
	});
	it('stays valid when a series becomes all-day', async () => {
		const series = event('s', ...oneHour, 'RRULE:FREQ=DAILY;UNTIL=20270327T090000Z');
		const dav = calDavServer({ files: { [file]: series } });
		await dav.run('update', {
			eventUrl: file,
			entireSeries: true,
			start: '2027-03-24',
			end: '2027-03-24',
			additionalFields: { allDay: true },
		});
		expect(line(dav.read(file)!, 'RRULE')).toBe('RRULE:FREQ=DAILY;UNTIL=20270327');
	});
});

describe('Event URL', () => {
	const other = home + 'b.ics';
	const files = { [file]: stored, [other]: event('b', ...oneHour, 'SUMMARY:Old') };
	const operations = ['get', 'export', 'update', 'delete', 'move', 'duplicate', 'respond'];
	it.each(operations)('has to be in the selected calendar for %s', async (operation) => {
		const dav = calDavServer({ files });
		await expect(
			dav.run(operation, { eventUrl: other, summary: 'New', targetCalendar: work }),
		).rejects.toThrow('different calendar');
		expect(dav.requests).toEqual([]);
	});
	it.each(['cal/work/sub/a.ics', 'cal/work/../home/b.ics', 'cal/workshop/a.ics'])(
		'is not fooled by %s',
		async (path) => {
			const eventUrl = 'https://dav.example.org/' + path;
			await expect(calDavServer({ files }).run('delete', { eventUrl })).rejects.toThrow(
				/different calendar|points to a calendar/,
			);
		},
	);
	it('can still lead to another visible calendar in older workflows', async () => {
		const dav = calDavServer({ files, version: 2 });
		await dav.run('delete', { eventUrl: other });
		expect(dav.urls()).toEqual([file]);
	});
	it('never leads to a hidden calendar', async () => {
		const credentials = { calendarBlockList: 'Home' };
		const dav = calDavServer({ files, version: 2, credentials });
		await expect(dav.run('delete', { eventUrl: other })).rejects.toThrow('credential hides');
		expect(dav.changes()).toEqual([]);
	});
	it('has to name the same event as Event UID', async () => {
		const both = { eventUrl: file, uid: 'b' };
		const dav = calDavServer({ files });
		await expect(dav.run('delete', both)).rejects.toThrow('Stored UID does not match');
		expect(dav.changes()).toEqual([]);
		const old = calDavServer({ files, version: 2 });
		expect((await old.run('delete', both))[0].deleted).toBe(true);
	});
});

describe('Require Strong ETag', () => {
	const weak = (etag?: string): ServerOptions => ({
		answer: ({ method }) => {
			const headers: Record<string, string> = etag ? { etag } : {};
			return method === 'GET' ? { statusCode: 200, headers, body: stored } : undefined;
		},
	});
	it.each([undefined, 'W/"1"'])('stops before writing with ETag %s', async (etag) => {
		for (const operation of ['update', 'delete', 'move', 'respond']) {
			const dav = open(weak(etag));
			const options = { eventUrl: file, summary: 'New', targetCalendar: home, requireEtag: true };
			await expect(dav.run(operation, options)).rejects.toThrow('Nothing was written');
			expect(dav.changes()).toEqual([]);
		}
	});
	it('is off by default', async () => {
		const dav = open(weak());
		expect((await dav.run('update', { eventUrl: file, summary: 'New' }))[0].updated).toBe(true);
	});
});

it('does not touch properties that no field describes', async () => {
	const ics = event('x', ...oneHour, 'X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC', 'CLASS:PRIVATE');
	const dav = calDavServer({ files: { [file]: ics } });
	await dav.run('update', { eventUrl: file, summary: 'New' });
	expect(veventLines(dav.read(file)!)).toEqual(
		expect.arrayContaining(['X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC', 'CLASS:PRIVATE']),
	);
});
