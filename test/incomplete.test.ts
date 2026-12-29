import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	calDavServer,
	event,
	home,
	in2027,
	multistatus,
	oneHour,
	row,
	rowStatus,
	work,
} from './server';

const first = event('first', ...oneHour);
const files = { [work + 'first.ics']: first, [work + 'second.ics']: event('second', ...oneHour) };
/** Answers with the first event and a line that says that there are more. */
const open = () =>
	calDavServer({
		files,
		answer: ({ method, url }) =>
			method === 'REPORT' && url === work
				? {
						statusCode: 207,
						body: multistatus(
							row('/cal/work/first.ics', `<c:calendar-data>${first}</c:calendar-data>`) +
								rowStatus('/cal/work/', '507 Insufficient Storage'),
						),
					}
				: undefined,
	});
const check = { resource: 'availability', timeMin: '2027-03-24', timeMax: '2027-03-25' };
const message = 'The server returned only part of the events: work';

describe('a server that returns only part of the events', () => {
	afterEach(() => vi.useRealTimers());

	it('is mentioned next to the events that it did return', async () => {
		const dav = open();
		const [result] = await dav.run('getAll', { ...in2027, aggregate: true });
		expect(result).toMatchObject({
			complete: false,
			calendarsFailed: 0,
			warnings: [{ url: work, code: 'RESULT_INCOMPLETE' }],
			events: [{ uid: 'first' }],
		});
		expect(dav.warnings).toContain(message);
	});
	it('stops the workflow if an incomplete result should do so', async () => {
		const read = open().run('getAll', { ...in2027, calendarError: 'stop' });
		await expect(read).rejects.toThrow('Choose a shorter period');
	});
	it('never makes a time look free', async () => {
		await expect(open().run('check', check)).rejects.toThrow('Choose a shorter period');
		const both = { ...check, additionalCalendars: [home] };
		expect(await open().run('check', both)).toMatchObject([{ complete: false, available: null }]);
	});
	it('does not keep the trigger from reporting events that start soon', async () => {
		vi.useFakeTimers({ now: new Date('2027-03-24T08:45:00Z'), toFake: ['Date'] });
		const dav = open();
		expect(await dav.poll('starts')).toMatchObject([{ uid: 'first', change: 'starts' }]);
		expect(dav.warnings).toEqual([message]);
	});
});
