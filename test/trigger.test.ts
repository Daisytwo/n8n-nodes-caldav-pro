import { describe, expect, it, vi } from 'vitest';
import {
	calDavServer,
	calendarFile,
	event,
	multistatus,
	oneHour,
	row,
	rowStatus,
	work,
	type Answer,
	type Request,
	type ServerOptions,
} from './server';

const many = (count: number, prefix = '') =>
	Object.fromEntries(
		Array.from({ length: count }, (_, i) => [
			`${work}${prefix}${i}.ics`,
			event(`${prefix}${i}`, ...oneHour, `SUMMARY:No ${i}`),
		]),
	);
/** What a request asks for. */
const kind = ({ method, body }: Request) =>
	/sync-collection|multiget/.exec(body)?.[0] ??
	(body.includes('<c:prop name="UID"/>') ? 'uids' : body ? 'list' : method);
const fail =
	(statuses: Record<string, number>): ServerOptions['answer'] =>
	(request): Answer | undefined =>
		statuses[kind(request)] ? { statusCode: statuses[kind(request)] } : undefined;
const start = (options: ServerOptions = {}) => {
	const dav = calDavServer({ files: many(3), ...options });
	return {
		...dav,
		/** One poll, reduced to what it found and what it asked. */
		next: async () => {
			dav.requests.length = 0;
			const items = await dav.poll();
			return {
				found: items.map(({ change, uid }) => `${change} ${uid}`),
				asked: dav.requests.map(kind),
			};
		},
	};
};
const task = calendarFile('BEGIN:VTODO\r\nUID:task\r\nEND:VTODO');

describe('the first poll', () => {
	it('remembers thousands of events with two requests', async () => {
		const dav = start({ files: many(3000) });
		expect(await dav.next()).toEqual({ found: [], asked: ['sync-collection', 'uids'] });
		dav.write(work + '7.ics', event('7', ...oneHour));
		dav.write(work + 'new.ics', event('new', ...oneHour));
		dav.remove(work + '8.ics');
		expect(await dav.next()).toEqual({
			found: ['updated 7', 'created new', 'deleted 8'],
			asked: ['sync-collection', 'multiget'],
		});
	});
	it('reads only what the server left out', async () => {
		const files = { ...many(2), [work + 'task.ics']: task };
		const dav = start({ files });
		expect((await dav.next()).asked).toEqual(['sync-collection', 'uids', 'GET']);
		dav.write(work + 'task.ics', task + '\r\n');
		expect((await dav.next()).found).toEqual([]);
	});
	it.each([400, 403, 501])('falls back to reading everything after %i', async (status) => {
		const dav = start({ answer: fail({ uids: status }) });
		expect((await dav.next()).asked).toEqual(['sync-collection', 'uids', 'multiget']);
		dav.remove(work + '1.ics');
		expect((await dav.next()).found).toEqual(['deleted 1']);
	});
	it.each([401, 429, 503])('tries again later after %i', async (status) => {
		const dav = start({ answer: fail({ uids: status }) });
		await expect(dav.next()).rejects.toThrow();
		expect(dav.state).toEqual({});
	});
	it('reads several events at the same time without multiget', async () => {
		let active = 0;
		let peak = 0;
		const dav = start({ files: many(20), answer: fail({ uids: 501, multiget: 501 }) });
		const { httpRequestWithAuthentication: send } = dav.context.helpers;
		dav.context.helpers.httpRequestWithAuthentication = async (name, options) => {
			peak = Math.max(peak, ++active);
			await new Promise((resolve) => setTimeout(resolve, 2));
			active--;
			return send(name, options);
		};
		await dav.next();
		expect(peak).toBe(5);
		expect(dav.requests.filter(({ method }) => method === 'GET')).toHaveLength(20);
	});
});

describe('later polls', () => {
	it('start over with a sync token that the server no longer accepts', async () => {
		let expired = false;
		const dav = start({
			answer: ({ body }) =>
				expired && /<d:sync-token>\d+</.test(body) ? { statusCode: 403 } : undefined,
		});
		await dav.next();
		expired = true;
		dav.write(work + '1.ics', event('1', ...oneHour, 'SUMMARY:New'));
		expect(await dav.next()).toEqual({
			found: ['updated 1'],
			asked: ['sync-collection', 'sync-collection', 'GET'],
		});
	});
	it.each([500, 501])('compare all ETags if sync reports fail with %i', async (status) => {
		const dav = start({ answer: fail({ 'sync-collection': status }) });
		await dav.next();
		dav.write(work + '1.ics', event('1', ...oneHour, 'SUMMARY:New'));
		dav.remove(work + '2.ics');
		expect(await dav.next()).toEqual({ found: ['updated 1', 'deleted 2'], asked: ['list', 'GET'] });
	});
	it('ask again if the server cuts off a long list', async () => {
		const tokens: string[] = [];
		const part = (from: string, rows: string, next: string) => ({ from, rows, next });
		const parts = [
			part('', row('/cal/work/0.ics', '<d:getetag>"a"</d:getetag>'), 'one'),
			part('one', row('/cal/work/1.ics', '<d:getetag>"a"</d:getetag>'), 'two'),
			part('two', '', 'three'),
		];
		const dav = start({
			answer: ({ body }) => {
				const token = /<d:sync-token>(.*?)</.exec(body)?.[1];
				if (token === undefined) return undefined;
				tokens.push(token);
				const found = parts.find(({ from }) => from === token);
				if (!found)
					return { statusCode: 207, body: multistatus('<d:sync-token>three</d:sync-token>') };
				const more =
					found.next === 'three' ? '' : rowStatus('/cal/work/', '507 Insufficient Storage');
				return {
					statusCode: 207,
					body: multistatus(found.rows + more + `<d:sync-token>${found.next}</d:sync-token>`),
				};
			},
		});
		await dav.next();
		expect(tokens).toEqual(['', 'one', 'two']);
		expect(Object.keys(dav.state.state.snapshot.entries)).toHaveLength(2);
		expect((await dav.next()).found).toEqual([]);
	});
	it.each([410, 412])('start over if an old sync token is refused with %i', async (statusCode) => {
		let expired = false;
		const dav = start({
			answer: ({ body }) =>
				expired && /<d:sync-token>\d+</.test(body) ? { statusCode } : undefined,
		});
		await dav.next();
		expired = true;
		dav.remove(work + '2.ics');
		expect((await dav.next()).found).toEqual(['deleted 2']);
	});
	/** Only the first event, and a line that says that there are more. */
	const cutOff = (token = ''): Answer => ({
		statusCode: 207,
		body: multistatus(
			row('/cal/work/0.ics', '<d:getetag>"1"</d:getetag>') +
				rowStatus('/cal/work/', '507 Insufficient Storage') +
				token,
		),
	});
	it('never mistake events that are missing from an incomplete list for deleted', async () => {
		let incomplete = false;
		const dav = start({
			answer: (request) => {
				if (kind(request) === 'sync-collection') return { statusCode: 405 };
				return incomplete && kind(request) === 'list' ? cutOff() : undefined;
			},
		});
		await dav.next();
		const before = structuredClone(dav.state.state);
		incomplete = true;
		await expect(dav.next()).rejects.toThrow('listed only part of this calendar');
		expect(dav.state.state).toEqual(before);
		// A preview only needs a few events.
		expect(await dav.poll('changed', {}, 'manual')).toMatchObject([{ uid: '0', preview: true }]);
		incomplete = false;
		dav.remove(work + '2.ics');
		expect((await dav.next()).found).toEqual(['deleted 2']);
		expect((await dav.next()).found).toEqual([]);
	});
	it.each([true, false])(
		'compare all ETags if sync reports get stuck, first poll %s',
		async (stuckFromTheStart) => {
			let stuck = stuckFromTheStart;
			const dav = start({
				answer: (request) =>
					stuck && kind(request) === 'sync-collection'
						? cutOff('<d:sync-token>same</d:sync-token>')
						: undefined,
			});
			await dav.next();
			expect(Object.keys(dav.state.state.snapshot.entries)).toHaveLength(3);
			stuck = true;
			dav.remove(work + '2.ics');
			expect((await dav.next()).found).toEqual(['deleted 2']);
		},
	);
	it('go on later if a sync report has too many parts', async () => {
		let endless = false;
		let part = 0;
		const dav = start({
			answer: (request) =>
				endless && kind(request) === 'sync-collection'
					? cutOff(`<d:sync-token>part ${++part}</d:sync-token>`)
					: undefined,
		});
		// The first poll has to know everything, so it does not rely on such a report.
		endless = true;
		await dav.next();
		expect(dav.state.state.snapshot.token).toBeUndefined();
		expect(Object.keys(dav.state.state.snapshot.entries)).toHaveLength(3);
		delete dav.state.state;
		endless = false;
		await dav.next();
		endless = true;
		part = 0;
		expect((await dav.next()).found).toEqual([]);
		expect(dav.state.state.snapshot.token).toBe('part 1000');
	});
	it('recognize an event whatever spelling an answer uses', async () => {
		const calendar = 'https://dav.example.org/cal/me%40x/';
		const options = { files: { [calendar + 'a.ics']: event('a', ...oneHour) } };
		const dav = calDavServer(options);
		await dav.poll('changed', { calendar });
		dav.write(calendar + 'a.ics', event('a', ...oneHour, 'SUMMARY:New'));
		const plain = calDavServer({
			answer: ({ body }) => {
				if (!body.includes('sync-collection')) return undefined;
				const rows = row('/cal/me@x/a.ics', '<d:getetag>"2"</d:getetag>');
				return { statusCode: 207, body: multistatus(rows + '<d:sync-token>9</d:sync-token>') };
			},
			files: { 'https://dav.example.org/cal/me%40x/a.ics': event('a', ...oneHour) },
		});
		Object.assign(plain.state, structuredClone(dav.state));
		expect(await plain.poll('changed', { calendar })).toMatchObject([
			{ change: 'updated', uid: 'a', url: calendar + 'a.ics' },
		]);
	});
});

describe('more changes than a poll has time for', () => {
	it('are spread over several polls without losing or repeating one', async () => {
		const dav = calDavServer({ files: many(1) });
		// n8n says that the time is up, so each poll reads a single batch.
		Object.assign(dav.context, { getPollBudgetMs: () => 0 });
		expect(await dav.poll()).toEqual([]);
		for (const [url, ics] of Object.entries(many(250, 'new-'))) dav.write(url, ics);
		dav.write(work + '0.ics', event('0', ...oneHour, 'SUMMARY:New'));
		const polls = [await dav.poll(), await dav.poll(), await dav.poll(), await dav.poll()];
		expect(polls.map((items) => items.length)).toEqual([100, 100, 51, 0]);
		const found = polls.flat().map(({ change, uid }) => `${change} ${uid}`);
		expect(new Set(found).size).toBe(251);
		expect(found).toContain('updated 0');
		expect(found.filter((entry) => entry.startsWith('created new-'))).toHaveLength(250);
		expect(dav.warnings).toEqual([]);
	});
	it('do not affect the first poll, which has to know all events', async () => {
		const dav = start({ files: many(250), answer: fail({ uids: 501 }) });
		Object.assign(dav.context, { getPollBudgetMs: () => 0 });
		await dav.next();
		expect(dav.requests.map(kind).filter((name) => name === 'multiget')).toHaveLength(3);
		expect((await dav.next()).found).toEqual([]);
	});
});

describe('a manual test run', () => {
	it.each([
		['changed', 'created'],
		['created', 'created'],
		['updated', 'updated'],
	])('shows a few events in the form of %s', async (mode, change) => {
		const dav = calDavServer({ files: many(300) });
		const items = await dav.poll(mode, {}, 'manual');
		expect(items).toHaveLength(10);
		expect(items.at(-1)).toMatchObject({ change, preview: true, uid: '299', summary: 'No 299' });
		expect(dav.requests.map(kind)).toEqual(['list', 'multiget']);
		expect(dav.state).toEqual({});
	});
	it('shows a deletion with the fields that a real one has', async () => {
		const [item] = await calDavServer({ files: many(1) }).poll('deleted', {}, 'manual');
		expect(item).toEqual({
			change: 'deleted',
			uid: '0',
			url: work + '0.ics',
			etag: '1',
			calendarUrl: work,
			preview: true,
		});
	});
});

describe('events that start soon', () => {
	it('include dates of a series and mention what cannot be read', async () => {
		vi.useFakeTimers().setSystemTime(new Date('2027-03-31T07:45:00Z'));
		try {
			const dav = calDavServer({
				files: {
					[work + 'a.ics']: event('a', ...oneHour, 'RRULE:FREQ=WEEKLY'),
					[work + 'broken.ics']: 'BEGIN:VEVENT nonsense',
				},
			});
			expect(await dav.poll('starts')).toMatchObject([
				{ change: 'starts', uid: 'a', start: '2027-03-31T08:00:00.000Z' },
			]);
			expect(dav.warnings).toEqual(['Skipping invalid calendar object: broken.ics']);
			expect(await dav.poll('starts')).toEqual([]);
		} finally {
			vi.useRealTimers();
		}
	});
});

it.each([
	['an older n8n', undefined, 35000],
	['a manual run in a newer one', 300000, 35000],
	['a poll with ten seconds left', 10000, 10000],
	['a poll with no time left', 0, 1000],
])('waits no longer than n8n allows in %s', async (_name, left, expected) => {
	const dav = start();
	if (left !== undefined) Object.assign(dav.context, { getPollBudgetMs: () => left });
	await dav.next();
	for (const { timeout } of dav.requests) expect(timeout).toBe(expected);
});
