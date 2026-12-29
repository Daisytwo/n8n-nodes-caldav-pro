// Local integration test for invitations. Started by scheduling.sh next to a disposable server.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { CalDav } from '../dist/nodes/CalDav/CalDav.node.js';

const serverUrl = 'http://127.0.0.1:8098/dav/';
const password = process.env.TEST_DAV_PASSWORD;
const log = process.env.SABRE_DATA + '/mail.log';

/** Run the node with the account of one person. */
function account(username) {
	const home = `${serverUrl}calendars/${username}/`;
	const request = async (_name, { method, url, body, headers }) => {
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
const [moved] = await expectMail([], 'Move', () => owner.run('move', { ...here, ...elsewhere }));
const there = { calendar: elsewhere.targetCalendar, eventUrl: moved.newUrl };
const [kept] = await owner.run('get', there);
assert.deepEqual([kept.uid, kept.attendees], [created.uid, [visitor]]);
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
const answer = async () =>
	(await owner.run('get', { eventUrl: shared.url }))[0].attendeeDetails[0].response;
const calendars = await guest.run('getAll', { resource: 'calendar' });
const received = (
	await Promise.all(calendars.map(({ url }) => guest.run('getAll', { ...window, calendar: url })))
)
	.flat()
	.find(({ uid }) => uid === shared.uid);
assert.ok(received, 'The invitation has arrived');
const own = { calendar: received.calendarUrl, eventUrl: received.url };
await guest.run('respond', { ...own, attendeeEmail: 'guest@example.test', response: 'ACCEPTED' });
assert.equal(await answer(), 'ACCEPTED');
const target = calendars.find((c) => !c.readOnly && c.url !== received.calendarUrl).url;
await guest.run('move', { ...own, targetCalendar: target });
assert.equal(await answer(), 'ACCEPTED');
console.log('OK  An accepted invitation stays accepted when it is moved');
