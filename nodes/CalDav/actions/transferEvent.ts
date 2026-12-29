import { randomUUID } from 'crypto';
import { NodeOperationError, type IDataObject } from 'n8n-workflow';
import {
	davRequest,
	ifMatchHeader,
	isInCalendar,
	removeOccurrence,
	resolveDefaultCalendar,
	type DavResponse,
} from '../GenericFunctions';
import { copyCalendar, sameContent } from '../helpers/calendarObject';
import { httpStatus } from '../helpers/errors';
import type { EventSession } from '../helpers/eventSession';
import { SILENT } from '../helpers/scheduling';
import { checkedUrl } from '../helpers/write';
import { findUid } from '../transport/exactUid';

/** Resolve Target Calendar before anything is read or written. */
export async function targetCalendar(session: EventSession): Promise<string> {
	const { ctx, item, server, user } = session;
	const target = session.text('targetCalendar');
	if (!target || target === '__ALL__') throw new Error('Pick a specific target calendar');
	const url =
		target === '__DEFAULT__' ? await resolveDefaultCalendar.call(ctx, server, user) : target;
	return checkedUrl.call(ctx, url.replace(/\/*$/, '/'), server, 'Target Calendar', item);
}

/**
 * The server does not know MOVE, or not between these calendars. Some answer an
 * unknown request with a plain 500. Copying never overwrites anything, so it is
 * safe even if such a server has moved the event after all.
 */
const MOVE_UNSUPPORTED = ['400', '403', '405', '409', '500', '501', '502'];
/** The server has answered that it did not delete the event. */
const DELETE_REFUSED = ['400', '401', '403', '405', '409', '412', '423', '501'];

/**
 * Let the server move the event.
 *
 * Deleting an event with attendees cancels the meeting for all of them, and
 * deleting an invitation declines it. For a move, the server sends nothing.
 * Returns undefined if it does not support moving.
 */
async function moveOnServer(
	session: EventSession,
	source: string,
	target: string,
	stored: DavResponse,
): Promise<DavResponse | undefined> {
	const match = ifMatchHeader(stored.headers.etag);
	try {
		return await davRequest.call(session.ctx, 'MOVE', source, undefined, {
			Destination: new URL(target).href,
			Overwrite: 'F',
			...(match ? { 'If-Match': match } : {}),
			...SILENT,
		});
	} catch (error) {
		if (MOVE_UNSUPPORTED.includes(httpStatus(error))) return undefined;
		throw await moveError(session, target, error);
	}
}

async function moveError(session: EventSession, target: string, error: unknown): Promise<unknown> {
	if (httpStatus(error) !== '412') return error;
	const exists = await session.read(target).then(
		() => true,
		() => false,
	);
	return new Error(
		exists
			? 'The destination already exists. No event was overwritten.'
			: 'Event was modified by someone else. Read it again before retrying.',
	);
}

/**
 * The copy in the version that this node has written, or undefined if somebody may have
 * changed it since. Not every server names the version when it stores a file. Then the
 * content decides.
 */
async function ownCopy(
	session: EventSession,
	target: string,
	created: DavResponse,
	copy: string,
): Promise<DavResponse | undefined> {
	if (ifMatchHeader(created.headers.etag)) return created;
	try {
		const stored = await session.read(target);
		if (ifMatchHeader(stored.headers.etag) && sameContent(stored.body, copy)) return stored;
	} catch {
		// Unreadable is not the same as unchanged.
	}
	return undefined;
}

/** Copy to the target, then take the event out of the source. Undo the copy if that is refused. */
async function moveByCopy(
	session: EventSession,
	source: string,
	target: string,
	copy: string,
	stored: DavResponse,
	rest: string,
): Promise<DavResponse> {
	const created = await session.save(target, copy, undefined, SILENT);
	const failure = await (
		rest ? session.put(source, rest, stored, SILENT) : session.remove(source, stored, SILENT)
	).then(
		() => undefined,
		(error: unknown) => ({ status: httpStatus(error) }),
	);
	if (!failure) return created;
	const fail = (message: string): never => {
		throw new NodeOperationError(session.ctx.getNode(), message, { itemIndex: session.item });
	};
	if (!DELETE_REFUSED.includes(failure.status))
		fail(
			`Target copy exists at ${target}; verify whether the source still exists at ${source}. Manual cleanup may be required.`,
		);
	// The source certainly still has the event, so the copy can go, unless somebody has changed it.
	const own = await ownCopy(session, target, created, copy);
	const undone =
		!!own &&
		(await session.remove(target, own, SILENT).then(
			() => true,
			() => false,
		));
	const refused = `The source calendar refused to remove the event (HTTP ${failure.status}).`;
	return fail(
		undone
			? `${refused} The copy was deleted again, so nothing has changed.`
			: `${refused} The copy could not be deleted safely, so the event may now exist twice: at ${source} and at ${target}.`,
	);
}

/** Move or duplicate an event, a series, or one date of a series. */
export async function transferEvent(
	session: EventSession,
	destination: string,
	source: string,
	stored: DavResponse,
	uid: string,
	slot: string,
): Promise<IDataObject> {
	const { ctx, operation, zone } = session;
	const move = operation === 'move';
	if (move && isInCalendar(source, destination))
		throw new Error('Source and target calendars are identical');
	const newUid = slot || !move ? randomUUID() : uid;
	const target = `${destination}${encodeURIComponent(newUid)}.ics`;
	const copy = newUid === uid ? stored.body : copyCalendar(stored.body, newUid, slot, zone);
	const rest = slot && move ? removeOccurrence(stored.body, slot, zone) : '';
	if (session.preview)
		return { ...session.describe(copy, target, operation, { slot }), oldUrl: source };
	if (newUid === uid) {
		// The query can fail on servers that do not support it. The move itself still checks.
		const existing = await findUid(ctx, destination, uid).catch(() => []);
		if (existing.length)
			throw new Error('The target calendar already contains this event. Nothing was moved.');
	}
	let response: DavResponse | undefined;
	if (!move) response = await session.save(target, copy, undefined, SILENT);
	else if (!slot) response = await moveOnServer(session, source, target, stored);
	response ??= await moveByCopy(session, source, target, copy, stored, rest);
	return session.result(target, response, {
		uid: newUid,
		oldUrl: source,
		newUrl: target,
		...(slot ? { sourceRecurrenceId: slot, sourceUid: uid } : {}),
		...(move ? { moved: true } : { duplicated: true }),
	});
}
