import type {
	IExecuteFunctions,
	IHttpRequestMethods,
	IHttpRequestOptions,
	ILoadOptionsFunctions,
	IPollFunctions,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError } from 'n8n-workflow';
import { XMLParser, XMLValidator } from '../vendor';
import { calendarDiagnostic, connectionAdvice } from '../CalendarDiagnostics';
import type { ParsedEtag } from '../types';
export type RequestCtx = IExecuteFunctions | ILoadOptionsFunctions | IPollFunctions;
export type DavResponse = {
	statusCode: number;
	body: string;
	headers: Record<string, string | string[]>;
};

export const xmlParser = new XMLParser({
	ignoreAttributes: false,
	attributeNamePrefix: '@_',
	removeNSPrefix: true,
	parseTagValue: false,
	trimValues: true,
	allowBooleanAttributes: true,
	// SOGo and others write "ä" as "&#228;", which is only decoded with this option.
	htmlEntities: true,
});

/**
 * Anything with a scheme and an authority — "https://…", but also "file://…",
 * which must not slip through as if it were a relative path. A bare
 * "abc:def.ics" is a legal resource name, not a URL, so the "//" is required.
 */
export const ABSOLUTE_URL = /^[a-z][a-z0-9+.-]*:\/\//i;

export function parseEtag(header: string | string[] | undefined): ParsedEtag | undefined {
	const raw = Array.isArray(header) ? header.find((v) => String(v).trim()) : header;
	if (!raw) return undefined;
	const text = String(raw).trim();
	if (!text) return undefined;
	const quoted = /^(W\/)?"([^"]*)"$/i.exec(text);
	if (quoted) return { value: quoted[2], weak: Boolean(quoted[1]) };
	const weak = /^W\//i.test(text);
	return { value: text.replace(/^W\//i, '').replace(/^"|"$/g, ''), weak };
}

export function etagValue(header: string | string[] | undefined): string | undefined {
	return parseEtag(header)?.value;
}

export function ifMatchHeader(header: string | string[] | undefined): string | undefined {
	const etag = parseEtag(header);
	return etag && !etag.weak ? `"${etag.value}"` : undefined;
}

/** iCloud keeps every account on a host of its own, such as p42-caldav.icloud.com. */
function icloudRegion(url: URL): string | undefined {
	if (url.protocol !== 'https:' || url.port) return;
	return /^(?:p\d+-)?caldav\.(icloud\.com(?:\.cn)?)$/.exec(url.hostname)?.[1];
}

/**
 * Absolutise a possibly-relative href returned by the server (CalDAV servers
 * often return path-only hrefs like "/calendars/user/uuid/"). We resolve
 * against the origin of `baseUrl`: the URL that was requested, or the credential's
 * Server URL for a value from a field.
 *
 * An href that already names an origin must name *this* one. Every request the
 * node makes goes out through httpRequestWithAuthentication, which attaches the
 * credential's Basic auth from the credential rather than from the URL — so a
 * request aimed at another host would hand that host the account's password.
 * Event URL, Calendar, Target Calendar and the credential's Default Calendar
 * are all free text that ends up here, and when the node runs as an AI Agent
 * tool their values can come from event text the agent has just read.
 *
 * Only the origin is compared. Calendars live at wildly different paths across
 * providers, and constraining those would break legitimate setups.
 */
export function absoluteUrl(href: string, baseUrl: string, field = 'The URL'): string {
	if (!href) return href;
	const base = URL.canParse(baseUrl) ? new URL(baseUrl) : undefined;
	if (!base)
		throw new Error(
			`The CalDAV server URL is not a valid URL: "${baseUrl}". Check "Server URL" in the credential.`,
		);
	if (!ABSOLUTE_URL.test(href)) return `${base.origin}${href.startsWith('/') ? '' : '/'}${href}`;
	if (!URL.canParse(href)) throw new Error(`${field} is not a valid URL: ${href}`);
	const target = new URL(href);
	const region = icloudRegion(target);
	if (target.origin !== base.origin && (!region || region !== icloudRegion(base))) {
		throw new Error(
			`${field} points at ${target.origin}, but the configured CalDAV server is ${base.origin}. ` +
				'Refusing to send the credential there. Use a URL on the configured server, or ' +
				'change "Server URL" in the CalDAV credential if the calendar really lives elsewhere.',
		);
	}
	return href;
}

/**
 * One spelling per address, for comparisons. Servers, calendar apps and people
 * escape characters such as "@" differently. Requests keep the original.
 */
export function canonicalUrl(url: string): string {
	const { origin, pathname, search } = new URL(url);
	const path = pathname.split('/').map((part) => {
		try {
			return encodeURIComponent(decodeURIComponent(part));
		} catch {
			return part;
		}
	});
	return origin + path.join('/') + search;
}

/** Whether a URL names an entry of this calendar, and not the calendar itself. */
export function isInCalendar(url: string, calendarUrl: string): boolean {
	const calendar = canonicalUrl(calendarUrl).replace(/\/*$/, '/');
	const [target] = canonicalUrl(url).split('?');
	return target.startsWith(calendar) && /^[^/]+$/.test(target.slice(calendar.length));
}

/**
 * A resource's file name, for log messages. The rest of the URL stays out of the
 * log because providers put the account name in the path.
 */
export function resourceName(url: string): string {
	return url.split(/[?#]/)[0].split('/').filter(Boolean).pop() ?? '';
}

/** Where an href in a multistatus response came from, for error messages. */
export const SERVER_HREF = 'A URL returned by the CalDAV server';

/**
 * How many milliseconds the poll of a trigger has left, or undefined for a normal run.
 * n8n stops a poll after 45 seconds, whatever it is waiting for. Only newer versions
 * of it say how much of that is left.
 */
export function pollBudget(ctx: RequestCtx): number | undefined {
	if (!('getActivationMode' in ctx)) return;
	const { getPollBudgetMs } = ctx as { getPollBudgetMs?: () => number };
	return Math.min(getPollBudgetMs?.call(ctx) ?? Infinity, 35000);
}

/** Say what to do about a request that got no answer. */
function connectionError(ctx: RequestCtx, error: unknown): NodeApiError {
	// n8n has usually wrapped the error already, in a message that helps nobody.
	const failure =
		error instanceof NodeApiError ? error : new NodeApiError(ctx.getNode(), error as JsonObject);
	const { cause, message } = calendarDiagnostic(error);
	const description = connectionAdvice(cause);
	return description ? Object.assign(failure, { message, description }) : failure;
}

/**
 * What became of a write. With 207, the server answers in the body, and that can be a
 * failure (RFC 4918, section 9.9.4). Undefined if it does not say.
 */
function writeStatus({ statusCode, body }: DavResponse): number | undefined {
	if (statusCode !== 207) return statusCode;
	if (XMLValidator.validate(body) !== true) return undefined;
	const codes = extractResponses(body)
		.flatMap(({ status, propstat }) => [status, ...[propstat].flat().map((part) => part?.status)])
		.map((line) => Number(/ (\d{3})\b/.exec(String(line))?.[1]))
		.filter(Boolean);
	return codes.find((code) => code >= 300) ?? codes[0];
}

/**
 * Low-level authenticated CalDAV request. Uses httpRequestWithAuthentication
 * so that the credential's authenticate() hook injects Basic auth. `longest` limits
 * the wait for the answer in milliseconds.
 */
export async function davRequest(
	this: RequestCtx,
	method: string,
	url: string,
	body?: string,
	extraHeaders?: Record<string, string>,
	longest = Infinity,
): Promise<DavResponse> {
	const limit = Math.min(pollBudget(this) ?? Infinity, longest);
	const options: IHttpRequestOptions = {
		method: method as IHttpRequestMethods,
		url,
		headers: {
			'Content-Type': 'application/xml; charset=utf-8',
			Accept: 'application/xml, text/xml, text/calendar',
			...extraHeaders,
		},
		body,
		returnFullResponse: true,
		ignoreHttpStatusErrors: true,
		json: false,
		// The credential sets the timeout for everything else.
		...(limit === Infinity ? {} : { timeout: Math.max(1000, limit) }),
	};
	let response: DavResponse;
	try {
		response = await this.helpers.httpRequestWithAuthentication.call(this, 'calDavApi', options);
	} catch (error) {
		throw connectionError(this, error);
	}
	const status = ['PUT', 'DELETE', 'MOVE'].includes(method)
		? writeStatus(response)
		: response.statusCode;
	if (status === undefined)
		throw new Error(
			`The server did not say whether ${method} worked for ${url}. Check the calendar before you try again.`,
		);
	if (status < 200 || status >= 300) {
		const msg = `CalDAV ${method} ${url} failed: ${status}`;
		throw new NodeApiError(
			this.getNode(),
			{ message: msg, description: response.body } as unknown as JsonObject,
			{ httpCode: String(status) },
		);
	}
	return response;
}

/**
 * Extract href values from a WebDAV multistatus response XML. Each
 * d:response has one d:href identifying the resource it describes.
 */
export function extractResponses(xml: string, strict = false): any[] {
	const parsed = xmlParser.parse(xml);
	if (strict && !Object.hasOwn(parsed, 'multistatus')) {
		throw new Error('Invalid CalDAV multistatus response');
	}
	const root = parsed.multistatus;
	if (!root) return [];
	const responses = root.response;
	if (responses == null) return [];
	return Array.isArray(responses) ? responses : [responses];
}

/** Whether a row stands for results that the server has left out (RFC 6578, section 3.6). */
export function isCutOff(row: any): boolean {
	return / 507\b/.test(String(row.status?.['#text'] ?? row.status));
}

export function getFirstPropstat(resp: any): any {
	const ps = resp.propstat;
	if (!ps) return null;
	const arr = Array.isArray(ps) ? ps : [ps];
	return arr.find((p) => !p.status || /200/.test(p.status)) ?? arr[0];
}

// A missing or unreadable result must never look like an empty calendar at write time.
export function invitationResources(xml: string, calendar: string) {
	if (XMLValidator.validate(xml) !== true) throw new Error('Invalid CalDAV multistatus response');
	return extractResponses(xml, true).map((r) => {
		const part = getFirstPropstat(r);
		const data = part?.prop?.['calendar-data'];
		const raw = typeof data === 'string' ? data : data?.['#text'];
		if (!raw || !r.href || (part.status && !/\s200\b/.test(part.status))) {
			throw new Error('Incomplete CalDAV calendar query');
		}
		const url = absoluteUrl(r.href, calendar, SERVER_HREF);
		if (!isInCalendar(url, calendar)) throw new Error('Unexpected calendar resource URL');
		return { url, raw: String(raw), etag: ifMatchHeader(part.prop.getetag) };
	});
}
