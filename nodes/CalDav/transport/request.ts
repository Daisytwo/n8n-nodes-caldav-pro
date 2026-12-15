import type {
	IExecuteFunctions,
	IHttpRequestMethods,
	IHttpRequestOptions,
	ILoadOptionsFunctions,
	IPollFunctions,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError } from 'n8n-workflow';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import type { ParsedEtag } from '../types';
export type RequestCtx = IExecuteFunctions | ILoadOptionsFunctions | IPollFunctions;

export const xmlParser = new XMLParser({
	ignoreAttributes: false,
	attributeNamePrefix: '@_',
	removeNSPrefix: true,
	parseTagValue: false,
	trimValues: true,
	allowBooleanAttributes: true,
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

/**
 * Absolutise a possibly-relative href returned by the server (CalDAV servers
 * often return path-only hrefs like "/calendars/user/uuid/"). We resolve
 * against the credential's serverUrl origin.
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
	let base: URL;
	try {
		base = new URL(baseUrl);
	} catch {
		throw new Error(
			`The CalDAV server URL is not a valid URL: "${baseUrl}". Check "Server URL" in the credential.`,
		);
	}
	if (ABSOLUTE_URL.test(href)) {
		let origin: string;
		try {
			origin = new URL(href).origin;
		} catch {
			throw new Error(`${field} is not a valid URL: ${href}`);
		}
		if (origin !== base.origin) {
			throw new Error(
				`${field} points at ${origin}, but the configured CalDAV server is ${base.origin}. ` +
					'Refusing to send the credential there. Use a URL on the configured server, or ' +
					'change "Server URL" in the CalDAV credential if the calendar really lives elsewhere.',
			);
		}
		return href;
	}
	return `${base.origin}${href.startsWith('/') ? '' : '/'}${href}`;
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
 * Low-level authenticated CalDAV request. Uses httpRequestWithAuthentication
 * so that the credential's authenticate() hook injects Basic auth.
 */
export async function davRequest(
	this: RequestCtx,
	method: string,
	url: string,
	body?: string,
	extraHeaders?: Record<string, string>,
): Promise<{ statusCode: number; body: string; headers: Record<string, string | string[]> }> {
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
	};
	try {
		const response = (await this.helpers.httpRequestWithAuthentication.call(
			this,
			'calDavApi',
			options,
		)) as { statusCode: number; body: string; headers: Record<string, string | string[]> };
		if (response.statusCode < 200 || response.statusCode >= 300) {
			const msg = `CalDAV ${method} ${url} failed: ${response.statusCode}`;
			throw new NodeApiError(
				this.getNode(),
				{ message: msg, description: response.body } as unknown as JsonObject,
				{ httpCode: String(response.statusCode) },
			);
		}
		return response;
	} catch (error) {
		if (error instanceof NodeApiError) throw error;
		throw new NodeApiError(this.getNode(), error as JsonObject);
	}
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
		if (
			!url.startsWith(calendar) ||
			new URL(url).href !== url ||
			url === calendar ||
			url.slice(calendar.length).includes('/')
		) {
			throw new Error('Unexpected calendar resource URL');
		}
		return { url, raw: String(raw), etag: ifMatchHeader(part.prop.getetag) };
	});
}
