import { describe, expect, it } from 'vitest';
import { calDavServer, event, oneHour, work } from './server';
import { line } from './helpers';

const file = work + 'a.ics';
const guests = { attendees: { attendee: [{ email: 'anna@example.org', name: 'Anna' }] } };
const party = {
	summary: 'Party',
	start: '2027-05-04T14:00:00',
	end: '2027-05-04T15:00:00',
};
const send = (sendInvitations?: boolean, extra = {}) => ({
	additionalFields: {
		...guests,
		...extra,
		...(sendInvitations === undefined ? {} : { sendInvitations }),
	},
});
const reply = (dav: ReturnType<typeof calDavServer>) =>
	dav.changes().map(({ headers }) => headers['Schedule-Reply']);

describe('Send Invitations', () => {
	it('names the address that the server lists for the account', async () => {
		const dav = calDavServer({ addresses: ['me@example.org', 'second@example.org'] });
		const [{ url }] = await dav.run('create', { ...party, ...send(true) });
		expect(line(dav.read(url)!, 'ORGANIZER')).toBe('ORGANIZER:mailto:me@example.org');
		expect(line(dav.read(url)!, 'ATTENDEE')).toBe(
			'ATTENDEE;CN=Anna;RSVP=TRUE:mailto:anna@example.org',
		);
		expect(reply(dav)).toEqual([undefined]);
	});
	it('prefers the address that is marked as preferred', async () => {
		const dav = calDavServer({
			answer: ({ body }) =>
				body.includes('calendar-user-address-set')
					? {
							statusCode: 207,
							body:
								'<multistatus><response><href>/me/</href><propstat><prop>' +
								'<calendar-home-set><href>/cal/</href></calendar-home-set><displayname>Me</displayname>' +
								'<calendar-user-address-set><href>mailto:a@example.org</href><href>/me/</href>' +
								'<href preferred="1">mailto:b@example.org</href></calendar-user-address-set>' +
								'</prop></propstat></response></multistatus>',
						}
					: undefined,
		});
		const [{ url }] = await dav.run('create', { ...party, ...send(true) });
		expect(line(dav.read(url)!, 'ORGANIZER')).toBe('ORGANIZER;CN=Me:mailto:b@example.org');
	});
	it('uses the user name if that is an address, or the one from the field', async () => {
		const credentials = { username: 'user@example.org' };
		for (const [extra, expected] of [
			[{}, 'user@example.org'],
			[{ organizerEmail: 'mailto:team@example.org' }, 'team@example.org'],
		] as const) {
			const dav = calDavServer({ credentials });
			const [{ url }] = await dav.run('create', { ...party, ...send(true, extra) });
			expect(line(dav.read(url)!, 'ORGANIZER')).toBe('ORGANIZER:mailto:' + expected);
		}
	});
	it.each([
		['no address is known', {}, 'Organizer Email'],
		['the address is none', { organizerEmail: 'me' }, 'not an email address'],
		[
			'an attendee has no address',
			{ organizerEmail: 'me@example.org', attendees: { attendee: [{ email: 'Anna' }] } },
			'Attendee is not an email address: Anna',
		],
	])('stops before writing if %s', async (_name, extra, message) => {
		const dav = calDavServer();
		await expect(dav.run('create', { ...party, ...send(true, extra) })).rejects.toThrow(message);
		expect(dav.changes()).toEqual([]);
	});
	it('keeps everybody uninformed if it is turned off', async () => {
		const dav = calDavServer();
		const [{ url }] = await dav.run('create', { ...party, ...send(false) });
		await dav.run('update', { eventUrl: url, summary: 'New', ...send(false) });
		expect(reply(dav)).toEqual(['F', 'F']);
		expect(dav.read(url)).not.toContain('ORGANIZER');
	});
	it('leaves the decision to the server without the field', async () => {
		const dav = calDavServer();
		const [{ url }] = await dav.run('create', { ...party, ...send() });
		await dav.run('update', { eventUrl: url, summary: 'New' });
		expect(reply(dav)).toEqual([undefined, undefined]);
		expect(dav.read(url)).not.toContain('ORGANIZER');
	});
	it('turns an existing event into a meeting', async () => {
		const files = { [file]: event('a', ...oneHour) };
		const dav = calDavServer({ files, addresses: ['me@example.org'] });
		await dav.run('update', { eventUrl: file, ...send(true) });
		expect(dav.read(file)).toContain('ORGANIZER:mailto:me@example.org');
	});
	it('refuses to invite to the meeting of somebody else', async () => {
		const files = { [file]: event('a', ...oneHour, 'ORGANIZER:mailto:boss@example.org') };
		const dav = calDavServer({ files, addresses: ['me@example.org'] });
		await expect(dav.run('update', { eventUrl: file, ...send(true) })).rejects.toThrow(
			'Only the organizer can invite to this event, and that is boss@example.org',
		);
		expect(dav.changes()).toEqual([]);
	});
	it('recognizes the own meeting whatever the case of the address', async () => {
		const files = { [file]: event('a', ...oneHour, 'ORGANIZER;CN=I:mailto:Me@Example.org') };
		const dav = calDavServer({ files, addresses: ['second@example.org', 'me@example.org'] });
		await dav.run('update', { eventUrl: file, ...send(true) });
		expect(line(dav.read(file)!, 'ORGANIZER')).toBe('ORGANIZER;CN=I:mailto:Me@Example.org');
	});
});
