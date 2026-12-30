// Local integration test. Only disposable collections on a loopback test instance.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { CalDav } from '../dist/nodes/CalDav/CalDav.node.js';
import { CalDavTrigger } from '../dist/nodes/CalDav/CalDavTrigger.node.js';

const next = process.argv.includes('--nextcloud');
const origin = next ? 'http://127.0.0.1:8080' : 'http://127.0.0.1:5232';
const serverUrl = origin + (next ? '/remote.php/dav/' : '/');
const username = 'fixture';
const password = process.env.TEST_DAV_PASSWORD || 'local-fixture';
const home = serverUrl + (next ? 'calendars/' : '') + username + '/';
const credentials = { username, password, serverUrl };
/** An event for which the server cannot do everything: no MOVE, no DELETE, no ETag for a copy. */
let stuck;
const request = async (_name, { method, url, body, headers }) => {
	assert.equal(new URL(url).origin, origin);
	if (stuck === url && ['MOVE', 'DELETE'].includes(method))
		return { statusCode: method === 'MOVE' ? 405 : 403, headers: {}, body: '' };
	const r = await fetch(url, {
		method,
		headers: {
			...headers,
			Authorization: 'Basic ' + Buffer.from(username + ':' + password).toString('base64'),
		},
		body,
		redirect: 'manual',
	});
	const data = await r.text();
	if (r.status >= 400) console.log(method, r.status, data.slice(0, 200));
	const { etag, ...answer } = Object.fromEntries(r.headers);
	if (etag && !(stuck && method === 'PUT')) answer.etag = etag;
	return { statusCode: r.status, headers: answer, body: data };
};
const calendars = [];
const state = {};
const history = {};
let typeVersion = 1;
const ctx = {
	getWorkflowStaticData: () => history,
	getNode: () => ({ name: 'Test', type: 'calDav', typeVersion, id: 'a' }),
	getCredentials: async () => credentials,
	getInputData: () => [{ json: {} }],
	getTimezone: () => 'Europe/Berlin',
	continueOnFail: () => false,
	helpers: { httpRequestWithAuthentication: request },
};
async function run(operation, extra = {}) {
	const params = { resource: 'event', calendar: calendars[0], operation, ...extra };
	const [items] = await new CalDav().execute.call({
		...ctx,
		getNodeParameter: (name, i, fallback) => params[name] ?? fallback,
	});
	return items.map((x) => x.json);
}
const poll = () =>
	new CalDavTrigger().poll.call({
		...ctx,
		getNodeParameter: (key, fallback) => (key === 'calendar' ? calendars[0] : fallback),
		getWorkflowStaticData: () => state,
		getMode: () => 'trigger',
	});
try {
	await request('', { method: 'PROPFIND', url: home, headers: { Depth: '0' } });
	for (let i = 0; i < 2; i++) {
		const url = home + 'test-' + randomUUID() + '/';
		const res = await request('', {
			method: 'MKCALENDAR',
			url,
			headers: { 'Content-Type': 'application/xml' },
			body:
				'<c:mkcalendar xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:d="DAV:"><d:set><d:prop><d:displayname>Fixture ' +
				i +
				'</d:displayname></d:prop></d:set></c:mkcalendar>',
		});
		assert.equal(res.statusCode, 201);
		calendars.push(url);
	}
	const all = await run('getAll', { resource: 'calendar' });
	assert.ok(calendars.every((c) => all.some((a) => a.url === c)));
	console.log('Discovery and two temporary calendars OK');
	assert.equal(await poll(), null);
	const input = {
		summary: 'Test',
		start: '2027-03-24T11:00:00+01:00',
		end: '2027-03-24T12:00:00+01:00',
		externalId: randomUUID(),
		returnFullEvent: true,
		additionalFields: { timezone: 'Europe/Berlin' },
	};
	const [event] = await run('upsert', input);
	assert.equal(event.uid, input.externalId);
	assert.equal((await poll())[0][0].json.change, 'created');
	assert.equal(await poll(), null);
	const [edit] = await run('upsert', { ...input, summary: 'Updated' });
	assert.equal(edit.url, event.url);
	assert.equal((await poll())[0][0].json.change, 'updated');
	const [avail] = await run('check', {
		resource: 'availability',
		additionalCalendars: [calendars[1]],
		timeMin: input.start,
		timeMax: input.end,
	});
	assert.equal(avail.available, false);
	assert.equal(avail.conflictCount, 1);
	const [move] = await run('move', { eventUrl: edit.url, targetCalendar: calendars[1] });
	assert.equal((await poll())[0][0].json.change, 'deleted');
	assert.equal(
		(await run('get', { calendar: calendars[1], eventUrl: move.newUrl }))[0].summary,
		'Updated',
	);
	console.log('Upsert, availability, trigger and move OK');
	const [series] = await run('create', {
		...input,
		additionalFields: { timezone: 'Europe/Berlin', rrule: 'FREQ=WEEKLY;COUNT=3' },
	});
	const window = {
		timeMin: '2027-03-23T00:00:00Z',
		timeMax: '2027-04-15T00:00:00Z',
		returnAll: true,
	};
	const dates = await run('getAll', window);
	assert.equal(dates.length, 3);
	const occurrence = { eventUrl: series.url, recurrenceId: dates[1].recurrenceId };
	await run('update', { ...occurrence, summary: 'Single' });
	const [moved] = await run('move', { ...occurrence, targetCalendar: calendars[1] });
	assert.equal((await run('getAll', window)).length, 2);
	assert.equal(
		(await run('get', { calendar: calendars[1], eventUrl: moved.newUrl }))[0].summary,
		'Single',
	);
	console.log('Series across DST, exception and single occurrence move OK');

	const [pending] = await run('delete', { eventUrl: series.url, entireSeries: true, dryRun: true });
	assert.equal(pending.changesApplied, false);
	const [copy] = await run('duplicate', {
		eventUrl: series.url,
		targetCalendar: calendars[1],
		entireSeries: true,
	});
	const [exported] = await run('export', { calendar: calendars[1], eventUrl: copy.newUrl });
	const [imported] = await run('import', { ics: exported.ics });
	assert.equal(imported.uid, copy.uid);
	const [linked] = await run('create', {
		...input,
		additionalFields: { attachments: 'https://example.org/plan.pdf' },
	});
	assert.deepEqual(linked.attachments, ['https://example.org/plan.pdf']);
	console.log('Dry run, series duplication, ICS transfer and attachment OK');
	const task = { resource: 'task', taskTitle: 'Test task', due: input.start };
	const [todo] = await run('createTask', task);
	const list = await run('list', task);
	assert.ok(list.some((item) => item.uid === todo.uid));
	const [done] = await run('complete', { ...task, taskUrl: todo.url });
	assert.equal(done.status, 'COMPLETED');
	const [postponed] = await run('edit', { ...task, taskUrl: todo.url, due: '2027-03-25' });
	assert.equal(postponed.due, '2027-03-25');
	const reread = (await run('list', task)).find((item) => item.uid === todo.uid);
	assert.equal(reread.due, '2027-03-25');
	await run('deleteTask', { ...task, taskUrl: todo.url });
	console.log('Task creation, listing, editing, completion and deletion OK');

	for (const day of ['2027-05-10', '2027-05-11'])
		await run('create', {
			summary: day,
			start: day,
			end: day,
			additionalFields: { allDay: true },
		});
	const onDay = async (timeMin, timeMax) =>
		(await run('getAll', { timeMin, timeMax, returnAll: true })).map((item) => item.summary);
	assert.deepEqual(await onDay('2027-05-10', '2027-05-11'), ['2027-05-10']);
	assert.deepEqual(await onDay('2027-05-11', '2027-05-12'), ['2027-05-11']);
	assert.deepEqual(await onDay('2027-05-12', '2027-05-13'), []);
	assert.deepEqual(await onDay('2027-05-11T00:10:00', '2027-05-11T00:20:00'), ['2027-05-11']);
	console.log('All-day events by local day OK');

	const before = (await run('getAll', { resource: 'calendar' })).length;
	for (const eventUrl of [calendars[1], calendars[1].slice(0, -1)])
		await assert.rejects(run('delete', { eventUrl }), /points to a calendar/);
	assert.equal((await run('getAll', { resource: 'calendar' })).length, before);
	console.log('Calendar address refused as event OK');

	const uid = randomUUID();
	const invitationIcs = [
		'BEGIN:VCALENDAR',
		'VERSION:2.0',
		'PRODID:-//Test//EN',
		'METHOD:REQUEST',
		'BEGIN:VEVENT',
		'UID:' + uid,
		'ORGANIZER:mailto:demo@example.test',
		'SEQUENCE:1',
		'DTSTAMP:20260915T100000Z',
		'DTSTART:20370601T120000Z',
		'DTEND:20370601T124500Z',
		'SUMMARY:Calendar review',
		'END:VEVENT',
		'END:VCALENDAR',
		'',
	].join('\r\n');
	const review = async (ics) => (await run('previewInvitation', { invitationIcs: ics }))[0];
	const apply = async (plan, options = {}) =>
		(
			await run('applyInvitation', {
				invitationIcs: plan.invitationIcs,
				reviewId: plan.reviewId,
				approved: true,
				...options,
			})
		)[0];
	const plan = await review(invitationIcs);
	assert.equal(plan.action, 'create');
	assert.equal((await apply(plan, { approved: false })).status, 'declined');
	assert.equal((await apply(plan, { dryRun: true })).changesApplied, false);
	assert.equal((await review(invitationIcs)).action, 'create');
	const saved = await apply(plan, { returnFullEvent: true });
	assert.equal(saved.uid, uid);
	assert.equal(saved.summary, 'Calendar review');
	assert.equal((await review(invitationIcs)).reason, 'alreadyCurrent');
	const updated = invitationIcs
		.replace('SEQUENCE:1', 'SEQUENCE:2')
		.replace('Calendar review', 'Updated meeting');
	const revision = await review(updated);
	assert.equal(revision.action, 'update');
	assert.equal((await apply(revision, { returnFullEvent: true })).summary, 'Updated meeting');
	const removal = await review(updated.replace('METHOD:REQUEST', 'METHOD:CANCEL'));
	assert.equal(removal.action, 'delete');
	assert.equal((await apply(removal, { allowDelete: true, dryRun: true })).status, 'dryRun');
	assert.equal((await apply(removal, { allowDelete: true })).applied, true);
	assert.equal((await review(invitationIcs)).reason, 'previouslyCancelled');
	console.log('Invitation approval, dry run, readback, update and cancellation OK');

	await assert.rejects(
		run('update', {
			eventUrl: series.url,
			entireSeries: true,
			start: '2027-03-24T12:00:00',
			end: '2027-03-24T13:00:00',
		}),
		/exceptions/,
	);
	assert.equal((await run('getAll', window)).filter((x) => x.uid === series.uid).length, 2);
	const flightId = randomUUID();
	const flight = await request('', {
		method: 'PUT',
		url: calendars[0] + flightId + '.ics',
		headers: { 'Content-Type': 'text/calendar', 'If-None-Match': '*' },
		body: [
			'BEGIN:VCALENDAR',
			'VERSION:2.0',
			'PRODID:-//Test//EN',
			'BEGIN:VEVENT',
			'UID:' + flightId,
			'DTSTAMP:20260915T100000Z',
			'DTSTART;TZID=Europe/Berlin:20270324T100000',
			'DTEND;TZID=America/New_York:20270324T130000',
			'SUMMARY:Flight',
			'END:VEVENT',
			'END:VCALENDAR',
			'',
		].join('\r\n'),
	});
	assert.equal(flight.statusCode, 201);
	const late = { timeMin: '2027-03-24T14:00:00Z', timeMax: '2027-03-24T15:00:00Z' };
	const arrival = (await run('getAll', late)).find((x) => x.uid === flightId);
	assert.equal(arrival?.end, '2027-03-24T17:00:00.000Z');
	assert.equal((await run('check', { resource: 'availability', ...late }))[0].available, false);
	const [summer] = await run('create', {
		summary: 'Summer',
		start: '2027-07-20T14:00:00',
		end: '2027-07-20T15:00:00',
		returnFullEvent: true,
	});
	assert.equal(summer.start, '2027-07-20T12:00:00.000Z');
	const updates = (await poll())[0].map((item) => item.json.uid);
	assert.ok(updates.includes(flightId) && updates.includes(summer.uid));
	console.log('Protected series, mixed timezones, workflow defaults and batched polling OK');

	const [abroad] = await run('create', {
		summary: 'New York',
		start: '2027-07-21T10:00:00',
		end: '2027-07-21T11:00:00',
		additionalFields: { timezone: 'America/New_York' },
	});
	const [later] = await run('update', {
		eventUrl: abroad.url,
		start: '2027-07-21T15:00:00',
		end: '2027-07-21T16:00:00',
		returnFullEvent: true,
	});
	assert.equal(later.startLocal, '2027-07-21T15:00:00-04:00');
	const [weekly] = await run('create', {
		summary: 'Weekly',
		start: '2027-03-24T16:00:00+01:00',
		end: '2027-03-24T17:00:00+01:00',
		additionalFields: { rrule: 'FREQ=WEEKLY;COUNT=2' },
	});
	assert.deepEqual(
		(await run('getAll', window)).filter((x) => x.uid === weekly.uid).map((x) => x.startLocal),
		['2027-03-24T16:00:00+01:00', '2027-03-31T16:00:00+02:00'],
	);
	console.log('Stored event zones and new series across DST OK');

	const shared = randomUUID();
	for (const uid of ['a-' + shared + '-old', shared])
		await run('create', {
			summary: uid,
			start: '2027-08-04T10:00:00',
			end: '2027-08-04T11:00:00',
			additionalFields: { uid },
		});
	assert.equal((await run('get', { uid: shared }))[0].uid, shared);
	const [renamed] = await run('update', { uid: shared, summary: 'Exact', returnFullEvent: true });
	assert.deepEqual([renamed.uid, renamed.summary], [shared, 'Exact']);
	assert.equal((await run('delete', { uid: shared }))[0].deleted, true);
	await assert.rejects(run('delete', { uid: shared }), /not found/);
	assert.equal(
		(await run('get', { uid: 'a-' + shared + '-old' }))[0].summary,
		'a-' + shared + '-old',
	);
	console.log('Exact UID lookup behind a near match OK');

	// Everything that version 3 of the node adds or changes.
	typeVersion = 3;
	const content = (uid, ...lines) =>
		['BEGIN:VEVENT', 'UID:' + uid, 'DTSTAMP:20260915T100000Z', ...lines, 'END:VEVENT'].join('\r\n');
	const file = (...events) =>
		['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', 'METHOD:PUBLISH', ...events]
			.concat('END:VCALENDAR', '')
			.join('\r\n');
	const [answered, floating, ending] = [randomUUID(), randomUUID(), randomUUID()];
	const june = { timeMin: '2027-06-01', timeMax: '2027-07-01', returnAll: true };
	const listed = async (calendar, id) =>
		(await run('getAll', { ...june, calendar })).filter(({ uid }) => uid === id);
	const added = await run('import', {
		ics: file(
			content(
				answered,
				'DTSTART:20270601T080000Z',
				'DTEND:20270601T090000Z',
				'SUMMARY:Answered',
				'ORGANIZER:mailto:boss@example.test',
				'ATTENDEE;PARTSTAT=ACCEPTED;CN=Anna:mailto:anna@example.test',
				'X-TEST:kept',
			),
			content(floating, 'DTSTART:20270602T100000', 'DTEND:20270602T110000', 'SUMMARY:Local'),
			// No VTIMEZONE and a last date in UTC, as many programs write it.
			content(
				ending,
				'DTSTART;TZID=Europe/Berlin:20270603T100000',
				'DTEND;TZID=Europe/Berlin:20270603T110000',
				'RRULE:FREQ=WEEKLY;UNTIL=20270617T080000Z',
				'SUMMARY:Ending',
			),
		),
	});
	assert.deepEqual(
		added.map(({ uid }) => uid),
		[answered, floating, ending],
	);
	assert.equal((await listed(calendars[0], floating))[0].startLocal, '2027-06-02T10:00:00+02:00');
	const weeks = await listed(calendars[0], ending);
	assert.deepEqual(
		weeks.map(({ startLocal }) => startLocal.slice(0, 10)),
		['2027-06-03', '2027-06-10', '2027-06-17'],
	);
	await run('delete', { eventUrl: added[2].url, recurrenceId: weeks[1].recurrenceId });
	assert.equal((await listed(calendars[0], ending)).length, 2);
	console.log('Import of several events, last date of a series and local times OK');

	await poll();
	const [same] = await run('update', { eventUrl: added[0].url, summary: 'Answered' });
	assert.deepEqual([same.unchanged, await poll()], [true, null]);
	await assert.rejects(
		run('delete', { calendar: calendars[1], eventUrl: added[0].url }),
		/different calendar/,
	);
	const [away] = await run('move', { eventUrl: added[0].url, targetCalendar: calendars[1] });
	assert.deepEqual(
		(await poll())[0].map(({ json }) => [json.change, json.uid]),
		[['deleted', answered]],
	);
	const there = { calendar: calendars[1], eventUrl: away.newUrl };
	assert.match((await run('export', there))[0].ics, /X-TEST:kept/);
	const [person] = (await run('get', there))[0].attendeeDetails;
	assert.deepEqual([person.name, person.response], ['Anna', 'ACCEPTED']);
	await assert.rejects(
		run('move', { ...there, eventUrl: added[1].url, targetCalendar: calendars[0] }),
		/different calendar/,
	);
	console.log('Unchanged update, calendar check and move with all properties OK');

	stuck = there.eventUrl;
	const back = { ...there, targetCalendar: calendars[0] };
	await assert.rejects(run('move', back), /nothing has changed/);
	stuck = undefined;
	assert.deepEqual(await listed(calendars[0], answered), []);
	assert.equal((await listed(calendars[1], answered)).length, 1);
	console.log('Copy taken back after a refused deletion OK');

	const [fair] = await run('create', {
		summary: 'Fair',
		start: '2027-06-20',
		end: '2027-06-20',
		returnFullEvent: true,
		additionalFields: {
			allDay: true,
			categories: 'Work, Customer',
			status: 'TENTATIVE',
			transparency: 'TRANSPARENT',
			reminders: { reminder: [{ minutesBefore: -540, action: 'DISPLAY' }] },
		},
	});
	assert.deepEqual(
		[fair.categories, fair.status, fair.transparency, fair.reminders[0].minutesBefore],
		[['Work', 'Customer'], 'TENTATIVE', 'TRANSPARENT', -540],
	);
	const [cleared] = await run('update', {
		eventUrl: fair.url,
		returnFullEvent: true,
		additionalFields: { reminders: {}, categories: '' },
	});
	assert.deepEqual([cleared.reminders, cleared.categories], [undefined, undefined]);
	console.log('Categories, status, free time and reminders after the start OK');

	const chore = { resource: 'task', taskTitle: 'Bill', due: '2027-06-10' };
	const [bill] = await run('createTask', {
		...chore,
		taskFields: { description: 'Number 7', priority: 1 },
	});
	const open = await run('list', { ...chore, taskStatus: 'open' });
	const found = open.find(({ uid }) => uid === bill.uid);
	assert.deepEqual([found.description, found.priority, found.due], ['Number 7', 1, '2027-06-10']);
	const [undated] = await run('edit', {
		resource: 'task',
		taskUrl: bill.url,
		taskFields: { removeDue: true },
	});
	assert.equal(undated.due, undefined);
	await run('complete', { resource: 'task', taskUrl: bill.url });
	assert.ok(!(await run('list', { ...chore, taskStatus: 'open' })).some((t) => t.uid === bill.uid));
	console.log('Task description, priority, status filter and removed due date OK');

	// An iPhone stores a reminder with the same moment as start, due date and alarm.
	const reminder = { resource: 'task', taskUrl: calendars[0] + randomUUID() + '.ics' };
	const phone = await request('', {
		method: 'PUT',
		url: reminder.taskUrl,
		headers: { 'Content-Type': 'text/calendar', 'If-None-Match': '*' },
		body: [
			'BEGIN:VCALENDAR',
			'VERSION:2.0',
			'PRODID:-//Test//EN',
			'BEGIN:VTODO',
			'UID:' + randomUUID(),
			'DTSTAMP:20260915T100000Z',
			'DTSTART;TZID=Europe/Berlin:20270611T140000',
			'DUE;TZID=Europe/Berlin:20270611T140000',
			'SUMMARY:Call',
			'BEGIN:VALARM',
			'ACTION:DISPLAY',
			'DESCRIPTION:Reminder',
			'TRIGGER;VALUE=DATE-TIME:20270611T120000Z',
			'END:VALARM',
			'END:VTODO',
			'END:VCALENDAR',
			'',
		].join('\r\n'),
	});
	assert.equal(phone.statusCode, 201);
	for (const due of ['2027-06-11T14:00:00', '2027-06-12T09:00:00', '2027-06-10'])
		await run('edit', { ...reminder, due, taskTitle: 'Call ' + due });
	const [call] = (await run('list', reminder)).filter(({ url }) => url === reminder.taskUrl);
	const moment = '2027-06-10T07:00:00.000Z';
	assert.deepEqual([call.start, call.due], [moment, moment]);
	const { body: rings } = await request('', { method: 'GET', url: reminder.taskUrl });
	assert.match(String(rings), /TRIGGER;VALUE=DATE-TIME:20270610T070000Z/);
	console.log('Reminder of an iPhone moves with its start and alarm OK');

	// Only the definition of the zone changes. The event itself reads the same.
	const office = randomUUID();
	const importOffice = async (offset) => {
		const [event] = await run('import', {
			duplicateHandling: 'update',
			ics: [
				'BEGIN:VCALENDAR',
				'VERSION:2.0',
				'PRODID:-//Test//EN',
				'BEGIN:VTIMEZONE',
				'TZID:Office',
				'BEGIN:STANDARD',
				'DTSTART:19700101T000000',
				'TZOFFSETFROM:' + offset,
				'TZOFFSETTO:' + offset,
				'END:STANDARD',
				'END:VTIMEZONE',
				'BEGIN:VEVENT',
				'UID:' + office,
				'DTSTAMP:20270101T000000Z',
				'DTSTART;TZID=Office:20270618T100000',
				'DTEND;TZID=Office:20270618T110000',
				'SUMMARY:Office',
				'END:VEVENT',
				'END:VCALENDAR',
				'',
			].join('\r\n'),
		});
		const [stored] = await run('get', { uid: office });
		return [stored.start, event.updated ?? 'created', event.unchanged ?? false];
	};
	assert.deepEqual(await importOffice('+0300'), ['2027-06-18T07:00:00.000Z', 'created', false]);
	assert.deepEqual(await importOffice('+0200'), ['2027-06-18T08:00:00.000Z', true, false]);
	assert.deepEqual(await importOffice('+0200'), ['2027-06-18T08:00:00.000Z', false, true]);
	console.log('Import of a changed time zone OK');
} finally {
	for (const url of calendars)
		assert.ok((await request('', { method: 'DELETE', url })).statusCode < 300);
}
