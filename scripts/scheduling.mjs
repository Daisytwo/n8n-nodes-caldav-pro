// Local integration test for invitations. Started by scheduling.sh next to a disposable server.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { CalDav } from '../dist/nodes/CalDav/CalDav.node.js';

const serverUrl = 'http://127.0.0.1:8098/dav/';
const password = process.env.TEST_DAV_PASSWORD;
const log = process.env.SABRE_DATA + '/mail.log';

/** Whether the server moves events itself. If not, the node copies and deletes them. */
let serverMoves = true;

/** Run the node with the account of one person. */
function account(username) {
	const home = `${serverUrl}calendars/${username}/`;
	const request = async (_name, { method, url, body, headers }) => {
		if (method === 'MOVE' && !serverMoves) return { statusCode: 405, headers: {}, body: '' };
		const response = await fetch(url, {
			method,
			headers: { ...headers, Authorization: 'Basic ' + btoa(`${username}:${password}`) },
			body,
		});
		const text = await response.text();
		return {
			statusCode: response.status,
			headers: Object.fromEntries(response.headers),
			body: text,
		};
	};
	const run = async (operation, options = {}) => {
		const params = { resource: 'event', calendar: home + 'work/', operation, ...options };
		const [items] = await new CalDav().execute.call({
			getNode: () => ({ name: 'Test', type: 'calDav', typeVersion: 3, id: 'a' }),
			getCredentials: async () => ({ serverUrl, username, password }),
			getInputData: () => [{ json: {} }],
			getTimezone: () => 'Europe/Berlin',
			getWorkflowStaticData: () => ({}),
			continueOnFail: () => false,
			helpers: { httpRequestWithAuthentication: request },
			getNodeParameter: (name, _item, fallback) => params[name] ?? fallback,
		});
		return items.map(({ json }) => json);
	};
	const create = (name) =>
		request('', {
			method: 'MKCALENDAR',
			url: `${home}${name}/`,
			headers: { 'Content-Type': 'application/xml' },
			body: `<c:mkcalendar xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:d="DAV:"><d:set><d:prop><d:displayname>${name}</d:displayname></d:prop></d:set></c:mkcalendar>`,
		});
	return { home, run, create };
}

const [owner, guest] = ['owner', 'guest'].map(account);
for (const { create } of [owner, guest])
	for (const name of ['work', 'private']) assert.equal((await create(name)).statusCode, 201);

/** Run something and check which emails it caused, as "METHOD recipient". */
async function expectMail(expected, title, action) {
	writeFileSync(log, '');
	const result = await action();
	const sent = readFileSync(log, 'utf8')
		.split('\n')
		.filter(Boolean)
		.map(JSON.parse)
		.map(([method, , recipient]) => `${method} ${recipient.replace('mailto:', '')}`);
	assert.deepEqual(sent.sort(), expected, title);
	console.log(`OK  ${title}: ${sent.join(', ') || 'no email'}`);
	return result;
}

const visitor = 'visitor@example.test';
const attendees = { attendee: [{ email: visitor, name: 'Visitor' }] };
const meeting = {
	summary: 'Meeting',
	start: '2037-03-24T11:00:00',
	end: '2037-03-24T12:00:00',
	additionalFields: { attendees, sendInvitations: true },
};
const later = { start: '2037-03-25T11:00:00', end: '2037-03-25T12:00:00' };
const elsewhere = { targetCalendar: owner.home + 'private/' };

await expectMail([], 'Attendees without Send Invitations', () =>
	owner.run('create', { ...meeting, additionalFields: { attendees } }),
);
await expectMail([], 'Send Invitations turned off', () =>
	owner.run('create', { ...meeting, additionalFields: { attendees, sendInvitations: false } }),
);
const [created] = await expectMail([`REQUEST ${visitor}`], 'Create and invite', () =>
	owner.run('create', { ...meeting, returnFullEvent: true }),
);
assert.equal(created.organizer.email, 'owner@example.test');
assert.equal(created.attendeeDetails[0].scheduleStatus, '1.1');
const here = { eventUrl: created.url };

await expectMail([], 'Update that changes nothing', () =>
	owner.run('update', { ...here, ...later, start: meeting.start, end: meeting.end }),
);
await expectMail([`REQUEST ${visitor}`], 'New time', () =>
	owner.run('update', { ...here, ...later }),
);
await expectMail([], 'New time without notice', () =>
	owner.run('update', {
		...here,
		start: meeting.start,
		end: meeting.end,
		additionalFields: { sendInvitations: false },
	}),
);
await expectMail([], 'Duplicate', () => owner.run('duplicate', { ...here, ...elsewhere }));
let there = here;
for (const [title, name, byServer] of [
	['Move', 'private', true],
	['Move by copying', 'work', false],
	['Move by copying once more', 'private', false],
]) {
	serverMoves = byServer;
	const targetCalendar = `${owner.home}${name}/`;
	const [moved] = await expectMail([], title, () =>
		owner.run('move', { ...there, targetCalendar }),
	);
	there = { calendar: targetCalendar, eventUrl: moved.newUrl };
	const [kept] = await owner.run('get', there);
	assert.deepEqual([kept.uid, kept.attendees], [created.uid, [visitor]]);
	assert.deepEqual(kept.attendeeDetails, created.attendeeDetails);
}
serverMoves = true;
const [backup] = await owner.run('export', there);
await expectMail([`CANCEL ${visitor}`], 'Delete', () => owner.run('delete', there));
await expectMail([], 'Import a backup', () => owner.run('import', { ics: backup.ics }));

// A series, of which one date is moved.
const [series] = await expectMail([`REQUEST ${visitor}`], 'Create a series and invite', () =>
	owner.run('create', {
		...meeting,
		additionalFields: { ...meeting.additionalFields, rrule: 'FREQ=WEEKLY;COUNT=3' },
	}),
);
const window = { timeMin: '2037-03-01', timeMax: '2037-05-01', returnAll: true };
const dates = (await owner.run('getAll', window)).filter(({ uid }) => uid === series.uid);
assert.equal(dates.length, 3);
await expectMail([], 'Move one date of a series', () =>
	owner.run('move', { eventUrl: series.url, recurrenceId: dates[1].recurrenceId, ...elsewhere }),
);

// Somebody with an account on the same server gets the invitation in a calendar.
const [shared] = await expectMail([], 'Invite somebody with an account', () =>
	owner.run('create', {
		...meeting,
		additionalFields: {
			sendInvitations: true,
			attendees: { attendee: [{ email: 'guest@example.test' }] },
		},
	}),
);
let original = { eventUrl: shared.url };
const calendars = await guest.run('getAll', { resource: 'calendar' });
/** The invitation, wherever the guest keeps it. */
const invitation = async () => {
	const lists = calendars.map(({ url }) => guest.run('getAll', { ...window, calendar: url }));
	const found = (await Promise.all(lists)).flat().filter(({ uid }) => uid === shared.uid);
	assert.equal(found.length, 1, 'The guest has the meeting once');
	return found[0];
};
const at = ({ calendarUrl, url }) => ({ calendar: calendarUrl, eventUrl: url });
/** Both people still have the meeting, and both see that the guest has accepted. */
const isAccepted = async () => {
	const theirs = await invitation();
	const [mine] = await owner.run('get', original);
	for (const { attendeeDetails, status } of [mine, theirs]) {
		assert.equal(attendeeDetails[0].response, 'ACCEPTED');
		assert.notEqual(status, 'CANCELLED');
	}
	assert.equal(theirs.start, mine.start);
};
await guest.run('respond', {
	...at(await invitation()),
	attendeeEmail: 'guest@example.test',
	response: 'ACCEPTED',
});
await isAccepted();
for (const [title, name, byServer] of [
	['is moved', 'private', true],
	['is copied and deleted', 'work', false],
]) {
	serverMoves = byServer;
	const targetCalendar = `${owner.home}${name}/`;
	await expectMail([], `The guest stays invited when the meeting ${title}`, async () => {
		const [{ newUrl }] = await owner.run('move', { ...original, targetCalendar });
		original = { calendar: targetCalendar, eventUrl: newUrl };
	});
	await isAccepted();
	await expectMail([], `The guest stays accepted when the invitation ${title}`, async () => {
		const { calendarUrl, url } = await invitation();
		const target = calendars.find((c) => !c.readOnly && c.url !== calendarUrl).url;
		await guest.run('move', { calendar: calendarUrl, eventUrl: url, targetCalendar: target });
	});
	await isAccepted();
}
await expectMail([], 'A new time still reaches the guest', () =>
	owner.run('update', { ...original, ...later }),
);
assert.equal((await invitation()).start, (await owner.run('get', original))[0].start);
