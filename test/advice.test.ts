import { describe, expect, it } from 'vitest';
import { CalDav } from '../nodes/CalDav/CalDav.node';
import { calDavServer, event, work } from './server';

/** What the next node or an AI Agent sees if the workflow continues on an error. */
const errorOf = async (dav: ReturnType<typeof calDavServer>, operation: string, input: object) => {
	dav.context.continueOnFail = () => true;
	return (await dav.run(operation, input as any))[0].error as string;
};
const refusing = (body: string) =>
	calDavServer({
		answer: ({ method }) => (method === 'PUT' ? { statusCode: 403, body } : undefined),
	});
const task = { resource: 'task', taskTitle: 'Pay', taskFields: {}, due: '' };

describe('an error that the workflow continues on', () => {
	it('says which type of entry the calendar refuses', async () => {
		// The answer of Nextcloud to a task in a calendar for events.
		const dav = refusing(
			'<d:error xmlns:d="DAV:"><s:message xmlns:s="x">iCalendar objects must at least have a component of type VEVENT</s:message><cal:supported-calendar-component xmlns:cal="urn:ietf:params:xml:ns:caldav"/></d:error>',
		);
		const error = await errorOf(dav, 'createTask', task);
		expect(error).toMatch(/does not accept this type of entry.*only take events/);
		expect(error).not.toMatch(/read-only|iCalendar/);
	});
	it('still suspects a read-only calendar otherwise', async () => {
		const error = await errorOf(refusing('<p>secret</p>'), 'createTask', task);
		expect(error).toMatch(/403 Forbidden.*read-only calendar.*only takes events/);
		expect(error).not.toContain('secret');
	});
	it.each([undefined, null, ''])(
		'asks for the event if an expression yields %s',
		async (nothing) => {
			// n8n hands over what the expression yields, not the default of the field.
			const all: Record<string, unknown> = {
				resource: 'event',
				operation: 'delete',
				calendar: work,
			};
			const [[{ json }]] = await new CalDav().execute.call({
				...calDavServer().context,
				continueOnFail: () => true,
				getNodeParameter: (name: string, _: number, fallback: unknown) =>
					['uid', 'eventUrl'].includes(name) ? nothing : (all[name] ?? fallback),
			} as any);
			expect(json.error).toMatch(/Event UID or Event URL is required.*Read operations return both/);
		},
	);
	it('says how to confirm a change to a whole series', async () => {
		const file = work + 'series.ics';
		const rule = ['DTSTART:20270601T080000Z', 'RRULE:FREQ=DAILY;COUNT=3'];
		const dav = calDavServer({ files: { [file]: event('series', ...rule) } });
		expect(await errorOf(dav, 'delete', { eventUrl: file })).toMatch(
			/recurring series.*Set "Occurrence".*"Entire Series"/,
		);
	});
});
