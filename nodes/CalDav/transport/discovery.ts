import type { IExecuteFunctions } from 'n8n-workflow';
import { calendarDiagnostic } from '../CalendarDiagnostics';
import type { CalDavCalendar, CalDavEvent } from '../types';
import {
	ABSOLUTE_URL,
	type RequestCtx,
	absoluteUrl,
	SERVER_HREF,
	davRequest,
	getFirstPropstat,
	extractResponses,
} from './request';
/**
 * Best-effort discovery of the user's calendar-home-set. Walks the RFC 6764
 * well-known chain, then falls back to provider-conventional paths.
 * Every step is debug-logged so misconfigurations are traceable.
 */
export async function discoverCalendarHome(
	this: RequestCtx,
	serverUrl: string,
	username: string,
): Promise<string> {
	const base = serverUrl.replace(/\/$/, '');
	const logger = (this as IExecuteFunctions).logger;

	const principalBody = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:"><d:prop><d:current-user-principal/></d:prop></d:propfind>`;
	const homeBody = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop><c:calendar-home-set/></d:prop>
</d:propfind>`;

	const tryPrincipal = async (url: string): Promise<string | null> => {
		try {
			const resp = await davRequest.call(this, 'PROPFIND', url, principalBody, { Depth: '0' });
			for (const r of extractResponses(resp.body)) {
				const href = getFirstPropstat(r)?.prop?.['current-user-principal']?.href;
				if (href) return absoluteUrl(href, serverUrl, SERVER_HREF);
			}
		} catch (e) {
			logger?.debug(`[CalDAV] principal probe failed: ${calendarDiagnostic(e).cause}`);
		}
		return null;
	};

	const tryHome = async (url: string): Promise<string | null> => {
		try {
			const resp = await davRequest.call(this, 'PROPFIND', url, homeBody, { Depth: '0' });
			for (const r of extractResponses(resp.body)) {
				const href = getFirstPropstat(r)?.prop?.['calendar-home-set']?.href;
				if (href) {
					const home = absoluteUrl(href, serverUrl, SERVER_HREF);
					return home.endsWith('/') ? home : `${home}/`;
				}
			}
		} catch (e) {
			logger?.debug(`[CalDAV] home probe failed: ${calendarDiagnostic(e).cause}`);
		}
		return null;
	};

	// Step 1: RFC 6764 well-known path. Note: some servers (Infomaniak) 302-redirect
	// to http:// which HTTP clients may refuse to follow — we just swallow the failure.
	logger?.debug(`[CalDAV] discover step 1: well-known/caldav`);
	let principalUrl = await tryPrincipal(`${base}/.well-known/caldav`);

	// Step 2: PROPFIND on server root — SabreDAV-based servers (Infomaniak) expose
	// current-user-principal here. This is the most portable discovery path.
	if (!principalUrl) {
		logger?.debug('[CalDAV] discover step 2: PROPFIND server root');
		principalUrl = await tryPrincipal(`${base}/`);
	}

	// Step 3: principal -> calendar-home-set
	if (principalUrl) {
		logger?.debug('[CalDAV] discover step 3: principal home-set');
		const home = await tryHome(principalUrl);
		if (home) {
			logger?.debug('[CalDAV] calendar-home-set found');
			return home;
		}
	}

	// Step 4: conventional principals path, without "/users/" segment
	const altPrincipal = `${base}/principals/${encodeURIComponent(username)}/`;
	logger?.debug('[CalDAV] discover step 4: fallback principal');
	const altHome = await tryHome(altPrincipal);
	if (altHome) return altHome;

	// Step 5: legacy /principals/users/ (CalendarServer/DAViCal convention)
	const legacyPrincipal = `${base}/principals/users/${encodeURIComponent(username)}/`;
	logger?.debug('[CalDAV] discover step 5: legacy principal');
	const legacyHome = await tryHome(legacyPrincipal);
	if (legacyHome) return legacyHome;

	// Step 6: last-resort conventional calendars path
	const fallback = `${base}/calendars/${encodeURIComponent(username)}/`;
	logger?.debug('[CalDAV] discover step 6: last-resort home');
	return fallback;
}

/**
 * Resolve the credential's "Default Calendar" hint into a concrete URL.
 * The hint can be a full URL, a UUID fragment, or a display-name substring
 * (case-insensitive). Throws if the hint is empty, unmatched, or ambiguous.
 */
export async function resolveDefaultCalendar(
	this: RequestCtx,
	serverUrl: string,
	username: string,
): Promise<string> {
	const creds = (await this.getCredentials('calDavApi')) as { defaultCalendar?: string };
	const hint = (creds.defaultCalendar ?? '').trim();
	if (!hint) {
		throw new Error(
			'No default calendar configured. Open the CalDAV credential and set "Default Calendar", or pick a specific calendar in the node.',
		);
	}
	if (ABSOLUTE_URL.test(hint)) {
		const url = absoluteUrl(hint, serverUrl, "The credential's Default Calendar");
		return url.endsWith('/') ? url : `${url}/`;
	}
	const calendars = await discoverCalendars.call(this, serverUrl, username);
	const lower = hint.toLowerCase();
	const matches = calendars.filter(
		(c) => c.url.toLowerCase().includes(lower) || c.displayName.toLowerCase().includes(lower),
	);
	if (matches.length === 0) {
		throw new Error(
			`Default Calendar hint "${hint}" did not match any calendar. Available: ${calendars.map((c) => c.displayName).join(', ')}`,
		);
	}
	if (matches.length > 1) {
		throw new Error(
			`Default Calendar hint "${hint}" matched ${matches.length} calendars (${matches.map((c) => c.displayName).join(', ')}). Make the hint more specific (e.g. paste the UUID fragment).`,
		);
	}
	const url = matches[0].url;
	return url.endsWith('/') ? url : `${url}/`;
}

/**
 * Lower-case substring search across summary, description, and location.
 * Used for client-side text filtering in the Search operation since CalDAV
 * `text-match` only filters on a single property at a time.
 */
export function eventMatchesText(ev: CalDavEvent, query: string): boolean {
	if (!query) return true;
	const q = query.toLowerCase();
	const haystack = [ev.summary, ev.description, ev.location, ev.uid]
		.filter(Boolean)
		.map((s) => String(s).toLowerCase())
		.join(' \u0001 ');
	return haystack.includes(q);
}

/**
 * Parse a user-supplied comma-separated list of patterns into matchers.
 * Each entry can be:
 *   - a literal substring (case-insensitive `includes`) — easy mode, e.g.
 *     "190b2e38" matches any URL containing that UUID fragment, "Privat"
 *     matches any name containing "privat".
 *   - a regex wrapped in slashes, e.g. "/^Team /" or "/holiday/i" — for
 *     anchored or flag-controlled matches.
 */
function parsePatterns(input: string | undefined): Array<(value: string) => boolean> {
	if (!input || !input.trim()) return [];
	return input
		.split(',')
		.map((p) => p.trim())
		.filter(Boolean)
		.map((pattern) => {
			const re = /^\/(.+)\/([gimsuy]*)$/.exec(pattern);
			if (re) {
				try {
					const r = new RegExp(re[1], re[2]);
					return (value: string) => {
						r.lastIndex = 0;
						return r.test(value);
					};
				} catch {
					// Fall through to literal match if regex is invalid.
				}
			}
			const lower = pattern.toLowerCase();
			return (value: string) => value.toLowerCase().includes(lower);
		});
}

/**
 * List all calendar collections under calendar-home-set. We filter on
 * resourcetype containing <c:calendar/> so subscribed feeds or principals
 * don't leak into the dropdown. Then apply the user's allow/block lists
 * from the credential (allow-list first, block-list always wins).
 */
/**
 * Whether the account lacks write access to a collection, from the DAV
 * current-user-privilege-set the listing asked for.
 *
 * Returns undefined when the server reports no privileges at all — that means
 * "unknown", not "read-only", and must not be used to block writes.
 */
function readOnlyFromPrivileges(prop: any): boolean | undefined {
	const entries = prop?.['current-user-privilege-set']?.privilege;
	if (!entries) return undefined;
	const names: string[] = [];
	for (const entry of Array.isArray(entries) ? entries : [entries]) {
		if (entry && typeof entry === 'object') names.push(...Object.keys(entry));
		else if (typeof entry === 'string') names.push(entry);
	}
	if (!names.length) return undefined;
	return !names.some((n) => n === 'write' || n === 'write-content' || n === 'all');
}

/**
 * Per-execution memo for the calendar list.
 *
 * n8n hands `execute` one context object for the whole node run, so keying on
 * it gives exactly "once per execution" and lets the entry be collected when
 * the run ends. Without this, discovery — a chain of up to six PROPFINDs —
 * repeated for every input item, and again inside resolveDefaultCalendar.
 */
const calendarListCache = new WeakMap<object, Map<string, Promise<CalDavCalendar[]>>>();

export async function discoverCalendars(
	this: RequestCtx,
	serverUrl: string,
	username: string,
): Promise<CalDavCalendar[]> {
	let perContext = calendarListCache.get(this);
	if (!perContext) {
		perContext = new Map();
		calendarListCache.set(this, perContext);
	}
	const key = `${serverUrl}\n${username}`;
	const cached = perContext.get(key);
	if (cached) return cached;

	const pending = discoverCalendarsUncached.call(this, serverUrl, username);
	perContext.set(key, pending);
	// A transient failure must not poison the rest of the run.
	pending.catch(() => perContext.delete(key));
	return pending;
}

async function discoverCalendarsUncached(
	this: RequestCtx,
	serverUrl: string,
	username: string,
): Promise<CalDavCalendar[]> {
	const home = await discoverCalendarHome.call(this, serverUrl, username);
	// current-user-privilege-set rides along on the listing we already make, so
	// knowing which calendars are writable costs no extra request.
	const body = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/" xmlns:ic="http://apple.com/ns/ical/">
  <d:prop>
    <d:resourcetype/>
    <d:displayname/>
    <d:current-user-privilege-set/>
    <cs:getctag/>
    <ic:calendar-color/>
  </d:prop>
</d:propfind>`;
	const resp = await davRequest.call(this, 'PROPFIND', home, body, { Depth: '1' });
	const responses = extractResponses(resp.body);
	const calendars: CalDavCalendar[] = [];
	for (const r of responses) {
		const href = r.href;
		if (!href) continue;
		const ps = getFirstPropstat(r);
		const prop = ps?.prop;
		const rt = prop?.resourcetype;
		if (!rt || rt.calendar === undefined) continue;
		const display = prop?.displayname;
		const displayName = typeof display === 'string' ? display : (display?.['#text'] ?? href);
		calendars.push({
			url: absoluteUrl(href, serverUrl, SERVER_HREF),
			displayName: String(displayName).trim() || href,
			color: prop?.['calendar-color'],
			ctag: prop?.['getctag'],
			readOnly: readOnlyFromPrivileges(prop),
		});
	}

	// Apply allow/block filters from the credential.
	let creds: { calendarAllowList?: string; calendarBlockList?: string } = {};
	try {
		creds = (await this.getCredentials('calDavApi')) as typeof creds;
	} catch {
		// In rare contexts (tests) credentials may be unavailable; skip filtering.
	}
	const allow = parsePatterns(creds.calendarAllowList);
	const block = parsePatterns(creds.calendarBlockList);
	const logger = (this as IExecuteFunctions).logger;
	// Patterns are tested against BOTH displayName and URL, so the user
	// can target a specific calendar by UUID when names collide.
	const matchesAny = (matchers: Array<(name: string) => boolean>, c: CalDavCalendar) =>
		matchers.some((m) => m(c.displayName) || m(c.url));
	const filtered = calendars.filter((c) => {
		if (allow.length && !matchesAny(allow, c)) {
			logger?.debug('[CalDAV] calendar hidden by allow-list');
			return false;
		}
		if (block.length && matchesAny(block, c)) {
			logger?.debug('[CalDAV] calendar hidden by block-list');
			return false;
		}
		return true;
	});
	return filtered;
}
