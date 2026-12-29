import { expect, it } from 'vitest';
import {
	calDavServer,
	event,
	multistatus,
	oneHour,
	row,
	rowStatus,
	work,
	type Answer,
	type ServerOptions,
} from './server';

/** The same sequence of numbers from 0 to 1 for the same seed. */
const numbers = (seed: number) => () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;

/**
 * Events come, change and go at random while the server refuses requests, cuts off
 * lists or withholds single events. A workflow only sees what the trigger reports.
 * It must never hear of a deletion that did not happen, and in the end it has to know
 * exactly what is in the calendar.
 */
it.each(Array.from({ length: 60 }, (_, seed) => seed))(
	'reports what happened on an unreliable server (%i)',
	async (seed) => {
		const random = numbers(seed);
		const pick = <T>(list: T[]) => list[Math.floor(random() * list.length)];
		const without = ['sync-collection', 'multiget'].filter(() => random() < 0.3);
		let reliable = true;

		const answer: ServerOptions['answer'] = ({ method, body }, files): Answer | undefined => {
			if (without.some((name) => body.includes(name))) return { statusCode: 405 };
			if (reliable) return undefined;
			const luck = random();
			if (luck < 0.1) return { statusCode: 503 };
			if (method === 'GET') return luck < 0.2 ? { statusCode: pick([403, 404]) } : undefined;
			if (luck < 0.13) return { statusCode: 207, body: '<d:multistatus' };
			const token = /<d:sync-token>(.*?)</.exec(body)?.[1];
			if (token && luck < 0.2) return { statusCode: pick([403, 409, 410, 412, 500]) };
			if (luck > 0.35 || body.includes('multiget')) return undefined;
			const rows = [...files]
				.filter(() => random() < 0.5)
				.map(([url, { etag }]) => row(new URL(url).pathname, `<d:getetag>${etag}</d:getetag>`));
			const next = token === undefined ? '' : `<d:sync-token>${token || '0'}</d:sync-token>`;
			const more = rowStatus('/cal/work/', '507 Insufficient Storage');
			return { statusCode: 207, body: multistatus(rows.join('') + more + next) };
		};
		const url = (uid: string) => `${work}${uid}.ics`;
		const dav = calDavServer({ files: { [url('old')]: event('old', ...oneHour) }, answer });
		const calendar = new Map([['old', '']]);
		const deleted = new Set<string>();
		const reported = new Map(calendar);
		const poll = async () => {
			const items = await dav.poll().catch(() => []);
			for (const { change, uid, summary } of items) {
				expect([change, reported.has(uid)]).toEqual([change, change !== 'created']);
				if (change !== 'deleted') reported.set(uid, summary);
				else {
					expect(deleted).toContain(uid);
					reported.delete(uid);
				}
			}
		};

		await poll();
		for (let step = 0; step < 25; step++) {
			const existing = pick([...calendar.keys()]);
			const action = existing ? pick(['add', 'change', 'remove', 'nothing']) : 'add';
			const uid = action === 'add' ? `event-${step}` : existing;
			if (action === 'remove') {
				dav.remove(url(uid));
				calendar.delete(uid);
				deleted.add(uid);
			} else if (action !== 'nothing') {
				dav.write(url(uid), event(uid, ...oneHour, `SUMMARY:${step}`));
				calendar.set(uid, String(step));
			}
			reliable = random() < 0.4;
			await poll();
		}
		reliable = true;
		await poll();
		await poll();
		expect([...reported].sort()).toEqual([...calendar].sort());
	},
);
