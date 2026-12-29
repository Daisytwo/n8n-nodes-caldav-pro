import type { IExecuteFunctions } from 'n8n-workflow';
import { discoverAccount } from '../transport/discovery';
import type { CalDavPerson } from '../types';

const EMAIL = /^[^\s@,;<>]+@[^\s@,;<>]+$/;

/**
 * Asks the server to send no invitations, updates or cancellations for a request.
 * RFC 6638, section 8.1, only demands that when an attendee deletes an event.
 * SabreDAV and Nextcloud do it for every write.
 */
export const SILENT = { 'Schedule-Reply': 'F' };

/**
 * The address that invitations are sent from.
 *
 * A server only invites attendees to an event whose ORGANIZER is one of the
 * account's own addresses. It lists them, so nobody has to enter one.
 */
export async function findOrganizer(
	ctx: IExecuteFunctions,
	server: string,
	user: string,
	requested: string,
): Promise<{ organizer: CalDavPerson; own: string[] }> {
	const email = requested.trim().replace(/^mailto:/i, '');
	if (email) {
		if (!EMAIL.test(email)) throw new Error(`Organizer Email is not an email address: ${email}`);
		return { organizer: { email }, own: [email.toLowerCase()] };
	}
	const { addresses, name } = await discoverAccount.call(ctx, server, user);
	const own = [...addresses, ...(EMAIL.test(user) ? [user] : [])];
	if (!own.length)
		throw new Error(
			'The server does not say which email address belongs to this account. Enter it in Organizer Email to send invitations.',
		);
	return { organizer: { email: own[0], name }, own: own.map((address) => address.toLowerCase()) };
}

/** An invitation that goes nowhere is a mistake the caller has to hear about. */
export function checkAttendees(attendees: CalDavPerson[] = []) {
	for (const { email } of attendees) {
		const address = String(email ?? '')
			.trim()
			.replace(/^mailto:/i, '');
		if (address && !EMAIL.test(address))
			throw new Error(`Attendee is not an email address: ${address}`);
	}
}
