import { describe, it, expect, vi, afterEach } from 'vitest';
import { CalDav } from '../nodes/CalDav/CalDav.node';
import { CalDavTrigger } from '../nodes/CalDav/CalDavTrigger.node';
import {
	buildICalEvent,
	parseICalEvent,
	discoverCalendars,
} from '../nodes/CalDav/GenericFunctions';
import { relativeWindow } from '../nodes/CalDav/helpers/window';
import { changes } from '../nodes/CalDav/transport/changes';
import { NodeHelpers } from 'n8n-workflow';
import { veventLines } from './helpers';

const server = 'https://dav.example.org/';
const calendar = server + 'a/',
	other = server + 'b/';
const input = {
	summary: 'Busy',
	uid: 'e',
	start: '2027-03-22T09:00:00+01:00',
	end: '2027-03-22T10:00:00+01:00',
};
const eventUrl = calendar + 'third-party.ics';
const raw = buildICalEvent(input);
const series = buildICalEvent({
	...input,
	rrule: 'FREQ=WEEKLY;COUNT=3',
	timezone: 'Europe/Berlin',
});
const when = { timeMin: '2027-03-22T08:00:00+01:00', timeMax: '2027-03-22T12:00:00+01:00' };
const slot = '2027-03-29T07:00:00.000Z';
const wrap = (body: string) =>
	'<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">' +
	body +
	'</d:multistatus>';
const ok = (body: string, statusCode = 207) => ({ body, headers: { etag: '"t"' }, statusCode });
function fixture(initial: Record<string, string> = { [eventUrl]: raw }) {
	const store = { ...initial };
	const fail = new Set<string>();
	const writes: any[] = [];
	const state: any = {};
	const req = vi.fn(async (_name: string, o: any) => {
		if (fail.has(o.url)) return ok('', 503);
		if (o.method === 'GET') return store[o.url] ? ok(store[o.url], 200) : ok('', 404);
		if (o.method === 'REPORT') {
			if (o.body.includes('sync-collection')) return ok('', 405);
			return ok(
				wrap(
					Object.entries(store)
						.filter(([url]) => url.startsWith(o.url))
						.map(
							([url, data]) =>
								'<d:response><d:href>' +
								url +
								'</d:href><d:propstat><d:prop><d:getetag>"t"</d:getetag><c:calendar-data><![CDATA[' +
								data +
								']]></c:calendar-data></d:prop></d:propstat></d:response>',
						)
						.join(''),
				),
			);
		}
		writes.push(o);
		if (o.method === 'MOVE') {
			if (store[o.headers.Destination]) return ok('', 412);
			store[o.headers.Destination] = store[o.url];
			delete store[o.url];
			return ok('', 201);
		}
		if (o.method === 'DELETE') delete store[o.url];
		else if (o.method === 'PUT') {
			if (o.headers['If-None-Match'] && store[o.url]) return ok('', 412);
			store[o.url] = o.body;
		}
		return ok('', 204);
	});
	const ctx = {
		getNode: () => ({ name: 'Test', type: 'calDav', typeVersion: 1, id: 'a' }),
		getCredentials: async () => ({ serverUrl: server, username: 'demo', password: 'test' }),
		getInputData: () => [{ json: {} }],
		getTimezone: () => 'Europe/Berlin',
		continueOnFail: () => false,
		helpers: { httpRequestWithAuthentication: req },
		getWorkflowStaticData: () => state,
		getMode: () => 'trigger',
	};
	const run = async (operation: string, options: Record<string, any> = {}) => {
		const params: Record<string, any> = {
			resource: 'event',
			calendar,
			operation,
			...when,
			...options,
		};
		const [items] = await new CalDav().execute.call({
			...ctx,
			getNodeParameter: (name: string, _i: number, fallback: unknown) => params[name] ?? fallback,
		} as any);
		return items.map((x) => x.json as any);
	};
	const poll = async (triggerOn: string, options: Record<string, any> = {}) => {
		const params: Record<string, any> = { calendar, triggerOn, ...options };
		return new CalDavTrigger().poll.call({
			...ctx,
			getNodeParameter: (name: string, fallback: unknown) => params[name] ?? fallback,
		} as any);
	};
	return { run, poll, store, fail, req, writes, state, ctx };
}
afterEach(() => vi.useRealTimers());
describe('time windows and availability', () => {
	it.each([
		['2027-03-28', 23],
		['2027-10-31', 25],
	] as const)('uses local midnight on %s', (day, hours) => {
		const { rangeStart, rangeEnd } = relativeWindow(
			'today',
			'Europe/Berlin',
			new Date(day + 'T11:00Z'),
		);
		expect(+rangeEnd - +rangeStart).toBe(hours * 3600000);
	});
	it('merges adjacent intervals and applies buffers before intersection', async () => {
		const { run } = fixture({
			[eventUrl]: raw,
			[other + 'x.ics']: buildICalEvent({
				...input,
				start: input.end,
				end: '2027-03-22T11:00:00+01:00',
			}),
		});
		const opts = {
			resource: 'availability',
			additionalCalendars: [other, calendar],
			bufferBefore: 15,
		};
		const [result] = await run('busy', opts);
		expect(result.calendarsRequested).toBe(2);
		expect(result.busy).toHaveLength(1);
		expect(result.busy[0].startLocal).toBe('2027-03-22T08:45:00+01:00');
		expect(
			(await run('check', { ...opts, timeMax: '2027-03-22T08:45:00+01:00' }))[0].available,
		).toBe(true);
	});
	it('handles all-day, cancelled and transparent events', async () => {
		const { run, store } = fixture();
		const opts = { resource: 'availability' };
		for (const line of ['STATUS:CANCELLED', 'TRANSP:TRANSPARENT']) {
			store[eventUrl] = raw.replace('END:VEVENT', line + '\r\nEND:VEVENT');
			expect((await run('check', opts))[0].available).toBe(true);
		}
		store[eventUrl] = buildICalEvent({
			...input,
			allDay: true,
			start: '2027-03-22',
			end: '2027-03-22',
		});
		expect((await run('conflicts', opts))[0].conflictCount).toBe(1);
		expect((await run('check', { ...opts, includeAllDay: false }))[0].available).toBe(true);
	});
	it('suppresses slots on partial results and never says free', async () => {
		const f = fixture({});
		f.fail.add(other);
		const opts = { resource: 'availability', additionalCalendars: [other] };
		expect((await f.run('slots', opts))[0]).toMatchObject({
			available: null,
			complete: false,
			slots: [],
			calendarsFailed: 1,
		});
		expect((await f.run('check', opts))[0].available).toBeNull();
		await expect(f.run('check', { ...opts, calendarError: 'stop' })).rejects.toThrow();
		expect(
			(await f.run('getAll', { additionalCalendars: [other], calendarError: 'warn' }))[0]
				.calendarReport.complete,
		).toBe(false);
	});
	it('respects work hours, working days, holidays, duration, interval and limit', async () => {
		vi.useFakeTimers().setSystemTime(new Date('2027-03-21T11:00Z'));
		const f = fixture();
		const opts = {
			resource: 'availability',
			maxResults: 2,
			workEnd: '12:00',
			interval: 30,
			duration: 60,
			bufferAfter: 10,
		};
		const [result] = await f.run('slots', opts);
		expect(result.slots.map((s: any) => s.startLocal.slice(11, 16))).toEqual(['08:00', '10:30']);
		for (const extra of [{ workDays: ['2'] }, { holidays: '2027-03-22' }])
			expect((await f.run('slots', { ...opts, ...extra }))[0].slots).toEqual([]);
		await expect(f.run('slots', { ...opts, interval: 0 })).rejects.toThrow('Slot Interval');
	});
	it('keeps compact output addressable and reports truncation', async () => {
		const f = fixture({ [eventUrl]: raw, [other + 'x.ics']: raw });
		const [out] = await f.run('getAll', {
			aggregate: true,
			limit: 1,
			additionalCalendars: [other],
			outputProfile: 'compact',
		});
		expect(out).toMatchObject({
			truncated: true,
			complete: true,
			events: [{ title: 'Busy', url: eventUrl }],
		});
		expect(out.events[0]).not.toHaveProperty('raw');
	});
	it('reports corrupt responses as errors', async () => {
		const f = fixture();
		for (const xml of ['not XML', '<multistatus>', '<multistatus><response/></multistatus>']) {
			f.req.mockResolvedValueOnce(ok(xml));
			await expect(f.run('check', { resource: 'availability' })).rejects.toThrow();
		}
	});
});
describe('writes', () => {
	it('returns a stored UID and real values on URL-only updates', async () => {
		const f = fixture();
		expect(
			(await f.run('update', { eventUrl, summary: 'New', returnFullEvent: true }))[0],
		).toMatchObject({ uid: 'e', summary: 'New', startLocal: '2027-03-22T09:00:00+01:00' });
	});
	it('requires a series decision on move and copies only one selected slot', async () => {
		const f = fixture({ [eventUrl]: series });
		const args = { eventUrl, targetCalendar: other };
		await expect(f.run('move', args)).rejects.toThrow(/Entire Series|every occurrence/);
		expect(f.writes).toHaveLength(0);
		const [moved] = await f.run('move', { ...args, recurrenceId: slot });
		expect(f.store[eventUrl]).toContain('EXDATE');
		// The definition of the time zone has rules of its own.
		expect(veventLines(f.store[moved.newUrl]).join()).not.toMatch(/RRULE|RECURRENCE-ID/);
		expect(parseICalEvent(f.store[moved.newUrl], moved.newUrl)?.start).toBe(slot);
		expect(f.writes.map((o) => o.method)).toEqual(['PUT', 'PUT']);
	});
	it('duplicates with a fresh UID and keeps the original', async () => {
		const f = fixture();
		const [item] = await f.run('duplicate', { eventUrl, targetCalendar: calendar });
		expect(item.uid).not.toEqual('e');
		expect(f.store[eventUrl]).toBe(raw);
		expect(f.writes[0].headers['If-None-Match']).toBe('*');
	});
	it.each(['create', 'update', 'delete', 'move', 'duplicate', 'upsert', 'import'])(
		'dry run %s issues no write',
		async (op) => {
			const f = fixture();
			const [out] = await f.run(op, {
				...input,
				eventUrl,
				externalId: 'e',
				ics: raw,
				targetCalendar: other,
				dryRun: true,
			});
			expect(out).toMatchObject({ dryRun: true, changesApplied: false });
			expect(f.writes).toEqual([]);
		},
	);
	it('uses exact matching for upsert and handles duplicate policies', async () => {
		const f = fixture({
			[eventUrl]: raw,
			[calendar + 'near.ics']: buildICalEvent({ ...input, uid: 'ee' }),
		});
		const args = { ...input, additionalFields: { uid: 'e' } };
		expect(await f.run('create', { ...args, duplicateHandling: 'skip' })).toEqual([]);
		expect((await f.run('create', { ...args, duplicateHandling: 'return' }))[0].existing).toBe(
			true,
		);
		await expect(f.run('create', { ...args, duplicateHandling: 'error' })).rejects.toThrow(
			'already exists',
		);
		await f.run('upsert', { ...input, externalId: 'e', summary: 'New' });
		expect(f.writes[0].headers['If-Match']).toBe('"t"');
		expect(f.store[eventUrl]).toContain('SUMMARY:New');
		expect(f.store[calendar + 'near.ics']).toContain('SUMMARY:Busy');
	});
	it('round trips a linked attachment through export and import', async () => {
		const f = fixture({});
		const [created] = await f.run('create', {
			...input,
			additionalFields: { attachments: 'https://example.org/a.pdf' },
		});
		const [item] = await f.run('export', { eventUrl: created.url });
		expect(item.ics).toContain('ATTACH:https://example.org/a.pdf');
		const [copy] = await f.run('import', { calendar: other, ics: item.ics, returnFullEvent: true });
		expect(copy.attachments).toEqual(['https://example.org/a.pdf']);
	});
	it('updates the chosen attendee and preserves the organizer', async () => {
		const f = fixture({
			[eventUrl]: raw.replace(
				'END:VEVENT',
				'ORGANIZER:mailto:a@example.org\r\nATTENDEE;RSVP=TRUE:mailto:b@example.org\r\nEND:VEVENT',
			),
		});
		await f.run('respond', { eventUrl, attendeeEmail: 'b@example.org', response: 'ACCEPTED' });
		expect(f.store[eventUrl]).toContain('PARTSTAT=ACCEPTED');
		expect(f.store[eventUrl]).toContain('ORGANIZER:mailto:a@example.org');
	});
	it('creates, lists, changes, completes and deletes a task', async () => {
		const f = fixture({});
		const t = { resource: 'task', taskUrl: '' };
		const [created] = await f.run('createTask', { ...t, taskTitle: 'Example', due: input.start });
		t.taskUrl = created.url;
		expect((await f.run('list', t))[0].summary).toBe('Example');
		expect((await f.run('edit', { ...t, taskTitle: 'Renamed' }))[0].summary).toBe('Renamed');
		expect((await f.run('complete', t))[0].status).toBe('COMPLETED');
		await f.run('deleteTask', t);
		expect(f.store).toEqual({});
	});
});
describe('all-day events in a time window', () => {
	const day = (uid: string, start: string, end: string) =>
		buildICalEvent({ uid, summary: uid, start, end, allDay: true });
	const stored = {
		[calendar + '1.ics']: day('21st', '2027-03-21', '2027-03-21'),
		[calendar + '2.ics']: day('22nd', '2027-03-22', '2027-03-22'),
		[calendar + '3.ics']: day('23rd', '2027-03-23', '2027-03-23'),
		[calendar + '4.ics']: day('20th to 22nd', '2027-03-20', '2027-03-23'),
	};
	const titles = async (f: ReturnType<typeof fixture>, zone: string, options: any) => {
		f.ctx.getTimezone = () => zone;
		return (await f.run('getAll', { returnAll: true, ...options })).map((e) => e.uid).sort();
	};
	it.each(['Europe/Berlin', 'UTC', 'America/New_York', 'Pacific/Auckland', 'Asia/Tokyo'])(
		'returns only events of the local day in %s',
		async (zone) => {
			const f = fixture(stored);
			const at = (date: string) => ({ timeMin: date + 'T00:00:00', timeMax: date + 'T23:59:59' });
			expect(await titles(f, zone, at('2027-03-21'))).toEqual(['20th to 22nd', '21st']);
			expect(await titles(f, zone, at('2027-03-22'))).toEqual(['20th to 22nd', '22nd']);
			expect(await titles(f, zone, at('2027-03-23'))).toEqual(['23rd']);
			// The whole day counts, even if the same hour is already another date in UTC.
			for (const hour of ['00', '12', '23'])
				expect(
					await titles(f, zone, {
						timeMin: `2027-03-22T${hour}:10:00`,
						timeMax: `2027-03-22T${hour}:20:00`,
					}),
				).toEqual(['20th to 22nd', '22nd']);
		},
	);
	it('uses local days on both sides of a clock change', async () => {
		const f = fixture({ [eventUrl]: day('28th', '2027-03-28', '2027-03-28') });
		const window = (from: string, to: string) => ({ timeMin: from, timeMax: to });
		expect(await titles(f, 'Europe/Berlin', window('2027-03-28', '2027-03-29'))).toEqual(['28th']);
		expect(await titles(f, 'Europe/Berlin', window('2027-03-29', '2027-03-30'))).toEqual([]);
		expect(await titles(f, 'Europe/Berlin', window('2027-03-27', '2027-03-28'))).toEqual([]);
	});
	it('applies to Search and to the Today range', async () => {
		vi.useFakeTimers().setSystemTime(new Date('2027-03-22T22:30Z'));
		const f = fixture(stored);
		const uids = async (operation: string, timeRange: string) =>
			(await f.run(operation, { returnAll: true, timeRange, query: 'n' })).map((e) => e.uid);
		expect(await uids('getAll', 'today')).toEqual(['20th to 22nd', '22nd']);
		expect(await uids('getAll', 'tomorrow')).toEqual(['23rd']);
		expect(await uids('search', 'today')).toEqual(['20th to 22nd', '22nd']);
	});
	it('drops timed events of the additional day but keeps overlapping and zero-length ones', async () => {
		const timed = (uid: string, start: string, end: string) =>
			buildICalEvent({ uid, summary: uid, start, end });
		const f = fixture({
			[calendar + 'a.ics']: timed('before', '2027-03-21T22:00:00Z', '2027-03-21T23:00:00Z'),
			[calendar + 'b.ics']: timed('overlap', '2027-03-21T22:00:00Z', '2027-03-21T23:30:00Z'),
			[calendar + 'c.ics']: timed('after', '2027-03-22T23:00:00Z', '2027-03-22T23:30:00Z'),
			[calendar + 'd.ics']: timed('point', '2027-03-22T09:00:00Z', '2027-03-22T10:00:00Z').replace(
				/DTEND.*\r\n/,
				'',
			),
		});
		expect(
			await titles(f, 'Europe/Berlin', { timeMin: '2027-03-22', timeMax: '2027-03-23' }),
		).toEqual(['overlap', 'point']);
	});
});
describe('dates without a time', () => {
	it.each([
		['2027-01-10', '2027-01-11', '20270110T000000'],
		['2027-07-10', '2027-07-11', '20270710T000000'],
	])('starts %s at local midnight', async (start, end, expected) => {
		const f = fixture({});
		await f.run('create', { summary: 'Day', start, end });
		expect(Object.values(f.store)[0]).toContain('DTSTART;TZID=Europe/Berlin:' + expected);
	});
	it.each(['2027-13-10', '2027-13-10T10:00:00'])('refuses %s', async (start) => {
		const f = fixture({});
		await expect(f.run('create', { summary: 'Day', start, end: '2028-02-01' })).rejects.toThrow(
			'Invalid ISO 8601 date',
		);
	});
	it('still stores bare dates when All Day is on', async () => {
		const f = fixture({});
		await f.run('create', {
			summary: 'Trip',
			start: '2027-01-10',
			end: '2027-01-13',
			additionalFields: { allDay: true },
		});
		const [saved] = Object.values(f.store);
		expect(saved).toContain('DTSTART;VALUE=DATE:20270110');
		expect(saved).toContain('DTEND;VALUE=DATE:20270113');
	});
	it('describes the end of an all-day event the way it is stored', () => {
		const ends = new CalDav().description.properties.filter((p) => p.name === 'end');
		expect(ends).toHaveLength(2);
		for (const { description } of ends) expect(description).toContain('day after the last day');
	});
});
describe('calendar addresses in place of an event', () => {
	const only = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\n';
	it.each([
		['the selected calendar', calendar],
		['the selected calendar without a slash', calendar.slice(0, -1)],
		['another calendar', other],
		['another calendar without a slash', other.slice(0, -1)],
		['a calendar export', calendar + '?export'],
		['a path that leads to a calendar', calendar + '../b'],
		['the server', server],
	])('refuses %s before any request', async (_name, url) => {
		const f = fixture({ [url]: raw });
		for (const operation of ['delete', 'update', 'get', 'move', 'export'])
			await expect(
				f.run(operation, { eventUrl: url, summary: 'x', targetCalendar: other }),
			).rejects.toThrow('points to a calendar');
		expect(f.req).not.toHaveBeenCalled();
	});
	it('compares encoded and plain characters alike', async () => {
		const own = server + 'me%40example.org/work/';
		const f = fixture({ [own.replace('%40', '@')]: raw });
		await expect(
			f.run('delete', { calendar: own, eventUrl: server + 'me@example.org/work' }),
		).rejects.toThrow('points to a calendar');
	});
	it('still accepts an event of another calendar in workflows made before version 3', async () => {
		const f = fixture({ [other + 'x.ics']: raw });
		await f.run('delete', { eventUrl: other + 'x.ics' });
		expect(f.store).toEqual({});
	});
	it.each([calendar, calendar + '?export', calendar + '../b/', other + 'x.ics'])(
		'refuses %s as a task',
		async (taskUrl) => {
			const f = fixture({ [taskUrl]: only });
			await expect(f.run('deleteTask', { resource: 'task', taskUrl })).rejects.toThrow(
				'Choose a task in the selected calendar',
			);
			expect(f.req).not.toHaveBeenCalled();
		},
	);
});
describe('tasks', () => {
	const url = calendar + 'task.ics';
	const todo = (...lines: string[]) =>
		['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VTODO', 'UID:t', 'SUMMARY:Task', ...lines]
			.concat('END:VTODO', 'END:VCALENDAR', '')
			.join('\r\n');
	const due = (ics: string) => /DUE.*/.exec(ics)?.[0];
	it.each([
		['a date', ['DUE;VALUE=DATE:20270320']],
		['a time zone', ['DUE;TZID=Europe/Berlin:20270320T100000']],
		['a UTC time', ['DUE:20270320T090000Z']],
		['nothing', []],
	])('replaces %s without leftover parameters', async (_name, lines) => {
		const f = fixture({ [url]: todo(...lines) });
		const edit = (value: string) =>
			f.run('edit', { resource: 'task', taskUrl: url, due: value }).then(([task]) => task.due);
		expect(await edit('2027-03-24T15:00:00')).toBe('2027-03-24T14:00:00.000Z');
		expect(due(f.store[url])).toBe('DUE:20270324T140000Z');
		expect(await edit('2027-03-25')).toBe('2027-03-25');
		expect(due(f.store[url])).toBe('DUE;VALUE=DATE:20270325');
		expect(f.store[url].match(/DUE/g)).toHaveLength(1);
	});
	it('keeps the kind of value that a timed start requires', async () => {
		const f = fixture({ [url]: todo('DTSTART:20270320T090000Z') });
		await f.run('edit', { resource: 'task', taskUrl: url, due: '2027-03-25' });
		expect(due(f.store[url])).toBe('DUE:20270324T230000Z');
	});
	it('creates a task that is due for the whole day', async () => {
		const f = fixture({});
		await f.run('createTask', { resource: 'task', taskTitle: 'Bill', due: '2027-03-25' });
		expect(due(Object.values(f.store)[0])).toBe('DUE;VALUE=DATE:20270325');
		await expect(
			f.run('createTask', { resource: 'task', taskTitle: 'Bill', due: '2027-13-25' }),
		).rejects.toThrow('Invalid due date');
	});
	it('lists the readable tasks and logs the others by file name', async () => {
		const f = fixture({
			[url]: todo(),
			[calendar + 'empty.ics']: '',
			[calendar + 'broken.ics']: todo('no property'),
			[calendar + 'event.ics']: raw,
		});
		const warn = vi.fn();
		(f.ctx as any).logger = { warn };
		const list = await f.run('list', { resource: 'task' });
		expect(list.map((task) => task.url)).toEqual([url]);
		expect(warn.mock.calls.flat()).toEqual(
			['empty.ics', 'broken.ics', 'event.ics'].map((name) => 'Skipping invalid task: ' + name),
		);
		delete f.store[url];
		await expect(f.run('list', { resource: 'task' })).rejects.toThrow('None of the tasks');
		expect(await fixture({}).run('list', { resource: 'task' })).toEqual([]);
	});
});
describe('trigger', () => {
	it('establishes a fallback baseline and does not infer deletion on failure', async () => {
		const f = fixture();
		expect(await f.poll('changed')).toBeNull();
		const saved = JSON.stringify(f.state);
		f.fail.add(calendar);
		await expect(f.poll('changed')).rejects.toThrow();
		expect(JSON.stringify(f.state)).toBe(saved);
		f.fail.clear();
		delete f.store[eventUrl];
		expect((await f.poll('changed'))?.[0][0].json.change).toBe('deleted');
		expect(await f.poll('changed')).toBeNull();
	});
	it('sends each reminder only once', async () => {
		vi.useFakeTimers().setSystemTime(new Date('2027-03-22T07:45Z'));
		const f = fixture();
		expect((await f.poll('starts'))?.[0]).toHaveLength(1);
		expect(await f.poll('starts')).toBeNull();
		expect(await f.poll('ends')).toBeNull();
	});
	it('accepts a sync deletion and sends the previous token', async () => {
		const f = fixture();
		f.req.mockResolvedValueOnce(
			ok(
				wrap(
					'<d:sync-token>v2</d:sync-token><d:response><d:href>' +
						eventUrl +
						'</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response>',
				),
			),
		);
		const result = await changes(f.ctx as any, calendar, {
			token: 'v1',
			entries: { [eventUrl]: { etag: 't', uid: 'e' } },
		});
		expect(f.req.mock.calls[0][1].body).toContain('>v1<');
		expect(result.snapshot).toEqual({ token: 'v2', entries: {} });
		expect(result.output[0].change).toBe('deleted');
	});
});
it('exposes one operation selector and no duplicate visible fields per action', () => {
	const d = new CalDav().description;
	for (const resource of ['availability', 'event', 'task', 'icsFeed', 'calendar']) {
		const ops = d.properties.filter(
			(p) => p.name === 'operation' && p.displayOptions?.show?.resource?.includes(resource),
		);
		expect(ops).toHaveLength(1);
		for (const { value } of ops[0].options as any[]) {
			const params = { resource, operation: value, timeRange: 'custom', returnAll: false };
			const visible = d.properties
				.filter((p) => NodeHelpers.displayParameter(params, p, { typeVersion: 1 } as any, d))
				.map((p) => p.name);
			expect([...new Set(visible)], resource + ' ' + value).toEqual(visible);
		}
	}
});

describe('additional regression cases', () => {
	it('preserves the original slot when a future exception has moved into an earlier window', async () => {
		const f = fixture({ [eventUrl]: series });
		await f.run('update', {
			eventUrl,
			recurrenceId: '2027-04-05T07:00:00.000Z',
			start: '2027-03-22T11:00:00+01:00',
			end: '2027-03-22T11:45:00+01:00',
		});
		const data = await f.run('getAll', { returnAll: true });
		expect(data).toHaveLength(2);
		expect(data[1].recurrenceId).toBe('2027-04-05T07:00:00.000Z');
	});
	it('bounds simultaneous REPORTs, removes duplicate calendars and preserves input order on ties', async () => {
		const f = fixture();
		const original = f.req.getMockImplementation()!;
		let active = 0,
			peak = 0;
		f.req.mockImplementation(async (name, options) => {
			active++;
			peak = Math.max(peak, active);
			try {
				await new Promise((r) => setTimeout(r, 5));
				return await original(name, options);
			} finally {
				active--;
			}
		});
		const [result] = await f.run('getAll', {
			aggregate: true,
			maxConcurrency: 2,
			additionalCalendars: [calendar, other, server + 'c/', server + 'd/'],
		});
		expect(result.calendarsRequested).toBe(4);
		expect(peak).toBe(2);
	});
	it('refuses to mutate a different UID returned by a partial server match', async () => {
		const f = fixture();
		await expect(f.run('delete', { uid: 'bad' })).rejects.toThrow('not found');
		f.store[calendar + 'bad.ics'] = raw;
		await expect(f.run('delete', { uid: 'bad' })).rejects.toThrow('Stored UID');
		expect(f.writes).toEqual([]);
	});
	const nearMatch = () =>
		fixture({
			[calendar + '1.ics']: raw.replace('UID:e', 'UID:team-meeting-old'),
			[calendar + '2.ics']: raw.replace('UID:e', 'UID:meeting'),
		});
	it.each(['update', 'delete', 'move', 'duplicate', 'export'])(
		'%s finds the exact UID behind a near match',
		async (op) => {
			const f = nearMatch();
			await f.run(op, { uid: 'meeting', summary: 'New', targetCalendar: other });
			expect(f.store[calendar + '1.ics']).toBe(raw.replace('UID:e', 'UID:team-meeting-old'));
			if (op === 'update') expect(f.store[calendar + '2.ics']).toContain('SUMMARY:New');
			if (op === 'delete' || op === 'move') expect(f.store[calendar + '2.ics']).toBeUndefined();
		},
	);
	it.each(['get', 'update', 'delete'])('%s refuses an ambiguous UID', async (op) => {
		const f = fixture({ [calendar + '1.ics']: raw, [calendar + '2.ics']: raw });
		await expect(f.run(op, { uid: 'e', summary: 'New' })).rejects.toThrow(/Multiple events/);
		expect(f.writes).toEqual([]);
	});
	it('is not blocked by an unreadable near match', async () => {
		const f = nearMatch();
		f.store[calendar + '1.ics'] = 'team-meeting-old is not a calendar';
		expect((await f.run('get', { uid: 'meeting' }))[0].uid).toBe('meeting');
	});
	it('can still delete an event with a broken date by its UID', async () => {
		const url = calendar + 'x.ics';
		const f = fixture({ [url]: raw.replace(/DTSTART:.*/, 'DTSTART:2027-99') });
		expect((await f.run('delete', { uid: 'e' }))[0].deleted).toBe(true);
		expect(f.store[url]).toBeUndefined();
	});
	it.each([400, 501])('falls back to <uid>.ics if UID queries fail with %i', async (status) => {
		const f = fixture({ [calendar + 'e.ics']: raw });
		const original = f.req.getMockImplementation()!;
		f.req.mockImplementation(async (n, o) =>
			o.method === 'REPORT' ? ok('', status) : original(n, o),
		);
		expect((await f.run('get', { uid: 'e' }))[0].uid).toBe('e');
		await expect(f.run('get', { uid: 'missing' })).rejects.toThrow(
			'Event UID was not found in this calendar.',
		);
	});
	it('finds a UID whatever escaping the server uses in its hrefs', async () => {
		const f = fixture({ [server + 'user@example.org/x.ics']: raw });
		const original = f.req.getMockImplementation()!;
		const row =
			'<d:response><d:href>/user@example.org/x.ics</d:href><d:propstat><d:prop><c:calendar-data><![CDATA[' +
			raw +
			']]></c:calendar-data></d:prop></d:propstat></d:response>';
		f.req.mockImplementation(async (n, o) =>
			o.method === 'REPORT' ? ok(wrap(row)) : original(n, o),
		);
		const options = { uid: 'e', calendar: server + 'user%40example.org/' };
		expect((await f.run('update', { ...options, summary: 'New' }))[0].updated).toBe(true);
	});
	it('selects the calendar failure default for each node version', () => {
		const d = new CalDav().description;
		for (const typeVersion of [1, 2, 3]) {
			const options = d.properties.filter(
				(p) =>
					p.name === 'calendarError' &&
					NodeHelpers.displayParameter(
						{ resource: 'event', operation: 'getAll' },
						p,
						{ typeVersion } as any,
						d,
					),
			);
			expect(options.map((p) => p.default)).toEqual([typeVersion === 1 ? 'skip' : 'warn']);
		}
	});
	it('keeps state intact after a manual trigger preview', async () => {
		const f = fixture();
		const state = { state: { key: 'keep' } };
		const preview = await new CalDavTrigger().poll.call({
			...f.ctx,
			getMode: () => 'manual',
			getWorkflowStaticData: () => state,
			getNodeParameter: (name: string, fallback: unknown) =>
				name === 'calendar' ? calendar : fallback,
		} as any);
		expect(preview?.[0][0].json.preview).toBe(true);
		expect(state.state).toEqual({ key: 'keep' });
	});
	it('uses the real UID even when only the URL is given to delete', async () => {
		expect((await fixture().run('delete', { eventUrl }))[0]).toMatchObject({
			uid: 'e',
			deleted: true,
		});
	});
	it('does not silently overwrite the destination when moving fails', async () => {
		const f = fixture();
		f.store[other + 'e.ics'] = raw.replace('UID:e', 'UID:another');
		await expect(f.run('move', { eventUrl, targetCalendar: other })).rejects.toThrow(
			'already exists',
		);
		expect(f.writes.map((o) => o.method)).toEqual(['MOVE']);
		expect(f.store[eventUrl]).toBe(raw);
		expect(f.store[other + 'e.ics']).toContain('UID:another');
	});
});

describe('calendar correctness across providers', () => {
	const trip = [
		'BEGIN:VCALENDAR',
		'VERSION:2.0',
		'BEGIN:VEVENT',
		'UID:flight',
		'DTSTART;TZID=Europe/Berlin:20270324T100000',
		'DTEND;TZID=America/New_York:20270324T130000',
		'SUMMARY:Flight',
		'END:VEVENT',
		'END:VCALENDAR',
		'',
	].join('\r\n');
	const late = { timeMin: '2027-03-24T14:00:00Z', timeMax: '2027-03-24T15:00:00Z' };
	it.each([
		trip,
		trip.replace(';TZID=America/New_York:20270324T130000', ':20270324T170000Z'),
		trip.replace('SUMMARY:', 'RRULE:FREQ=DAILY;COUNT=2\r\nSUMMARY:'),
	])('keeps the correct arrival instant %#', async (data) => {
		const f = fixture({ [eventUrl]: data });
		const [event] = await f.run('getAll', late);
		expect(event.end).toBe('2027-03-24T17:00:00.000Z');
		if (data.includes('New_York')) expect(event.endLocal).toBe('2027-03-24T13:00:00-04:00');
		expect((await f.run('check', { resource: 'availability', ...late }))[0].available).toBe(false);
	});
	it('handles a flight across the date line', async () => {
		const data = trip
			.replace('Europe/Berlin', 'Asia/Tokyo')
			.replace('America/New_York:20270324T130000', 'America/Los_Angeles:20270324T080000');
		const f = fixture({ [eventUrl]: data });
		expect((await f.run('check', { resource: 'availability', ...late }))[0].available).toBe(false);
	});
	it('applies the workflow timezone to wall clocks and both query bounds', async () => {
		const f = fixture({});
		const [item] = await f.run('create', {
			summary: 'Summer',
			start: '2027-07-20T14:00:00',
			end: '2027-07-20T15:00:00',
			returnFullEvent: true,
		});
		expect(item.start).toBe('2027-07-20T12:00:00.000Z');
		await f.run('getAll', { timeMin: '2027-07-20T14:00:00', timeMax: '2027-07-20T15:00:00' });
		expect(f.req.mock.calls.at(-1)![1].body).toContain(
			// One more day on both sides, because servers compare all-day events in UTC.
			'start="20270719T120000Z" end="20270721T130000Z"',
		);
	});
	it.each([
		['America/New_York', 'TZID=America/New_York', '2027-07-20T19:00:00.000Z'],
		['Europe/Berlin', 'TZID=Europe/Berlin', '2027-07-20T13:00:00.000Z'],
	])('reads an offsetless update in the stored zone %s', async (timezone, tzid, start) => {
		const f = fixture({ [eventUrl]: buildICalEvent({ ...input, timezone }) });
		const times = { start: '2027-07-20T15:00:00', end: '2027-07-20T16:00:00' };
		const [item] = await f.run('update', { eventUrl, ...times, returnFullEvent: true });
		expect(item.start).toBe(start);
		expect(f.store[eventUrl]).toContain('DTSTART;' + tzid + ':20270720T150000');
		expect(f.store[eventUrl]).toContain('DTEND;' + tzid + ':20270720T160000');
	});
	it('lets the Timezone field override the stored zone', async () => {
		const f = fixture({
			[eventUrl]: buildICalEvent({ ...input, timezone: 'America/New_York' }),
		});
		await f.run('update', {
			eventUrl,
			start: '2027-07-20T15:00:00',
			end: '2027-07-20T16:00:00',
			additionalFields: { timezone: 'Asia/Tokyo' },
		});
		expect(f.store[eventUrl]).toContain('DTSTART;TZID=Asia/Tokyo:20270720T150000');
	});
	it.each([
		['UTC', raw],
		[
			'an unknown TZID',
			buildICalEvent({ ...input, timezone: 'Europe/Berlin' }).replaceAll(
				'TZID=Europe/Berlin',
				'TZID=Office Time',
			),
		],
	])('falls back to the workflow zone for an event stored in %s', async (_name, data) => {
		const f = fixture({ [eventUrl]: data });
		await f.run('update', { eventUrl, start: '2027-07-20T15:00:00', end: '2027-07-20T16:00:00' });
		expect(f.store[eventUrl]).toContain('DTSTART;TZID=Europe/Berlin:20270720T150000');
	});
	it('reads an offsetless occurrence update in the zone of its series', async () => {
		const data = buildICalEvent({
			...input,
			start: '2027-07-20T10:00:00',
			end: '2027-07-20T11:00:00',
			timezone: 'America/New_York',
			rrule: 'FREQ=WEEKLY;COUNT=3',
		});
		const f = fixture({ [eventUrl]: data });
		await f.run('update', {
			eventUrl,
			recurrenceId: '2027-07-27T14:00:00.000Z',
			start: '2027-07-27T15:00:00',
			end: '2027-07-27T16:00:00',
		});
		expect(f.store[eventUrl]).toContain('DTSTART;TZID=America/New_York:20270727T150000');
	});
	it('keeps upsert times in the workflow zone whatever zone is stored', async () => {
		const f = fixture({
			[eventUrl]: buildICalEvent({ ...input, timezone: 'America/New_York' }),
		});
		await f.run('upsert', {
			externalId: 'e',
			summary: 'Synced',
			start: '2027-07-20T15:00:00',
			end: '2027-07-20T16:00:00',
		});
		expect(f.store[eventUrl]).toContain('DTSTART;TZID=Europe/Berlin:20270720T150000');
	});
	const weekly = (start: string, end: string, extra = {}) => ({
		externalId: 'weekly',
		summary: 'Weekly',
		start,
		end,
		additionalFields: { rrule: 'FREQ=WEEKLY;COUNT=2', ...extra },
	});
	it.each(['create', 'upsert'])(
		'keeps the local time of a new series across DST on %s',
		async (op) => {
			const f = fixture({});
			await f.run(op, weekly('2027-03-24T10:00:00+01:00', '2027-03-24T11:00:00+01:00'));
			const items = await f.run('getAll', {
				timeMin: '2027-03-23T00:00:00Z',
				timeMax: '2027-04-10T00:00:00Z',
			});
			expect(items.map((x) => [x.startLocal, x.endLocal])).toEqual([
				['2027-03-24T10:00:00+01:00', '2027-03-24T11:00:00+01:00'],
				['2027-03-31T10:00:00+02:00', '2027-03-31T11:00:00+02:00'],
			]);
		},
	);
	it.each([
		['UTC', '2027-03-24T10:00:00Z', '2027-03-24T11:00:00Z', {}, 'DTSTART:20270324T100000Z'],
		[
			'an offset from elsewhere',
			'2027-03-24T10:00:00+09:00',
			'2027-03-24T11:00:00+09:00',
			{},
			'DTSTART:20270324T010000Z',
		],
		[
			'a selected zone',
			'2027-03-24T10:00:00+01:00',
			'2027-03-24T11:00:00+01:00',
			{ timezone: 'Africa/Lagos' },
			'DTSTART;TZID=Africa/Lagos:20270324T100000',
		],
		[
			'all-day dates',
			'2027-03-24T00:00:00+01:00',
			'2027-03-24T00:00:00+01:00',
			{ allDay: true },
			'DTSTART;VALUE=DATE:20270324',
		],
	])('does not guess a series zone for %s', async (_name, start, end, extra, expected) => {
		const f = fixture({});
		await f.run('create', weekly(start, end, extra));
		expect(f.writes[0].body).toContain(expected);
	});
	it('still stores a single event with an offset in UTC', async () => {
		const f = fixture({});
		await f.run('create', { ...input, additionalFields: {} });
		expect(f.writes[0].body).toContain('DTSTART:20270322T080000Z');
	});
	it('does not rezone an existing UTC series with exceptions on a repeated upsert', async () => {
		const data = buildICalEvent({ ...input, uid: 'weekly', rrule: 'FREQ=WEEKLY;COUNT=2' }).replace(
			'END:VEVENT',
			'EXDATE:20270329T080000Z\r\nEND:VEVENT',
		);
		const f = fixture({ [eventUrl]: data });
		await f.run('upsert', { ...weekly(input.start, input.end), entireSeries: true });
		expect(f.store[eventUrl]).toContain('DTSTART:20270322T080000Z');
		expect(f.store[eventUrl]).toContain('SUMMARY:Weekly');
	});
	it('protects cancelled instances while allowing title edits', async () => {
		const data = series.replace(
			'END:VEVENT',
			'EXDATE;TZID=Europe/Berlin:20270329T090000\r\nEND:VEVENT',
		);
		const f = fixture({ [eventUrl]: data });
		const scope = { eventUrl, entireSeries: true };
		await expect(
			f.run('update', { ...scope, start: '2027-03-22T10:00:00', end: '2027-03-22T11:00:00' }),
		).rejects.toThrow(/exceptions/);
		await expect(
			f.run('update', { ...scope, additionalFields: { rrule: 'FREQ=DAILY;COUNT=4' } }),
		).rejects.toThrow(/exceptions/);
		expect(f.writes).toHaveLength(0);
		await f.run('update', { ...scope, summary: 'Updated' });
		expect(f.store[eventUrl]).toContain('EXDATE;TZID=Europe/Berlin:20270329T090000');
	});
	it('protects detached overrides from a series shift', async () => {
		const f = fixture({ [eventUrl]: series });
		await f.run('update', { eventUrl, recurrenceId: slot, summary: 'Moved' });
		await expect(
			f.run('update', {
				eventUrl,
				entireSeries: true,
				start: '2027-03-22T10:00:00',
				end: '2027-03-22T11:00:00',
			}),
		).rejects.toThrow(/exceptions/);
		expect(f.writes).toHaveLength(1);
	});
	it.each([{ timezone: 'Asia/Tokyo' }, { allDay: true }])(
		'rejects a date option without dates %#',
		async (additionalFields) => {
			const f = fixture();
			await expect(f.run('update', { eventUrl, additionalFields })).rejects.toThrow(
				/Start and End/,
			);
			expect(f.writes).toHaveLength(0);
		},
	);
	it('checks exact UIDs after a partial text match', async () => {
		const f = fixture({
			[eventUrl]: raw.replace('UID:e', 'UID:team-meeting-old'),
			[calendar + 'm.ics']: raw.replace('UID:e', 'UID:meeting'),
		});
		expect((await f.run('get', { uid: 'meeting' }))[0].uid).toBe('meeting');
		await expect(f.run('get', { uid: 'meet' })).rejects.toThrow();
	});
	const badUrl = calendar + 'bad.ics';
	const bad = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR';
	it('isolates bad resources in listings and fails closed for availability', async () => {
		const f = fixture({ [badUrl]: bad, [eventUrl]: raw });
		const [out] = await f.run('getAll', { calendarError: 'warn', aggregate: true });
		expect(out).toMatchObject({
			complete: false,
			calendarsFailed: 0,
			warnings: [{ url: badUrl, code: 'INVALID_CALENDAR_OBJECT' }],
		});
		expect(out.events).toHaveLength(1);
		await expect(f.run('check', { resource: 'availability' })).rejects.toThrow();
		await expect(f.run('getAll', { calendarError: 'stop' })).rejects.toThrow();
	});
	it('keeps the previous UID for a broken resource until a repair arrives', async () => {
		const f = fixture({ [badUrl]: bad, [eventUrl]: raw });
		const warn = vi.fn();
		const ctx = { ...f.ctx, logger: { warn } } as any;
		const first = await changes(ctx, calendar, {
			entries: { [badUrl]: { etag: 'old', uid: 'known' } },
		});
		expect(first.output.map((x) => x.change)).toEqual(['created']);
		// The path can name the account, so only the file name is logged.
		expect(warn).toHaveBeenCalledWith('Skipping invalid calendar object: bad.ics');
		expect(first.snapshot.entries[badUrl].uid).toBe('known');
		f.store[badUrl] = raw.replace('UID:e', 'UID:known');
		const original = f.req.getMockImplementation()!;
		f.req.mockImplementation(async (n, o) => {
			const response = await original(n, o);
			response.body = response.body.replace('"t"', '"new"');
			return response;
		});
		expect((await changes(ctx, calendar, first.snapshot)).output).toMatchObject([
			{ change: 'updated', uid: 'known' },
		]);
	});
	it('uses a sync report and three multigets for 300 new events', async () => {
		const f = fixture({});
		const urls = Array.from({ length: 300 }, (_, i) => '/a/' + i + '.ics');
		const row = (href: string, data = '') =>
			'<d:response><d:href>' +
			href +
			'</d:href><d:propstat><d:prop><d:getetag>"t"</d:getetag>' +
			data +
			'</d:prop></d:propstat></d:response>';
		f.req.mockImplementation(async (_, o) => {
			if (o.body.includes('sync-collection'))
				return ok(
					wrap(urls.map((url) => row(url)).join('') + '<d:sync-token>token</d:sync-token>'),
				);
			expect(o.body).toContain('calendar-multiget');
			const batch = urls.filter((url) => o.body.includes('<d:href>' + url + '</d:href>'));
			expect(batch).toHaveLength(100);
			return ok(
				wrap(
					batch
						.map((url) =>
							row(
								url,
								'<c:calendar-data><![CDATA[' +
									raw.replace('UID:e', 'UID:' + url) +
									']]></c:calendar-data>',
							),
						)
						.join(''),
				),
			);
		});
		const { output } = await changes(f.ctx as any, calendar, undefined, true);
		expect(new Set(output.map((x) => x.uid)).size).toBe(300);
		expect(f.req).toHaveBeenCalledTimes(4);
	});
	it('falls back to individual GETs if multiget is unavailable', async () => {
		const f = fixture({ [eventUrl]: raw, [badUrl]: trip });
		const original = f.req.getMockImplementation()!;
		f.req.mockImplementation(async (n, o) =>
			o.body?.includes('calendar-multiget') ? ok('', 405) : original(n, o),
		);
		expect((await changes(f.ctx as any, calendar, undefined, true)).output).toHaveLength(2);
		expect(f.req.mock.calls.filter(([, o]) => o.method === 'GET')).toHaveLength(2);
	});
	it.each([404, 422, 500])('reads events one by one if multiget fails with %i', async (status) => {
		const f = fixture({ [eventUrl]: raw, [badUrl]: trip });
		const original = f.req.getMockImplementation()!;
		f.req.mockImplementation(async (n, o) =>
			o.body?.includes('calendar-multiget') ? ok('', status) : original(n, o),
		);
		expect((await changes(f.ctx as any, calendar, undefined, true)).output).toHaveLength(2);
	});
	it.each([401, 429, 503])('retries the poll later if multiget fails with %i', async (status) => {
		const f = fixture({ [eventUrl]: raw, [badUrl]: trip });
		const original = f.req.getMockImplementation()!;
		f.req.mockImplementation(async (n, o) =>
			o.body?.includes('calendar-multiget') ? ok('', status) : original(n, o),
		);
		await expect(changes(f.ctx as any, calendar, undefined, true)).rejects.toThrow();
		expect(f.req.mock.calls.some(([, o]) => o.method === 'GET')).toBe(false);
	});
	describe.each([true, false])('an event the server refuses, sync tokens %s', (tokens) => {
		const row = (url: string, etag: string, data = '') =>
			'<d:response><d:href>' +
			url +
			'</d:href><d:propstat><d:prop><d:getetag>' +
			etag +
			'</d:getetag>' +
			data +
			'</d:prop></d:propstat></d:response>';
		/** A server with one refused event. Sync reports list only what changed. */
		function refusing(status: number) {
			const events: Record<string, { etag: string; data?: string }> = {
				[eventUrl]: { etag: 'a', data: raw },
				[badUrl]: { etag: 'b' },
			};
			let changed = Object.keys(events);
			const f = fixture({});
			const warn = vi.fn();
			f.req.mockImplementation(async (_, o) => {
				if (o.method === 'GET') {
					const data = events[o.url]?.data;
					return data ? ok(data, 200) : ok('', events[o.url] ? status : 404);
				}
				if (o.body.includes('sync-collection')) {
					if (!tokens) return ok('', 405);
					const full = o.body.includes('<d:sync-token></d:sync-token>');
					const rows = (full ? Object.keys(events) : changed).map((url) =>
						events[url]
							? row(url, events[url].etag)
							: '<d:response><d:href>' +
								url +
								'</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response>',
					);
					changed = [];
					return ok(wrap(rows.join('') + '<d:sync-token>t</d:sync-token>'));
				}
				if (o.body.includes('calendar-multiget')) return ok('', 501);
				return ok(
					wrap(
						Object.entries(events)
							.map(([url, e]) => row(url, e.etag))
							.join(''),
					),
				);
			});
			let snapshot: any;
			return {
				warn,
				touch: (url: string, value?: { etag: string; data?: string }) => {
					if (value) events[url] = value;
					else delete events[url];
					changed.push(url);
				},
				allow: (url: string, data: string) => (events[url].data = data),
				next: async () => {
					const ctx = { ...f.ctx, logger: { warn } } as any;
					const result = await changes(ctx, calendar, snapshot);
					snapshot = JSON.parse(JSON.stringify(result.snapshot));
					return result.output.map((x) => [x.change, x.uid]);
				},
			};
		}
		it.each([403, 404, 410])('does not hold back other events after %i', async (status) => {
			const s = refusing(status);
			expect(await s.next()).toEqual([]);
			s.touch(eventUrl, { etag: 'a2', data: raw });
			expect(await s.next()).toEqual([['updated', 'e']]);
			expect(await s.next()).toEqual([]);
			expect(s.warn).toHaveBeenCalledTimes(1);
			expect(s.warn).toHaveBeenCalledWith(
				'Skipping calendar object refused with ' + status + ': bad.ics',
			);
		});
		it('reports the event once it becomes readable without a new ETag', async () => {
			const s = refusing(403);
			await s.next();
			s.allow(badUrl, raw.replace('UID:e', 'UID:private'));
			expect(await s.next()).toEqual([['created', 'private']]);
			expect(await s.next()).toEqual([]);
		});
		it('keeps the UID of an event that is refused later and then deleted', async () => {
			const s = refusing(403);
			await s.next();
			s.touch(eventUrl, { etag: 'a2' });
			expect(await s.next()).toEqual([]);
			s.touch(eventUrl);
			expect(await s.next()).toEqual([['deleted', 'e']]);
		});
		it.each([401, 429, 500, 503])('still fails the poll on %i', async (status) => {
			await expect(refusing(status).next()).rejects.toThrow();
		});
	});
	it('resets the global regex for each calendar', async () => {
		const f = fixture();
		const row = (url: string, p: string) =>
			'<d:response><d:href>' +
			url +
			'</d:href><d:propstat><d:prop>' +
			p +
			'</d:prop></d:propstat></d:response>';
		f.req.mockImplementation(async (_, o) =>
			ok(
				wrap(
					o.body.includes('current-user-principal')
						? row(
								'/',
								'<d:current-user-principal><d:href>/home/</d:href></d:current-user-principal>',
							)
						: o.body.includes('calendar-home-set')
							? row(
									'/home/',
									'<c:calendar-home-set><d:href>/home/cal/</d:href></c:calendar-home-set>',
								)
							: ['Holiday 1', 'Holiday 2', 'Work']
									.map((name, i) =>
										row(
											'/home/cal/' + i + '/',
											'<d:displayname>' +
												name +
												'</d:displayname><d:resourcetype><c:calendar/></d:resourcetype>',
										),
									)
									.join(''),
				),
			),
		);
		const ctx = {
			...f.ctx,
			getCredentials: async () => ({
				...(await f.ctx.getCredentials()),
				calendarBlockList: '/holiday/gi',
			}),
		};
		expect(
			(await discoverCalendars.call(ctx as any, server, 'demo')).map((c) => c.displayName),
		).toEqual(['Work']);
	});
});
