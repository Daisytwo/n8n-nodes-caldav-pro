import { describe, it, expect, vi, afterEach } from 'vitest';
import { CalDav } from '../nodes/CalDav/CalDav.node';
import { CalDavTrigger } from '../nodes/CalDav/CalDavTrigger.node';
import { buildICalEvent, parseICalEvent } from '../nodes/CalDav/GenericFunctions';
import { relativeWindow } from '../nodes/CalDav/helpers/window';
import { changes } from '../nodes/CalDav/transport/changes';
import { NodeHelpers } from 'n8n-workflow';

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
		expect(f.store[moved.newUrl]).not.toMatch(/RRULE|RECURRENCE-ID/);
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
		await expect(f.run('delete', { uid: 'bad' })).rejects.toThrow('Stored UID');
		expect(f.writes).toEqual([]);
	});
	it('selects the calendar failure default for each node version', () => {
		const d = new CalDav().description;
		for (const typeVersion of [1, 2]) {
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
	it('does not silently write a stale destination when copying fails', async () => {
		const f = fixture();
		f.req.mockResolvedValueOnce(ok(raw, 200)).mockResolvedValueOnce(ok('', 412));
		await expect(f.run('move', { eventUrl, targetCalendar: other })).rejects.toThrow(
			'already exists',
		);
		expect(f.req.mock.calls.map(([, o]) => o.method)).toEqual(['GET', 'PUT']);
	});
});
