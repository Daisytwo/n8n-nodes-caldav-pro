import { CalDav } from '../nodes/CalDav/CalDav.node';
import { CalDavTrigger } from '../nodes/CalDav/CalDavTrigger.node';

/**
 * A CalDAV server in memory, behind the context that n8n gives to a node.
 *
 * It keeps files with ETags, answers the queries this node sends and knows
 * MOVE and sync tokens. `answer` replaces single responses, for servers that
 * behave differently.
 */

export const server = 'https://dav.example.org/';
export const work = server + 'cal/work/';
export const home = server + 'cal/home/';

export interface Request {
	method: string;
	url: string;
	headers: Record<string, string>;
	body: string;
	timeout?: number;
}
export interface Answer {
	statusCode: number;
	headers?: Record<string, string>;
	body?: string;
}
export interface ServerOptions {
	files?: Record<string, string>;
	/** Display names by calendar URL. */
	calendars?: Record<string, string>;
	/** The addresses that belong to the account. */
	addresses?: string[];
	credentials?: Record<string, unknown>;
	zone?: string;
	/** The node version. */
	version?: number;
	answer?: (request: Request, files: Map<string, StoredFile>) => Answer | undefined;
}
interface StoredFile {
	body: string;
	etag: string;
}

export const multistatus = (rows: string) =>
	`<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${rows}</d:multistatus>`;
export const row = (href: string, properties: string) =>
	`<d:response><d:href>${href}</d:href><d:propstat><d:prop>${properties}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
export const rowStatus = (href: string, status: string) =>
	`<d:response><d:href>${href}</d:href><d:status>HTTP/1.1 ${status}</d:status></d:response>`;

const uidOf = (body: string) => /^UID:(.*)$/m.exec(body)?.[1].trim() ?? '';

export function calDavServer(options: ServerOptions = {}) {
	const { calendars = { [work]: 'Work', [home]: 'Home' }, zone = 'Europe/Berlin' } = options;
	const files = new Map<string, StoredFile>();
	const log: string[] = [];
	let writes = 0;
	const write = (url: string, body: string) => {
		files.set(url, { body, etag: `"${++writes}"` });
		log.push(url);
	};
	const remove = (url: string) => {
		files.delete(url);
		log.push(url);
	};
	for (const [url, body] of Object.entries(options.files ?? {})) write(url, body);

	const path = (url: string) => new URL(url).pathname;
	const data = (url: string, body: string) => {
		const { body: ics, etag } = files.get(url)!;
		return row(
			path(url),
			`<d:getetag>${etag}</d:getetag>` +
				(body.includes('calendar-data')
					? `<c:calendar-data><![CDATA[${ics}]]></c:calendar-data>`
					: ''),
		);
	};
	const xml = (rows: string[]): Answer => ({ statusCode: 207, body: multistatus(rows.join('')) });

	function propfind({ body }: Request): Answer {
		if (body.includes('current-user-principal'))
			return xml([
				row('/', '<d:current-user-principal><d:href>/me/</d:href></d:current-user-principal>'),
			]);
		if (body.includes('calendar-home-set')) {
			const addresses = (options.addresses ?? []).map((a) => `<d:href>mailto:${a}</d:href>`);
			return xml([
				row(
					'/me/',
					'<c:calendar-home-set><d:href>/cal/</d:href></c:calendar-home-set>' +
						`<c:calendar-user-address-set>${addresses.join('')}</c:calendar-user-address-set>`,
				),
			]);
		}
		return xml(
			Object.entries(calendars).map(([url, name]) =>
				row(
					path(url),
					`<d:resourcetype><d:collection/><c:calendar/></d:resourcetype><d:displayname>${name}</d:displayname>`,
				),
			),
		);
	}

	function report({ url, body }: Request): Answer {
		const members = [...files.keys()].filter((file) => new URL('.', file).href === url);
		if (body.includes('sync-collection')) {
			const token = /<d:sync-token>(\d*)<\/d:sync-token>/.exec(body)![1];
			const changed = token ? new Set(log.slice(Number(token))) : members;
			const rows = [...changed].map((file) =>
				files.has(file) ? data(file, '') : rowStatus(path(file), '404 Not Found'),
			);
			return xml([...rows, `<d:sync-token>${log.length}</d:sync-token>`]);
		}
		if (body.includes('calendar-multiget'))
			return xml(
				members
					.filter((file) => body.includes(`<d:href>${path(file)}</d:href>`))
					.map((file) => data(file, body)),
			);
		const [, component] = /comp-filter name="(VEVENT|VTODO)"/.exec(body)!;
		const uid = /<c:text-match[^>]*>(.*?)<\/c:text-match>/.exec(body)?.[1] ?? '';
		return xml(
			members
				.filter((file) => {
					const ics = files.get(file)!.body;
					return ics.includes(`BEGIN:${component}`) && uidOf(ics).includes(uid);
				})
				.map((file) => data(file, body)),
		);
	}

	function handle(request: Request): Answer {
		const { method, url, headers, body } = request;
		if (method === 'PROPFIND') return propfind(request);
		if (method === 'REPORT') return report(request);
		const stored = files.get(url);
		if (method === 'PUT' && !stored) {
			write(url, body);
			return { statusCode: 201, headers: { etag: files.get(url)!.etag } };
		}
		if (headers['If-None-Match'] === '*') return { statusCode: 412 };
		if (!stored) return { statusCode: 404 };
		if (headers['If-Match'] && headers['If-Match'] !== stored.etag) return { statusCode: 412 };
		if (method === 'GET')
			return { statusCode: 200, headers: { etag: stored.etag }, body: stored.body };
		if (method === 'DELETE') {
			remove(url);
			return { statusCode: 204 };
		}
		if (method === 'MOVE') {
			if (files.has(headers.Destination)) return { statusCode: 412 };
			write(headers.Destination, stored.body);
			remove(url);
			return { statusCode: 201 };
		}
		write(url, body);
		return { statusCode: 204, headers: { etag: files.get(url)!.etag } };
	}

	const requests: Request[] = [];
	const warnings: string[] = [];
	const state: Record<string, any> = {};
	const context = {
		getNode: () => ({
			name: 'CalDAV',
			type: 'calDav',
			typeVersion: options.version ?? 3,
			id: 'node',
			parameters: {},
		}),
		getCredentials: async () => ({
			serverUrl: server,
			username: 'me',
			password: 'secret',
			...options.credentials,
		}),
		getInputData: () => [{ json: {} }],
		getTimezone: () => zone,
		getWorkflowStaticData: () => state,
		continueOnFail: () => false,
		logger: { debug() {}, info() {}, error() {}, warn: (text: string) => warnings.push(text) },
		helpers: {
			httpRequestWithAuthentication: async (_name: string, sent: any) => {
				const request: Request = { headers: {}, ...sent, body: sent.body ?? '' };
				requests.push(request);
				const answer = options.answer?.(request, files) ?? handle(request);
				return { headers: {}, body: '', ...answer };
			},
		},
	};

	/** Execute one operation and return the output items. */
	async function run(
		operation: string,
		parameters: Record<string, unknown> = {},
	): Promise<Array<Record<string, any>>> {
		const all: Record<string, unknown> = {
			resource: 'event',
			calendar: work,
			operation,
			...parameters,
		};
		const [items] = await new CalDav().execute.call({
			...context,
			getNodeParameter: (name: string, _item: number, fallback: unknown) => all[name] ?? fallback,
		} as any);
		return items.map(({ json }) => json);
	}

	/** Run the trigger once. Its memory is kept in `state`. */
	async function poll(
		triggerOn = 'changed',
		parameters: Record<string, unknown> = {},
		mode = 'trigger',
	): Promise<Array<Record<string, any>>> {
		const all: Record<string, unknown> = { calendar: work, triggerOn, ...parameters };
		const result = await new CalDavTrigger().poll.call({
			...context,
			getMode: () => mode,
			getActivationMode: () => 'activate',
			getNodeParameter: (name: string, fallback: unknown) => all[name] ?? fallback,
		} as any);
		return (result?.[0] ?? []).map(({ json }) => json);
	}

	return {
		run,
		poll,
		state,
		warnings,
		requests,
		context,
		write,
		remove,
		/** What a file contains now. */
		read: (url: string) => files.get(url)?.body,
		urls: () => [...files.keys()],
		/** The requests that change something. */
		changes: () => requests.filter(({ method }) => /PUT|DELETE|MOVE/.test(method)),
	};
}

/** A calendar file with one VEVENT. */
export function event(uid: string, ...properties: string[]): string {
	return calendarFile(vevent(uid, ...properties));
}
export function vevent(uid: string, ...properties: string[]): string {
	return [
		'BEGIN:VEVENT',
		`UID:${uid}`,
		'DTSTAMP:20260101T000000Z',
		...properties,
		'END:VEVENT',
	].join('\r\n');
}
export function calendarFile(...parts: string[]): string {
	return [
		'BEGIN:VCALENDAR',
		'VERSION:2.0',
		'PRODID:-//Test//EN',
		...parts,
		'END:VCALENDAR',
		'',
	].join('\r\n');
}
/** The properties that make an event last one hour on 24 March 2027 in Berlin. */
export const oneHour = [
	'DTSTART;TZID=Europe/Berlin:20270324T100000',
	'DTEND;TZID=Europe/Berlin:20270324T110000',
];
/** One window around everything in 2027. */
export const in2027 = { timeMin: '2027-01-01', timeMax: '2028-01-01', returnAll: true };
