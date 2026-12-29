import { describe, expect, it } from 'vitest';
import {
	readInvitation,
	decide,
	previewWindows,
	busyWindows,
} from '../nodes/CalDav/helpers/invitation';
import {
	expandCalendarObject,
	invitationResources,
	workflowDate,
} from '../nodes/CalDav/GenericFunctions';
import { CalDav } from '../nodes/CalDav/CalDav.node';
import { calDavServer, event as storedEvent, work } from './server';
import { HOST_ZONES, withTZ } from './helpers';
const tz = 'Europe/Berlin';
const at = 'DTSTART;TZID=Europe/Berlin:20370327T100000\r\nDTEND;TZID=Europe/Berlin:20370327T110000';
const event = (seq = 0, fields = at, uid = 'abc') =>
	[
		'BEGIN:VEVENT',
		'UID:' + uid,
		'SEQUENCE:' + seq,
		'DTSTAMP:20370101T000000Z',
		'ORGANIZER:mailto:owner@example.org',
		'SUMMARY:Test',
		fields,
		'END:VEVENT',
	]
		.filter(Boolean)
		.join('\r\n');
const make = (body: string, method = 'REQUEST') =>
	['BEGIN:VCALENDAR', 'VERSION:2.0', 'METHOD:' + method, body, 'END:VCALENDAR', ''].join('\r\n');
const inv = (body: string, method?: string) => readInvitation(make(body, method), tz);
const basic = decide(inv(event())).body!;
const series = event(2, at + '\r\nRRULE:FREQ=DAILY;COUNT=4');
const repeat = decide(inv(series)).body!;
const slot = 'RECURRENCE-ID;TZID=Europe/Berlin:20370328T100000';
const moved = event(3, slot + '\r\nDTSTART:20370328T133000Z\r\nDTEND:20370328T143000Z');
const span = { start: Date.parse('2037-03-26'), end: Date.parse('2037-03-31') };
const starts = (raw: string) =>
	busyWindows(raw, tz, span).map((w) => new Date(w.start).toISOString().slice(5, 16));
describe('Calendar invitations', () => {
	it('exposes separate preview and apply actions', () => {
		const ops = new CalDav().description.properties.find(
			(p) => p.name === 'operation' && p.displayOptions?.show?.resource?.includes('event'),
		);
		expect(ops?.options).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ value: 'previewInvitation' }),
				expect.objectContaining({ value: 'applyInvitation' }),
			]),
		);
	});
	it('copies a personal event without scheduling or imported alarms', () => {
		const result = decide(
			inv(
				event(
					1,
					at +
						'\r\nATTENDEE:mailto:demo@example.org\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\nEND:VALARM',
				),
			),
		);
		expect(result.action).toBe('create');
		expect(result.body).not.toMatch(/METHOD:|ATTENDEE:|BEGIN:VALARM|\r\nORGANIZER:/);
		expect(result.body).toContain('X-N8N-INVITATION-ORGANIZER:mailto:owner@example.org');
	});
	it('ignores a replay and applies a higher sequence', () => {
		expect(decide(inv(event()), basic).reason).toBe('alreadyCurrent');
		const update = decide(inv(event(1)), basic);
		expect(update.action).toBe('update');
		expect(decide(inv(event()), update.body).reason).toBe('stale');
	});
	it('permits a cancellation without a DTSTART and ignores a missing event', () => {
		const cancel = inv(event(1, ''), 'CANCEL');
		expect(decide(cancel, basic).action).toBe('delete');
		expect(decide(cancel).reason).toBe('alreadyAbsent');
	});
	it('never replaces an unrelated calendar entry or organizer', () => {
		expect(decide(inv(event(2)), make(event())).reason).toBe('unmanagedOrDifferentOrganizer');
		expect(decide(inv(event(3).replace('owner@', 'other@'), 'CANCEL'), basic).reason).toBe(
			'unmanagedOrDifferentOrganizer',
		);
	});
	it('rejects mixed UIDs and ambiguous masters', () => {
		for (const next of [event(), event(0, at, 'other')])
			expect(() => inv(event() + '\r\n' + next)).toThrow(/Ambiguous/);
	});
	it('ignores neither an unknown method nor a missing organizer', () => {
		expect(() => inv(event(), 'REPLY')).toThrow(/Expected/);
		expect(() => inv(event().replace('ORGANIZER', 'OTHER'))).toThrow(/organizer/);
	});
	it('checks daylight saving changes in the calendar time zone', () => {
		expect(starts(repeat)).toEqual(['03-27T09:00', '03-28T09:00', '03-29T08:00', '03-30T08:00']);
	});
	it('maps all-day dates to exclusive local midnights', () => {
		const days = decide(inv(event(1, 'DTSTART;VALUE=DATE:20370329\r\nDTEND;VALUE=DATE:20370330')));
		const [w] = busyWindows(days.body!, tz, span);
		expect(w.end - w.start).toBe(23 * 3600000);
	});
	it('does not count transparent or cancelled entries as busy', () => {
		for (const extra of ['STATUS:CANCELLED', 'TRANSP:TRANSPARENT'])
			expect(busyWindows(make(event(1, at + '\r\n' + extra)), tz, span)).toEqual([]);
	});
	it('preserves moved occurrences when the master and exceptions arrive together', () => {
		const group = inv(series + '\r\n' + moved);
		const plan = decide(group);
		expect(plan.series).toBe(true);
		expect(starts(plan.body!)).toEqual([
			'03-27T09:00',
			'03-28T13:30',
			'03-29T08:00',
			'03-30T08:00',
		]);
		expect(previewWindows(group, plan).windows).toHaveLength(4);
	});
	it('changes and cancels one occurrence without deleting the master', () => {
		const changed = decide(inv(moved), repeat);
		expect(changed.action).toBe('updateOccurrence');
		expect(previewWindows(inv(moved), changed).windows).toHaveLength(1);
		const cancel = decide(inv(event(4, slot), 'CANCEL'), changed.body);
		expect(cancel.action).toBe('cancelOccurrence');
		expect(starts(cancel.body!)).toEqual(['03-27T09:00', '03-29T08:00', '03-30T08:00']);
		expect(decide(inv(moved), cancel.body).reason).toBe('alreadyCurrent');
		const restored = decide(inv(moved.replace('SEQUENCE:3', 'SEQUENCE:5')), cancel.body);
		expect(starts(restored.body!)).toContain('03-28T13:30');
	});
	it('does not create orphan exceptions or invent missing slots', () => {
		expect(decide(inv(moved)).reason).toBe('missingSeries');
		expect(() => decide(inv(moved.replace('20370328T100000', '20370428T100000')), repeat)).toThrow(
			/not part/,
		);
	});
	it('holds back series changes that would orphan an existing override', () => {
		const changed = decide(inv(moved), repeat);
		const next = series.replace('SEQUENCE:2', 'SEQUENCE:4').replace('DAILY', 'WEEKLY');
		expect(decide(inv(next), changed.body).reason).toBe('seriesWithDetachedOverrides');
	});
	it('rejects an older cancellation than the last edited instance', () => {
		expect(decide(inv(event(2, ''), 'CANCEL'), decide(inv(moved), repeat).body).reason).toBe(
			'stale',
		);
	});
	it('rejects high frequency series instead of treating them as free', () => {
		expect(() => decide(inv(series.replace('DAILY', 'SECONDLY')))).toThrow(/frequency/);
	});
	it('distinguishes an empty calendar from a failed report', () => {
		const url = 'https://calendar.test/work/';
		expect(invitationResources('<d:multistatus xmlns:d="DAV:"/>', url)).toEqual([]);
		expect(() => invitationResources('<html/>', url)).toThrow();
		expect(() =>
			invitationResources('<multistatus><response><href>/x</href></response></multistatus>', url),
		).toThrow();
	});
});
it('accepts a newer timestamp at the same sequence but not a replay', () => {
	const revision = inv(event().replace('20370101T', '20370102T'));
	const update = decide(revision, basic);
	expect(update.action).toBe('update');
	expect(decide(revision, update.body).reason).toBe('alreadyCurrent');
});
it('keeps a series when an older full cancellation follows a newer exclusion', () => {
	const excluded = decide(inv(event(4, slot), 'CANCEL'), repeat);
	expect(decide(inv(event(3, ''), 'CANCEL'), excluded.body).reason).toBe('stale');
});
it('rejects ambiguous properties and mixed dates', () => {
	expect(() => inv(event(2, at + '\r\nSEQUENCE:1'))).toThrow(/Ambiguous/);
	expect(() => inv(event(1, 'DTSTART;VALUE=DATE:20370329\r\nDTEND:20370330T010000Z'))).toThrow(
		/Mixed date/,
	);
});

it('retains all editor versions and scopes the review fields to the right operations', () => {
	const node = new CalDav().description;
	expect(node.version).toEqual([1, 2, 3]);
	expect(node.defaultVersion).toBe(3);
	for (const name of [
		'invitationIcs',
		'reviewId',
		'approved',
		'allowDelete',
		'allowConflicts',
		'entireSeries',
		'dryRun',
		'returnFullEvent',
	]) {
		const fields = node.properties.filter(
			(p) => p.name === name && p.displayOptions?.show?.resource?.includes('event'),
		);
		expect(fields.some((f) => f.displayOptions?.show?.operation?.includes('applyInvitation'))).toBe(
			true,
		);
		expect(
			fields.some((f) => f.displayOptions?.show?.operation?.includes('previewInvitation')),
		).toBe(name === 'invitationIcs');
	}
});

it('preserves the independent 4.1 calendar, task, and availability actions', () => {
	const node = new CalDav().description;
	const operations = (resource: string) =>
		node.properties
			.find((p) => p.name === 'operation' && p.displayOptions?.show?.resource?.includes(resource))
			?.options?.map((o) => ('value' in o ? o.value : ''));
	expect(operations('event')).toEqual(
		expect.arrayContaining([
			'create',
			'get',
			'getAll',
			'getNext',
			'search',
			'update',
			'delete',
			'move',
			'duplicate',
			'upsert',
			'import',
			'export',
			'respond',
			'previewInvitation',
			'applyInvitation',
		]),
	);
	expect(operations('availability')).toEqual(
		expect.arrayContaining(['check', 'busy', 'conflicts', 'slots']),
	);
	expect(operations('task')).toEqual(
		expect.arrayContaining(['createTask', 'list', 'complete', 'edit', 'deleteTask']),
	);
});

describe('the same times as the calendar', () => {
	const file = work + 'busy.ics';
	const preview = (dav: ReturnType<typeof calDavServer>, start: string, end: string) =>
		dav
			.run('previewInvitation', {
				invitationIcs: make(event(0, `DTSTART:${start}\r\nDTEND:${end}`)),
			})
			.then(([plan]) => plan);
	const check = (dav: ReturnType<typeof calDavServer>, timeMin: string, timeMax: string) =>
		dav
			.run('check', { resource: 'availability', timeMin, timeMax })
			.then(([result]) => result.available);

	it('blocks the whole local day for an all-day event', async () => {
		const day = storedEvent('d', 'DTSTART;VALUE=DATE:20310714', 'DTEND;VALUE=DATE:20310715');
		const dav = calDavServer({
			files: { [file]: day },
			// Servers compare whole days in UTC.
			answer: ({ body }) => {
				const range = /time-range start="(\w+)" end="(\w+)"/.exec(body);
				return range && !(range[1] < '20310715T000000Z' && range[2] > '20310714T000000Z')
					? { statusCode: 207, body: '<multistatus/>' }
					: undefined;
			},
		});
		// Half past midnight in Berlin is still the day before in UTC.
		expect((await preview(dav, '20310713T223000Z', '20310713T225000Z')).conflicts).toHaveLength(1);
		expect(await check(dav, '2031-07-13T22:30:00Z', '2031-07-13T22:50:00Z')).toBe(false);
		expect((await preview(dav, '20310714T223000Z', '20310714T225000Z')).conflicts).toEqual([]);
		expect(await check(dav, '2031-07-14T22:30:00Z', '2031-07-14T22:50:00Z')).toBe(true);
	});
	it.each([
		['two time zones', ['DTSTART;TZID=Europe/Berlin:20310326T100000', 'DTEND;TZID=America/New_York:20310326T130000']],
		['a duration in days', ['DTSTART;TZID=Europe/Berlin:20310326T220000', 'DURATION:P1DT2H']],
		['times without a zone', ['DTSTART:20310326T100000', 'DTEND:20310326T113000']],
		['whole days', ['DTSTART;VALUE=DATE:20310326', 'DTEND;VALUE=DATE:20310328']],
		['cancelled dates', ['DTSTART:20310326T090000Z', 'DURATION:PT1H', 'EXDATE:20310402T090000Z', 'EXDATE:20310402T090000Z']],
	])('agrees on a series with %s across a clock change', (_name, lines) => {
		const ics = storedEvent('s', ...lines, 'RRULE:FREQ=WEEKLY;COUNT=3');
		const [from, to] = [new Date('2031-03-01'), new Date('2031-05-01')];
		const midnight = (date: string) =>
			date.length > 10 ? Date.parse(date) : +workflowDate(date, tz);
		for (const host of HOST_ZONES)
			withTZ(host, () => {
				const listed = expandCalendarObject(ics, '', '', from, to, tz, true);
				expect(listed.length).toBeGreaterThan(1);
				expect(busyWindows(ics, tz, { start: +from, end: +to })).toEqual(
					listed.map((e) => ({ start: midnight(e.start!), end: midnight(e.end!) })),
				);
			});
	});
	it('leaves a time without a zone without one', () => {
		for (const zone of ['UTC', tz]) {
			const floating = event(2, 'DTSTART:20370327T100000\r\nRRULE:FREQ=DAILY;COUNT=4');
			const plan = decide(readInvitation(make(floating), zone));
			const cancel = event(3, 'RECURRENCE-ID:20370328T100000');
			const next = decide(readInvitation(make(cancel, 'CANCEL'), zone), plan.body);
			expect(next.body).toMatch(/^DTSTART:20370327T100000\r$/m);
			expect(next.body).toMatch(/^EXDATE;X-N8N-SEQUENCE=3:20370328T100000\r$/m);
		}
	});
	it('stores the definition of every time zone', () => {
		expect(basic).toMatch(/BEGIN:VTIMEZONE[^]*TZID:Europe\/Berlin[^]*BEGIN:DAYLIGHT/);
	});
	it('ignores the dates of a cancelled series, but not a date that still takes place', () => {
		const cancelled = series.replace('SUMMARY', 'STATUS:CANCELLED\r\nSUMMARY');
		expect(starts(make(cancelled + '\r\n' + moved))).toEqual(['03-28T13:30']);
	});
	it('asks a person about a time zone that nobody can explain', () => {
		const unknown = event(0, at.replaceAll('Europe/Berlin', 'Office'));
		expect(() => inv(unknown)).toThrow('Unresolved invitation time zone');
	});
	it('accepts the target calendar in another spelling', async () => {
		const calendar = 'https://dav.example.org/cal/me%40x/';
		const dav = calDavServer({ calendars: { [calendar]: 'Me' } });
		const invitationIcs = make(event());
		const [plan] = await dav.run('previewInvitation', {
			calendar: 'https://dav.example.org/cal/me@x',
			invitationIcs,
		});
		expect(plan).toMatchObject({ action: 'create', calendar, status: 'preview' });
	});
});
