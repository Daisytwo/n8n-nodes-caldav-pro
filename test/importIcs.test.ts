import { describe, expect, it } from 'vitest';
import { calDavServer, calendarFile, event, home, in2027, oneHour, vevent, work } from './server';

const zone = [
	'BEGIN:VTIMEZONE',
	'TZID:Office',
	'BEGIN:STANDARD',
	'DTSTART:19700101T000000',
	'TZOFFSETFROM:+0300',
	'TZOFFSETTO:+0300',
	'END:STANDARD',
	'END:VTIMEZONE',
].join('\r\n');
const backup = calendarFile(
	zone,
	vevent('one', 'DTSTART;TZID=Office:20270324T100000', 'SUMMARY:One'),
	vevent('two', ...oneHour, 'RRULE:FREQ=WEEKLY;COUNT=3', 'SUMMARY:Two'),
	['BEGIN:VTODO', 'UID:todo', 'SUMMARY:Task', 'END:VTODO'].join('\r\n'),
	vevent('two', 'RECURRENCE-ID:20270331T080000Z', 'DTSTART:20270401T080000Z', 'SUMMARY:Moved'),
);

describe('Import ICS', () => {
	it('stores every event of a file on its own', async () => {
		const dav = calDavServer();
		const items = await dav.run('import', { ics: backup });
		expect(items.map(({ uid, summary }) => [uid, summary])).toEqual([
			['one', 'One'],
			['two', 'Two'],
		]);
		expect(dav.urls()).toEqual([work + 'one.ics', work + 'two.ics']);
		// Only the first one needs the definition of the unknown zone.
		expect(dav.read(work + 'one.ics')).toContain('TZID:Office');
		expect(dav.read(work + 'two.ics')).not.toContain('TZID:Office');
		expect((await dav.run('getAll', in2027)).map(({ summary, start }) => [summary, start])).toEqual(
			[
				['One', '2027-03-24T07:00:00.000Z'],
				['Two', '2027-03-24T09:00:00.000Z'],
				['Moved', '2027-04-01T08:00:00.000Z'],
				['Two', '2027-04-07T08:00:00.000Z'],
			],
		);
	});
	it('invites nobody again', async () => {
		const ics = event('m', ...oneHour, 'ORGANIZER:mailto:me@x.org', 'ATTENDEE:mailto:anna@x.org');
		const dav = calDavServer();
		await dav.run('import', { ics });
		await dav.run('import', {
			ics: ics.replace('DTSTAMP', 'SUMMARY:New\r\nDTSTAMP'),
			duplicateHandling: 'update',
		});
		expect(dav.changes().map(({ headers }) => headers['Schedule-Reply'])).toEqual(['F', 'F']);
		expect(dav.read(work + 'm.ics')).toContain('SUMMARY:New');
	});
	it('reads a published calendar and several calendars in one file', async () => {
		const published = event('one', ...oneHour).replace('VERSION', 'METHOD:PUBLISH\r\nVERSION');
		const dav = calDavServer();
		await dav.run('import', { ics: published + event('two', ...oneHour) });
		expect(dav.urls()).toHaveLength(2);
		expect(dav.read(work + 'one.ics')).not.toContain('METHOD');
	});
	it('keeps the zone that applies to times without one', async () => {
		const ics = event('f', 'DTSTART:20270324T100000').replace(
			'VERSION',
			'X-WR-TIMEZONE:Asia/Tokyo\r\nVERSION',
		);
		const dav = calDavServer();
		await dav.run('import', { ics: ics + event('g', ...oneHour) });
		expect((await dav.run('get', { uid: 'f' }))[0].start).toBe('2027-03-24T01:00:00.000Z');
	});
	it.each([
		['METHOD:REQUEST', 'Preview Invitation'],
		['METHOD:CANCEL', 'Preview Invitation'],
		['METHOD:REPLY', 'does not contain an event to import'],
	])('leaves %s to the right operation', async (method, message) => {
		const ics = event('m', ...oneHour).replace('VERSION', `${method}\r\nVERSION`);
		await expect(calDavServer().run('import', { ics })).rejects.toThrow(message);
	});
	it('refuses text without events', async () => {
		await expect(calDavServer().run('import', { ics: calendarFile() })).rejects.toThrow(
			'no events',
		);
		await expect(calDavServer().run('import', { ics: ' ' })).rejects.toThrow('required');
	});
	it('continues with the rest when it is repeated', async () => {
		const files = { [work + 'two.ics']: event('two', ...oneHour) };
		const dav = calDavServer({ files });
		await expect(dav.run('import', { ics: backup })).rejects.toThrow(
			/Event 2 of 2 \(Two\) was not imported.*Events stored before it: 1\. .*Skip/,
		);
		expect(dav.urls()).toHaveLength(2);
		expect(await dav.run('import', { ics: backup, duplicateHandling: 'skip' })).toEqual([]);
		const again = await dav.run('import', {
			ics: backup,
			duplicateHandling: 'update',
			entireSeries: true,
		});
		expect(again).toMatchObject([
			{ uid: 'one', updated: false, unchanged: true },
			{ uid: 'two', updated: true },
		]);
	});
	it('previews all events without storing one', async () => {
		const dav = calDavServer();
		const items = await dav.run('import', { calendar: home, ics: backup, dryRun: true });
		expect(items.map(({ action, event }) => [action, event.uid])).toEqual([
			['create', 'one'],
			['create', 'two'],
		]);
		expect(dav.changes()).toEqual([]);
	});
});
