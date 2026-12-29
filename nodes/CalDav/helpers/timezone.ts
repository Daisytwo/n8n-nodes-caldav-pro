import { ICAL } from '../vendor';

const DAY = 86400000;

/** Formatters are expensive to construct and needed for every time we read or write. */
const zoneFormatters = new Map<string, Intl.DateTimeFormat | undefined>();
/** The offset of each zone at the start of a UTC day, in milliseconds. */
const dayOffsets = new Map<string, Map<number, number>>();

function createFormatter(tz: string): Intl.DateTimeFormat | undefined {
	try {
		return new Intl.DateTimeFormat('en-US', {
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
		return undefined;
	}
}

function findFormatter(tz: string): Intl.DateTimeFormat | undefined {
	if (!zoneFormatters.has(tz)) {
		// Feeds can name any number of zones that do not exist.
		if (zoneFormatters.size > 1000) zoneFormatters.clear();
		zoneFormatters.set(tz, createFormatter(tz));
	}
	return zoneFormatters.get(tz);
}

function zoneFormatter(tz: string): Intl.DateTimeFormat {
	const formatter = findFormatter(tz);
	if (!formatter)
		throw new Error(
			`Unknown timezone "${tz}". Use an IANA identifier such as "Europe/Berlin" or "America/New_York".`,
		);
	return formatter;
}

export function isKnownZone(tz: string): boolean {
	return !!tz && !!findFormatter(tz);
}

export interface WallClock {
	year: number;
	month: number;
	day: number;
	hour: number;
	minute: number;
	second: number;
}

const pad = (n: number, length = 2) => String(n).padStart(length, '0');

export function dateString(w: { year: number; month: number; day: number }): string {
	return `${pad(w.year, 4)}-${pad(w.month)}-${pad(w.day)}`;
}

/** The wall clock as if it were UTC, for arithmetic on wall clocks. */
export function wallClockAsUtc(w: WallClock): number {
	return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
}

/** Ask the platform's time zone database, in milliseconds. */
function measureOffset(ms: number, tz: string): number {
	const parts = zoneFormatter(tz).formatToParts(ms);
	const get = (type: string) => Number(parts.find((x) => x.type === type)?.value ?? 0);
	return (
		wallClockAsUtc({
			year: get('year'),
			month: get('month'),
			day: get('day'),
			// h23 should never yield 24, but ICU versions have historically disagreed.
			hour: get('hour') % 24,
			minute: get('minute'),
			second: get('second'),
		}) -
		Math.floor(ms / 1000) * 1000
	);
}

function offsetOfDay(day: number, tz: string): number {
	let days = dayOffsets.get(tz);
	if (!days) dayOffsets.set(tz, (days = new Map()));
	let offset = days.get(day);
	if (offset === undefined) {
		if (days.size > 50000) days.clear();
		days.set(day, (offset = measureOffset(day * DAY, tz)));
	}
	return offset;
}

/**
 * The offset from UTC at an instant, in milliseconds.
 *
 * Expanding a series asks for thousands of offsets. A day that starts and ends
 * with the same offset has only this one, so it is looked up once.
 */
export function zoneOffset(ms: number, tz: string): number {
	const day = Math.floor(ms / DAY);
	const offset = offsetOfDay(day, tz);
	return offset === offsetOfDay(day + 1, tz) ? offset : measureOffset(ms, tz);
}

/**
 * The wall-clock reading an observer in `tz` would see at instant `d`.
 *
 * This must never use Date's local getters (getHours() etc.): those report the
 * n8n *host's* timezone, which in Docker is almost always UTC. Emitting those
 * components under a TZID parameter shifts every event by the host's offset.
 */
export function wallClockInZone(d: Date, tz: string): WallClock {
	const shown = new Date(d.getTime() + zoneOffset(d.getTime(), tz));
	return {
		year: shown.getUTCFullYear(),
		month: shown.getUTCMonth() + 1,
		day: shown.getUTCDate(),
		hour: shown.getUTCHours(),
		minute: shown.getUTCMinutes(),
		second: shown.getUTCSeconds(),
	};
}

export function localDateString(d: Date, tz: string): string {
	return dateString(wallClockInZone(d, tz));
}

/** The zone's offset from UTC at a given instant, in minutes. */
export function zoneOffsetMinutes(instant: Date, tz: string): number {
	return Math.round(zoneOffset(instant.getTime(), tz) / 60000);
}

/**
 * Inverse of wallClockInZone: the instant at which observers in `tz` read the
 * given wall clock.
 *
 * RFC 5545, section 3.3.5: a time that occurs twice when the clocks go back is
 * the first of the two. A time that is skipped when they go forward is read with
 * the offset before the change, so 02:30 becomes 03:30.
 */
export function wallClockToInstant(w: WallClock, tz: string): Date {
	const wall = wallClockAsUtc(w);
	const before = zoneOffset(wall - DAY, tz);
	const first = wall - before;
	if (zoneOffset(first, tz) === before) return new Date(first);
	const after = zoneOffset(wall + DAY, tz);
	const second = wall - after;
	return new Date(zoneOffset(second, tz) === after ? second : first);
}

/**
 * A zone that ical.js reads from the platform's database.
 *
 * ical.js treats a TZID without a matching VTIMEZONE as a floating time. Events
 * written by many clients carry none. A UTC value such as UNTIL then compares
 * wrongly with the start, which drops the last date of a series.
 */
class PlatformZone extends ICAL.Timezone {
	constructor(name: string) {
		super({ tzid: name } as never);
	}

	utcOffset(time: WallClock): number {
		return Math.round((wallClockAsUtc(time) - +wallClockToInstant(time, this.tzid)) / 1000);
	}
}

const platformZones = new Map<string, PlatformZone>();
/**
 * UTC for times that name no zone. Times in ical.js's own UTC zone are written
 * with a "Z", which would tie them to UTC.
 */
const floatingUtc = new PlatformZone('UTC');

/** ical.js time zone for a known IANA name. */
export function platformZone(name: string): InstanceType<typeof ICAL.Timezone> {
	if (/^(UTC|GMT|Z|Etc\/UTC)$/i.test(name)) return ICAL.Timezone.utcTimezone;
	let zone = platformZones.get(name);
	if (!zone) platformZones.set(name, (zone = new PlatformZone(name)));
	return zone;
}

type Component = InstanceType<typeof ICAL.Component>;
type JCal = [string, Array<[string, Record<string, unknown>]>, JCal[]];

function registerZones(component: JCal | undefined) {
	for (const [, parameters] of component?.[1] ?? []) {
		for (const tzid of [parameters?.tzid].flat()) {
			if (typeof tzid !== 'string' || ICAL.TimezoneService.has(tzid) || !isKnownZone(tzid))
				continue;
			ICAL.TimezoneService.register(platformZone(tzid), tzid);
		}
	}
	for (const child of component?.[2] ?? []) registerZones(child);
}

/** Parse iCalendar text into its calendars. A file can contain several VCALENDAR blocks. */
export function openCalendars(raw: string): Component[] {
	const parsed = ICAL.parse(raw.replace(/^\uFEFF/, '')) as unknown as JCal | JCal[];
	const calendars = typeof parsed[0] === 'string' ? [parsed as JCal] : (parsed as JCal[]);
	return calendars.map((calendar) => {
		registerZones(calendar);
		return new ICAL.Component(calendar as never);
	});
}

/** Parse one calendar object. Use this for data that is written back. */
export function openCalendar(raw: string): Component {
	const calendars = openCalendars(raw);
	if (calendars.length !== 1) throw new Error('Expected one VCALENDAR');
	return calendars[0];
}

export const DATE_PROPERTIES = ['dtstart', 'dtend', 'due', 'recurrence-id', 'exdate', 'rdate'];

/**
 * Parse one calendar object for reading, with every time resolved to an instant.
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
 *
 * A time without any zone means the reader's local time. That is the calendar's
 * own zone if it names one, and otherwise the workflow's, never the host's.
 */
export function readCalendar(raw: string, localZone = 'UTC'): Component {
	const calendar = openCalendar(raw);
	for (const definition of calendar.getAllSubcomponents('vtimezone'))
		if (isKnownZone(String(definition.getFirstPropertyValue('tzid') ?? '')))
			calendar.removeSubcomponent(definition);
	const own = String(calendar.getFirstPropertyValue('x-wr-timezone') ?? '');
	const zone = platformZone([own, localZone].find(isKnownZone) ?? 'UTC');
	const local = zone === ICAL.Timezone.utcTimezone ? floatingUtc : zone;
	for (const component of calendar.getAllSubcomponents())
		for (const name of DATE_PROPERTIES)
			for (const property of component.getAllProperties(name))
				for (const value of property.getValues() as any[])
					for (const time of value?.icalclass === 'icalperiod' ? [value.start, value.end] : [value])
						if (time?.zone === ICAL.Timezone.localTimezone && !time.isDate) time.zone = local;
	return calendar;
}

/** The absolute instant an ICAL.Time refers to. */
export function instantOf(time: any, tzid?: string): Date {
	if (time.isDate) {
		return new Date(Date.UTC(time.year, time.month - 1, time.day));
	}
	// A Z value already identifies an instant, even in a series with a local DTSTART.
	if (time.zone === ICAL.Timezone.utcTimezone) return time.toJSDate();
	if (tzid && isKnownZone(tzid)) return wallClockToInstant(time, tzid);
	// readCalendar has given every floating time a zone. Never fall back to the host's.
	if (time.zone === ICAL.Timezone.localTimezone) return new Date(wallClockAsUtc(time));
	return time.toJSDate();
}

/** An instant as an ical.js time in UTC. */
export function utcTime(instant: Date): any {
	return ICAL.Time.fromJSDate(instant, true);
}

/** An instant as the wall clock of a zone, ready to be written next to its TZID. */
export function timeInZone(instant: Date, zone: InstanceType<typeof ICAL.Timezone>): any {
	if (zone === ICAL.Timezone.utcTimezone) return utcTime(instant);
	if (isKnownZone(zone.tzid))
		return ICAL.Time.fromData({ ...wallClockInZone(instant, zone.tzid), isDate: false }, zone);
	// A zone that only its VTIMEZONE describes. Its offset depends on the local time we look for.
	let time = utcTime(instant);
	for (let i = 0; i < 2; i++) {
		const offset = zone.utcOffset(time) * 1000;
		time = ICAL.Time.fromJSDate(new Date(+instant + offset), true);
	}
	time.zone = zone;
	return time;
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
	const zone = [tzid, fallbackZone].find((name) => name && isKnownZone(name)) ?? 'UTC';
	const instant = instantOf(time, tzid);
	const w = wallClockInZone(instant, zone);
	const offset = zoneOffsetMinutes(instant, zone);
	const abs = Math.abs(offset);
	return (
		`${dateString(w)}T${pad(w.hour)}:${pad(w.minute)}:${pad(w.second)}` +
		`${offset < 0 ? '-' : '+'}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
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
	return time.isDate ? dateString(time) : instantOf(time, tzid).toISOString();
}

/* ─────────────── dates and times from node fields ─────────────── */

/** What a date field says. Without a stated offset, a zone still has to be applied. */
interface WrittenDate extends WallClock {
	millisecond: number;
	hasTime: boolean;
	/** Minutes east of UTC, if stated. */
	offset?: number;
}

/** ISO 8601 and what people make of it. With the year first, the order is always the same. */
const ISO_DATE =
	/^(\d{4})([-/.])(\d{1,2})\2(\d{1,2})(?:[T ]+(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?\s*(Z|GMT|UTC|[+-]\d{2}(?::?\d{2})?)?)?$/i;

/**
 * Dates that name the month and state an offset, such as JavaScript's
 * "Tue May 04 2027 14:00:00 GMT+0200 (CEST)" and the "Date" of an email. Only one
 * reading is possible, unlike 04.05.2027 or 04/05/2027.
 */
const NAMED_DATE =
	/^(?:[a-z]{3,9},?\s+)?(?:(\d{1,2})\s+([a-z]{3,9})|([a-z]{3,9})\s+(\d{1,2}),?)\s+(\d{4})\s+(\d{2}):(\d{2})(?::(\d{2}))?\s*(GMT|UTC|Z)?\s*([+-]\d{2}:?\d{2})?(?:\s*\([^)]*\))?$/i;

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function offsetMinutes(text: string): number {
	if (/^(Z|GMT|UTC)$/i.test(text)) return 0;
	const [, sign, hours, minutes] = /^([+-])(\d{2}):?(\d{2})?$/.exec(text)!;
	return (Number(hours) * 60 + Number(minutes ?? 0)) * (sign === '-' ? -1 : 1);
}

/**
 * Read a date field, or return undefined if it is not a real date in a format
 * with a single meaning.
 *
 * Date.parse accepts far more than ISO 8601. It reads 04.05.2027 as 5 April and
 * moves 31 April to 1 May, so an event would silently end up on another day.
 */
export function parseWrittenDate(value: string): WrittenDate | undefined {
	const text = String(value).trim();
	let date: WrittenDate;
	const iso = ISO_DATE.exec(text);
	if (iso) {
		const [month, day, hour, minute, second] = iso.slice(3, 8).map((x) => Number(x ?? 0));
		date = {
			...{ year: Number(iso[1]), month, day, hour, minute, second },
			millisecond: Number((iso[8] ?? '').padEnd(3, '0').slice(0, 3)),
			hasTime: iso[5] !== undefined,
			offset: iso[9] ? offsetMinutes(iso[9]) : undefined,
		};
	} else {
		const named = NAMED_DATE.exec(text);
		const zone = named && (named[10] ?? named[9]);
		if (!named || !zone) return;
		const [hour, minute, second] = named.slice(6, 9).map((x) => Number(x ?? 0));
		date = {
			year: Number(named[5]),
			month: MONTHS.indexOf((named[2] ?? named[3]).slice(0, 3).toLowerCase()) + 1,
			day: Number(named[1] ?? named[4]),
			...{ hour, minute, second },
			millisecond: 0,
			hasTime: true,
			offset: offsetMinutes(zone),
		};
	}
	const day = new Date(Date.UTC(date.year, date.month - 1, date.day));
	if (date.month < 1 || dateString(date) !== day.toISOString().slice(0, 10)) return;
	// ISO 8601 allows 24:00 for the end of a day.
	const endOfDay = date.hour === 24 && !date.minute && !date.second && !date.millisecond;
	if ((date.hour > 23 && !endOfDay) || date.minute > 59 || date.second > 59) return;
	if (Math.abs(date.offset ?? 0) >= 1440) return;
	if (!endOfDay) return date;
	const next = new Date(+day + DAY);
	return {
		...date,
		year: next.getUTCFullYear(),
		month: next.getUTCMonth() + 1,
		day: next.getUTCDate(),
		hour: 0,
	};
}

/** The instant a written date names. A missing time is midnight, a missing offset the zone's. */
function writtenInstant(date: WrittenDate, zone: string): Date {
	const base =
		date.offset === undefined
			? +wallClockToInstant(date, zone)
			: wallClockAsUtc(date) - date.offset * 60000;
	return new Date(base + date.millisecond);
}

function requireDate(value: string, field: string): WrittenDate {
	const date = parseWrittenDate(value);
	if (!date)
		throw new Error(
			`Invalid ISO 8601 date in "${field}": ${value}. Expected something like "2026-04-20T14:00:00+02:00".`,
		);
	return date;
}

/** Does the string state its offset, either "Z" or "+02:00"? */
export function hasExplicitOffset(value: string): boolean {
	return parseWrittenDate(value)?.offset !== undefined;
}

/** Read a date in the given zone unless it states its offset. Returns an invalid date for anything else. */
export function workflowDate(value: string, zone: string): Date {
	// n8n expressions can also supply Date and Luxon objects.
	if (typeof value !== 'string') return new Date(value);
	const date = parseWrittenDate(value);
	return date ? writtenInstant(date, zone || 'UTC') : new Date(NaN);
}

function setDateProperty(vevent: any, name: string, value: any, tz?: string) {
	vevent.removeAllProperties(name);
	const prop = new ICAL.Property(name, vevent);
	prop.setValue(value);
	if (tz) prop.setParameter('tzid', tz);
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
	const from = requireDate(start, 'Start');
	const to = requireDate(end, 'End');
	if (allDay) {
		// The calendar date as written: "2026-04-20T00:00:00+02:00" is the 20th,
		// even though that instant is the 19th in UTC.
		const day = ({ year, month, day }: WrittenDate) =>
			ICAL.Time.fromData({ year, month, day, isDate: true });
		const s = day(from);
		const e = day(to);
		if (e.compare(s) < 0) throw new Error('End cannot precede Start for all-day events.');
		if (e.compare(s) === 0) {
			e.adjust(1, 0, 0, 0);
		}
		setDateProperty(vevent, 'dtstart', s);
		setDateProperty(vevent, 'dtend', e);
		return;
	}
	if (tz) zoneFormatter(tz); // throws with a clear message
	const instants = [from, to].map((date) => writtenInstant(date, tz ?? 'UTC'));
	if (+instants[1] <= +instants[0]) {
		throw new Error('End must be after Start for timed events.');
	}
	const zone = tz ? platformZone(tz) : ICAL.Timezone.utcTimezone;
	// When the clocks go back, a local time can only name the first of two equal
	// hours. An offset that asks for the second one is kept by storing UTC.
	const local =
		zone !== ICAL.Timezone.utcTimezone &&
		instants.every(
			(instant) =>
				+wallClockToInstant(wallClockInZone(instant, tz!), tz!) ===
				Math.floor(+instant / 1000) * 1000,
		);
	['dtstart', 'dtend'].forEach((name, i) => {
		const time = local ? timeInZone(instants[i], zone) : utcTime(instants[i]);
		setDateProperty(vevent, name, time, local ? tz : undefined);
	});
}
