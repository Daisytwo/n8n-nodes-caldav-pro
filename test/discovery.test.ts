import { describe, expect, it } from 'vitest';
import {
	absoluteUrl,
	canonicalUrl,
	isInCalendar,
	parseCalendarQueryResponse,
} from '../nodes/CalDav/GenericFunctions';
import {
	calDavServer,
	event,
	home,
	in2027,
	multistatus,
	oneHour,
	row,
	server,
	work,
} from './server';

const listed = (href: string, name: string) =>
	row(href, `<d:displayname>${name}</d:displayname><d:resourcetype><c:calendar/></d:resourcetype>`);
const answer = (rows: string) => ({ statusCode: 207, body: multistatus(rows) });

describe('iCloud, which gives every account a host of its own', () => {
	const cloud = 'https://caldav.icloud.com/';
	const own = 'https://p42-caldav.icloud.com:443/123/calendars/';
	const calendar = 'https://p42-caldav.icloud.com/123/calendars/home/';
	const connect = () =>
		calDavServer({
			credentials: { serverUrl: cloud },
			answer: ({ method, url, body, headers }) => {
				if (method === 'PROPFIND') {
					if (body.includes('current-user-principal'))
						return answer(
							row(
								'/',
								'<d:current-user-principal><d:href>/123/principal/</d:href></d:current-user-principal>',
							),
						);
					if (body.includes('calendar-home-set'))
						return answer(
							row(
								'/123/principal/',
								`<c:calendar-home-set><d:href>${own}</d:href></c:calendar-home-set>`,
							),
						);
					expect(url).toBe(own);
					return answer(listed('/123/calendars/home/', 'Home'));
				}
				if (method === 'REPORT')
					return answer(
						row(
							'/123/calendars/home/a.ics',
							`<d:getetag>"1"</d:getetag><c:calendar-data><![CDATA[${event('a', ...oneHour)}]]></c:calendar-data>`,
						),
					);
				if (method === 'GET')
					return url === calendar + 'a.ics'
						? { statusCode: 200, headers: { etag: '"1"' }, body: event('a', ...oneHour) }
						: { statusCode: 404 };
				expect(headers['If-Match'] ?? headers['If-None-Match']).toBeDefined();
				return { statusCode: 204 };
			},
		});
	it('lists calendars and events there', async () => {
		const dav = connect();
		expect(await dav.run('getAll', { resource: 'calendar' })).toMatchObject([
			{ displayName: 'Home', url: calendar },
		]);
		const [item] = await dav.run('getAll', { ...in2027, calendar: '__ALL__' });
		expect(item).toMatchObject({ uid: 'a', url: calendar + 'a.ics', calendarUrl: calendar });
	});
	it('writes there with the values that a read returned', async () => {
		const dav = connect();
		await dav.run('update', { calendar, eventUrl: calendar + 'a.ics', summary: 'New' });
		await dav.run('delete', { calendar, eventUrl: '/123/calendars/home/a.ics' });
		const urls = dav.changes().map(({ url }) => url);
		expect(urls).toEqual([calendar + 'a.ics', calendar + 'a.ics']);
	});
	it.each([
		'https://caldav.icloud.com.example.org/123/',
		'https://p42-caldav.icloud.com.cn/123/',
		'https://p42-calendar.icloud.com/123/',
		'https://xp42-caldav.icloud.com/123/',
		'http://p42-caldav.icloud.com/123/',
		'https://p42-caldav.icloud.com:8443/123/',
	])('never sends the password to %s', async (url) => {
		expect(() => absoluteUrl(url, cloud)).toThrow('Refusing to send the credential');
		const dav = connect();
		await expect(dav.run('getAll', { ...in2027, calendar: url })).rejects.toThrow('Refusing');
		expect(dav.requests).toEqual([]);
	});
	it('grants this to no other provider', () => {
		expect(() => absoluteUrl('https://p1-dav.example.org/', server)).toThrow('Refusing');
		expect(() => absoluteUrl('https://p1-caldav.icloud.com/', server)).toThrow('Refusing');
	});
});

describe('the list of calendars', () => {
	it('covers every home and names each calendar once', async () => {
		const dav = calDavServer({
			answer: ({ url, body }) => {
				if (body.includes('calendar-home-set'))
					return answer(
						row(
							'/me/',
							'<c:calendar-home-set><d:href>/cal/</d:href><d:href>/shared</d:href></c:calendar-home-set>',
						),
					);
				if (url === server + 'cal/')
					return answer(listed('/cal/work/', 'Work') + listed('/shared/team%40x/', 'Team'));
				if (url === server + 'shared/') return answer(listed('/shared/team@x/', 'Team'));
				return undefined;
			},
		});
		const calendars = await dav.run('getAll', { resource: 'calendar' });
		expect(calendars.map(({ displayName }) => displayName)).toEqual(['Work', 'Team']);
	});
	it('reads names that SOGo writes with numbered characters', async () => {
		const dav = calDavServer({
			answer: ({ body }) =>
				body.includes('resourcetype')
					? answer(listed('/cal/work/', 'B&#252;ro &amp; K&#xFC;che'))
					: undefined,
		});
		const [calendar] = await dav.run('getAll', { resource: 'calendar' });
		expect(calendar.displayName).toBe('Büro & Küche');
	});
	it('reads events with numbered characters', () => {
		const ics = event('a', ...oneHour, 'SUMMARY:Gr&#252;&#223;e &amp;amp; mehr').replaceAll(
			'\r',
			'&#13;',
		);
		const xml = multistatus(row('/a.ics', `<c:calendar-data>${ics}</c:calendar-data>`));
		expect(parseCalendarQueryResponse(xml, server, server)[0].summary).toBe('Grüße &amp; mehr');
	});
});

describe('Default Calendar', () => {
	const calendars = {
		[work]: 'Work',
		[home]: 'Workshop',
		[server + 'cal/team-work/']: 'Network',
	};
	const resolve = async (defaultCalendar: string) => {
		const dav = calDavServer({ calendars, credentials: { defaultCalendar } });
		const input = { summary: 'x', start: '2027-05-04T14:00', end: '2027-05-04T15:00' };
		await dav.run('create', { ...input, calendar: '__DEFAULT__', additionalFields: { uid: 'x' } });
		return dav.urls()[0].slice(0, -'x.ics'.length);
	};
	it.each([
		['the exact name', 'work', work],
		['the folder', 'home', home],
		['a part of the name', 'shop', home],
		['a part of the address', 'team-', server + 'cal/team-work/'],
	])('accepts %s', async (_name, hint, expected) => {
		expect(await resolve(hint)).toBe(expected);
	});
	it('names the candidates of an unclear hint', async () => {
		await expect(resolve('wor')).rejects.toThrow('matched 3 calendars (Work, Workshop, Network)');
	});
});

describe('addresses in different spellings', () => {
	it.each([
		['/a@b/c.ics', '/a%40b/c.ics'],
		['/a%C3%BC/', '/aü/'],
		['/a b/', '/a%20b/'],
	])('%s and %s are the same', (a, b) => {
		expect(canonicalUrl(server + a.slice(1))).toBe(canonicalUrl(server + b.slice(1)));
	});
	it('keeps an escaped slash apart from a real one', () => {
		expect(canonicalUrl(server + 'a%2Fb')).not.toBe(canonicalUrl(server + 'a/b'));
	});
	it('decides which calendar an event belongs to', () => {
		const calendar = server + 'me%40x/work/';
		expect(isInCalendar(server + 'me@x/work/a.ics', calendar)).toBe(true);
		for (const path of ['me@x/work/', 'me@x/work/b/a.ics', 'me@x/worked/a.ics', 'me@x/work/a/'])
			expect(isInCalendar(server + path, calendar)).toBe(false);
	});
	it('does not query a calendar twice', async () => {
		const calendar = server + 'me%40x/work/';
		const dav = calDavServer({ files: { [calendar + 'a.ics']: event('a', ...oneHour) } });
		const [result] = await dav.run('getAll', {
			...in2027,
			calendar,
			additionalCalendars: [server + 'me@x/work'],
			aggregate: true,
		});
		expect(result.calendarsRequested).toBe(1);
	});
});

describe('the calendar dropdown', () => {
	const options = async (dav: ReturnType<typeof calDavServer>, name: string) => {
		const { CalDav } = await import('../nodes/CalDav/CalDav.node');
		const { CalDavTrigger } = await import('../nodes/CalDav/CalDavTrigger.node');
		const node = name === 'trigger' ? new CalDavTrigger() : new CalDav();
		const load = (node.methods.loadOptions as any)[
			name === 'additional' ? 'getIndividualCalendars' : 'getCalendars'
		];
		return load.call({ ...dav.context, getNodeParameter: () => 'event' });
	};
	it.each(['node', 'additional', 'trigger'])('explains an empty list in the %s', async (name) => {
		const list = await options(calDavServer({ calendars: {} }), name);
		if (name === 'additional') expect(list).toEqual([]);
		else expect(list).toEqual([{ name: expect.stringContaining('No Calendars Found'), value: '' }]);
	});
	it.each(['node', 'additional', 'trigger'])(
		'marks what cannot be written in the %s',
		async (name) => {
			const readOnly =
				'<d:current-user-privilege-set><d:privilege><d:read/></d:privilege></d:current-user-privilege-set>';
			const dav = calDavServer({
				answer: ({ body }) =>
					body.includes('resourcetype')
						? answer(
								listed('/cal/holidays/', 'Holidays').replace(
									'<d:displayname>',
									readOnly + '<d:displayname>',
								) + listed('/cal/work/', 'Work'),
							)
						: undefined,
			});
			expect((await options(dav, name)).map((option: any) => option.name).slice(-2)).toEqual([
				'Work',
				'🔒 Holidays (Read-Only)',
			]);
		},
	);
	it('shows neither address nor user name if the server refuses', async () => {
		const dav = calDavServer({ answer: () => ({ statusCode: 401, body: 'user me' }) });
		for (const name of ['node', 'trigger'])
			await expect(options(dav, name)).rejects.toMatchObject({
				message: 'CalDAV credentials were rejected (HTTP 401).',
			});
	});
});
