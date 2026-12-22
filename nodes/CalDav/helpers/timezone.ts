import { ICAL } from '../vendor';
/**
 * Cached Intl formatters — constructing one per call is measurably expensive
 * and we hit this once per DTSTART/DTEND on every event we write.
 */
const zoneFormatters = new Map<string, Intl.DateTimeFormat>();

function zoneFormatter(tz: string): Intl.DateTimeFormat {
	let f = zoneFormatters.get(tz);
	if (!f) {
		try {
			f = new Intl.DateTimeFormat('en-US', {
				timeZone: tz,
				hourCycle: 'h23',
				year: 'numeric',
				month: '2-digit',
				day: '2-digit',
				hour: '2-digit',
				minute: '2-digit',
				second: '2-digit',
			});
		} catch {
			throw new Error(
				`Unknown timezone "${tz}". Use an IANA identifier such as "Europe/Berlin" or "America/New_York".`,
			);
		}
		zoneFormatters.set(tz, f);
	}
	return f;
}

interface WallClock {
	year: number;
	month: number;
	day: number;
	hour: number;
	minute: number;
	second: number;
}

/**
 * The wall-clock reading an observer in `tz` would see at instant `d`.
 *
 * This must never use Date's local getters (getHours() etc.): those report the
 * n8n *host's* timezone, which in Docker is almost always UTC. Emitting those
 * components under a TZID parameter shifts every event by the host's offset.
 */
function wallClockInZone(d: Date, tz: string): WallClock {
	const parts = zoneFormatter(tz).formatToParts(d);
	const get = (type: string) => {
		const p = parts.find((x) => x.type === type);
		return p ? parseInt(p.value, 10) : 0;
	};
	// h23 should never yield 24, but ICU versions have historically disagreed.
	const hour = get('hour');
	return {
		year: get('year'),
		month: get('month'),
		day: get('day'),
		hour: hour === 24 ? 0 : hour,
		minute: get('minute'),
		second: get('second'),
	};
}

export function localDateString(d: Date, tz: string): string {
	const w = wallClockInZone(d, tz);
	const pad = (n: number) => String(n).padStart(2, '0');
	return `${w.year}-${pad(w.month)}-${pad(w.day)}`;
}

export function isKnownZone(tz: string): boolean {
	try {
		zoneFormatter(tz);
		return true;
	} catch {
		return false;
	}
}

/**
 * Inverse of wallClockInZone: the instant at which observers in `tz` read the
 * given wall clock.
 *
 * Needed because ical.js can only resolve a TZID parameter when the calendar
 * object also carries a matching VTIMEZONE. Real clients ship one; events this
 * node writes do not, so their times come back "floating" and would otherwise
 * be interpreted in the n8n host's zone.
 *
 * Two correction passes: the first lands within an hour or so of the target,
 * the second settles DST boundaries where the offset differs between the guess
 * and the real instant.
 */
export function wallClockToInstant(w: WallClock, tz: string): Date {
	const target = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
	let guess = target;
	for (let pass = 0; pass < 2; pass++) {
		const shown = wallClockInZone(new Date(guess), tz);
		const shownAsUtc = Date.UTC(
			shown.year,
			shown.month - 1,
			shown.day,
			shown.hour,
			shown.minute,
			shown.second,
		);
		const drift = target - shownAsUtc;
		if (drift === 0) break;
		guess += drift;
	}
	return new Date(guess);
}

/**
 * The absolute instant an ICAL.Time refers to.
 *
 * When the TZID names an IANA zone, that definition wins over any VTIMEZONE
 * the object carries. VTIMEZONE components are written by whichever tool
 * produced the event and are wrong often enough to matter: Infomaniak's own
 * importer emits `TZID:Europe/Berlin` with US transition rules whose RRULEs
 * contradict their own DTSTARTs, so no observance matches and ical.js falls
 * back to a zero offset — putting every summer event two hours late. The
 * platform's tz database has no such problem, and also carries correct
 * historical rules that embedded definitions usually omit.
 *
 * The VTIMEZONE is still the best source for a TZID we cannot map, such as an
 * Outlook-style "W. Europe Standard Time".
 */
export function instantOf(time: any, tzid?: string): Date {
	if (time.isDate) {
		return new Date(Date.UTC(time.year, time.month - 1, time.day));
	}
	// A Z value already identifies an instant, even in a series with a local DTSTART.
	if (time.zone === ICAL.Timezone.utcTimezone) return time.toJSDate();
	if (tzid && isKnownZone(tzid)) {
		return wallClockToInstant(
			{
				year: time.year,
				month: time.month,
				day: time.day,
				hour: time.hour,
				minute: time.minute,
				second: time.second,
			},
			tzid,
		);
	}
	// A non-IANA TZID with a VTIMEZONE ical.js could resolve, or a plain UTC
	// value. Failing both, the time is genuinely floating and host-local is the
	// only reading left.
	return time.toJSDate();
}

/** The zone's offset from UTC at a given instant, in minutes. */
export function zoneOffsetMinutes(instant: Date, tz: string): number {
	const shown = wallClockInZone(instant, tz);
	const asUtc = Date.UTC(
		shown.year,
		shown.month - 1,
		shown.day,
		shown.hour,
		shown.minute,
		shown.second,
	);
	return Math.round((asUtc - instant.getTime()) / 60000);
}

/**
 * The event's own wall clock with its offset attached, e.g.
 * "2026-07-28T21:00:00+02:00".
 *
 * `start` is a UTC instant because that is what sorts and computes correctly,
 * but reading a local time off it requires knowing the offset in force on that
 * date. Language models get that wrong: asked to show a 19:00Z summer event in
 * Berlin, one reported 23:00 and, on a later run, 20:00 — applying no offset
 * and then the winter offset. Handing them the arithmetic already done removes
 * the guesswork.
 *
 * `fallbackZone` covers events stored in plain UTC, which carry no zone of
 * their own; the workflow's timezone is the closest thing to the reader's.
 */
export function formatLocalTime(time: any, tzid?: string, fallbackZone?: string): string {
	if (time.isDate) return formatEventTime(time, tzid);
	const zone =
		tzid && isKnownZone(tzid)
			? tzid
			: fallbackZone && isKnownZone(fallbackZone)
				? fallbackZone
				: 'UTC';
	const instant = instantOf(time, tzid);
	const w = wallClockInZone(instant, zone);
	const offset = zoneOffsetMinutes(instant, zone);
	const sign = offset < 0 ? '-' : '+';
	const abs = Math.abs(offset);
	const pad = (n: number) => String(n).padStart(2, '0');
	return (
		`${w.year}-${pad(w.month)}-${pad(w.day)}T${pad(w.hour)}:${pad(w.minute)}:${pad(w.second)}` +
		`${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
	);
}

/**
 * Render a time for output: a bare calendar date for all-day events, and an
 * unambiguous UTC instant otherwise.
 *
 * Previously this emitted ICAL.Time.toString(), which for a TZID event yields
 * "2026-04-20T14:00:00" with no offset — re-parsing that downstream applied the
 * host's zone and silently moved the event.
 */
export function formatEventTime(time: any, tzid?: string): string {
	if (time.isDate) {
		const pad = (n: number) => String(n).padStart(2, '0');
		return `${time.year}-${pad(time.month)}-${pad(time.day)}`;
	}
	return instantOf(time, tzid).toISOString();
}

function parseInstant(iso: string, field: string): Date {
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) {
		throw new Error(
			`Invalid ISO 8601 date in "${field}": ${iso}. Expected something like "2026-04-20T14:00:00+02:00".`,
		);
	}
	return d;
}

/**
 * The calendar date literally written in an ISO string, ignoring any offset.
 *
 * For all-day events this is what the user means: "2026-04-20T00:00:00+02:00"
 * with All Day ticked is the 20th, even though that instant is the 19th in UTC.
 * Returns null for inputs that aren't shaped like a date (epoch millis, etc.),
 * so callers can fall back to a zone-based reading.
 */
function literalDate(iso: string): { year: number; month: number; day: number } | null {
	const m = /^\s*(\d{4})-(\d{2})-(\d{2})/.exec(iso);
	if (!m) return null;
	return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
}

function allDayTime(iso: string, field: string, tz?: string): any {
	const literal = literalDate(iso);
	const parts = literal ?? wallClockInZone(parseInstant(iso, field), tz ?? 'UTC');
	return ICAL.Time.fromData({
		year: parts.year,
		month: parts.month,
		day: parts.day,
		isDate: true,
	});
}

/** Does the string state its offset, either "Z" or "+02:00"? */
export function hasExplicitOffset(iso: string): boolean {
	return /(?:Z|[+-]\d{2}:?\d{2})\s*$/i.test(iso);
}

/** The literal Y-M-D H:M:S written in a string, before any zone is applied. A bare date is midnight. */
function naiveParts(iso: string): WallClock | null {
	const m = /^\s*(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?|\s*$)/.exec(iso);
	if (!m) return null;
	return {
		year: +m[1],
		month: +m[2],
		day: +m[3],
		hour: +(m[4] ?? 0),
		minute: +(m[5] ?? 0),
		second: +(m[6] ?? 0),
	};
}

// n8n expressions can supply an ISO wall clock without a UTC offset.
export function workflowDate(value: string, zone: string): Date {
	if (typeof value !== 'string' || hasExplicitOffset(value)) return new Date(value);
	const match = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(?::(\d{2})(?:\.(\d+))?)?)?$/.exec(
		value.trim(),
	);
	if (!match) return new Date(NaN);
	const iso = match[1] + 'T' + (match[2] || '00:00') + ':' + (match[3] || '00');
	if (Number.isNaN(Date.parse(iso + 'Z'))) return new Date(NaN);
	const result = wallClockToInstant(naiveParts(iso)!, zone || 'UTC');
	result.setUTCMilliseconds(Number((match[4] || '').padEnd(3, '0').slice(0, 3)));
	return result;
}

function timedTime(iso: string, field: string, tz?: string): any {
	// "2026-07-29T14:00:00" with Timezone Europe/Berlin means two o'clock in
	// Berlin. Without this it would be read in the n8n host's zone — usually
	// UTC — and stored two hours out. Callers that do state an offset, or "Z",
	// are taken at their word.
	if (tz && !hasExplicitOffset(iso)) {
		parseInstant(iso, field); // rejects impossible dates such as month 13
		const naive = naiveParts(iso);
		if (naive) {
			if (!isKnownZone(tz)) zoneFormatter(tz); // throws with a clear message
			return ICAL.Time.fromData({ ...naive, isDate: false });
		}
	}
	const d = parseInstant(iso, field);
	if (tz) {
		const w = wallClockInZone(d, tz);
		return ICAL.Time.fromData({ ...w, isDate: false });
	}
	return ICAL.Time.fromData(
		{
			year: d.getUTCFullYear(),
			month: d.getUTCMonth() + 1,
			day: d.getUTCDate(),
			hour: d.getUTCHours(),
			minute: d.getUTCMinutes(),
			second: d.getUTCSeconds(),
			isDate: false,
		},
		ICAL.Timezone.utcTimezone,
	);
}

function setDateProperty(vevent: any, name: string, value: any, tz?: string, allDay?: boolean) {
	vevent.removeAllProperties(name);
	const prop = new ICAL.Property(name, vevent);
	if (allDay) prop.resetType('date');
	prop.setValue(value);
	if (!allDay && tz) prop.setParameter('tzid', tz);
	vevent.addProperty(prop);
}

/**
 * Write DTSTART/DTEND as a consistent pair.
 *
 * All-day events use VALUE=DATE, where RFC 5545 defines DTEND as *exclusive*.
 * Users (and LLMs) overwhelmingly supply an inclusive end — "20th to the 20th"
 * for a one-day event, or an end of 23:59 on the same day — which would encode
 * a zero-length event. We bump any end that lands on or before the start by one
 * day so the common case means what it looks like; genuinely multi-day ranges
 * already written exclusively are left alone.
 */
export function applyDateRange(
	vevent: any,
	start: string,
	end: string,
	allDay: boolean,
	tz?: string,
) {
	if (allDay) {
		const s = allDayTime(start, 'Start', tz);
		const e = allDayTime(end, 'End', tz);
		if (e.compare(s) < 0) throw new Error('End cannot precede Start for all-day events.');
		if (e.compare(s) === 0) {
			e.adjust(1, 0, 0, 0);
		}
		setDateProperty(vevent, 'dtstart', s, undefined, true);
		setDateProperty(vevent, 'dtend', e, undefined, true);
		return;
	}
	const s = timedTime(start, 'Start', tz);
	const e = timedTime(end, 'End', tz);
	if (e.compare(s) <= 0) {
		throw new Error('End must be after Start for timed events.');
	}
	setDateProperty(vevent, 'dtstart', s, tz, false);
	setDateProperty(vevent, 'dtend', e, tz, false);
}
