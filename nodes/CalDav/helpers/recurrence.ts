import { ICAL } from '../vendor';
import type { CalDavEvent } from '../types';
import {
	dateString,
	formatEventTime,
	formatLocalTime,
	instantOf,
	isKnownZone,
	openCalendar,
	parseWrittenDate,
	platformZone,
	readCalendar,
	timeInZone,
	utcTime,
	workflowDate,
} from './timezone';
import { applyPatchFields, bumpRevision, type PatchEventInput } from './builder';
import { addDuration, describe, endFor, instantIn, overlaps, tzidOf } from './eventFields';
import { addTimezones } from './vtimezone';

type Component = InstanceType<typeof ICAL.Component>;

const DAY = 86400000;

function toCalDavEvent(
	base: ReturnType<typeof describe>,
	{ component, start, end, slot }: Occurrence,
	localZone?: string,
): CalDavEvent {
	const startZone = base.timezone;
	const endZone = component.hasProperty('dtend') ? tzidOf(component, 'dtend') : startZone;
	return {
		...base,
		start: start ? formatEventTime(start) : undefined,
		end: end ? formatEventTime(end) : undefined,
		startLocal: start ? formatLocalTime(start, startZone, localZone) : undefined,
		endLocal: end ? formatLocalTime(end, endZone, localZone) : undefined,
		allDay: start?.isDate ?? false,
		recurrenceId: slot ? formatEventTime(slot) : undefined,
	};
}

/** Identifies one date of a series, whatever zone it is written in. */
function slotKey(time: any): string {
	return time.isDate ? dateString(time) : String(+instantOf(time));
}

/** Express a RECURRENCE-ID or EXDATE in the form of the series start. */
function slotLike(value: any, start: any, localZone: string): any {
	if (value.isDate && !start.isDate) {
		const time = start.clone();
		Object.assign(time, { year: value.year, month: value.month, day: value.day });
		return time;
	}
	if (start.isDate && !value.isDate) {
		const midnight = !value.hour && !value.minute;
		const { year, month, day } = midnight
			? value
			: timeInZone(instantOf(value), platformZone(localZone));
		return ICAL.Time.fromData({ year, month, day, isDate: true });
	}
	return start.isDate ? value : timeInZone(instantOf(value), start.zone);
}

/* ─────────────── series ─────────────── */

/** Guard rails for rules that never end or never reach the window. */
const MAX_OCCURRENCES = 10000;
const MAX_ITERATIONS = 250000;

const LIMIT_MESSAGE =
	`A series exceeds the limit of ${MAX_OCCURRENCES} dates in this window. ` +
	'Choose a shorter window to get all of them.';

export interface Occurrence {
	component: any;
	start: any;
	end: any;
	/** The original start of a date in a series, even if this date was moved. */
	slot?: any;
}

interface Series {
	start: any;
	/** Start and rules alone, in the form that ical.js expands correctly. */
	pattern: any;
	/** The end of additional dates that have a length of their own, by the slot. */
	ends: Map<string, any>;
	/** Changed single dates by the slot they replace. */
	overrides: Map<string, any>;
	/** Whether a change also applies to all later dates. */
	ranged: boolean;
	isExcluded: (slot: any) => boolean;
}

/** Everything about a series is shown and written back with its own zone or in UTC. */
function inSeriesZone(time: any, start: any): any {
	return time.isDate || time.zone === start.zone ? time.clone() : utcTime(instantOf(time));
}

/** Reduce a series to its rules and repair what ical.js reads differently from the servers. */
function patternOf(master: any, start: any): any {
	const pattern: any = new ICAL.Component('vevent');
	const add = (name: string, values: any[]) => {
		const property = new ICAL.Property(name, pattern);
		if (values.length > 1) property.setValues(values);
		else property.setValue(values[0]);
		pattern.addProperty(property);
	};
	add('dtstart', [start.clone()]);
	for (const property of master.getAllProperties('rrule')) {
		const rule = property.getFirstValue().clone();
		let until = property.getFirstValue().until?.clone();
		if (until && !start.isDate) {
			// A date includes the whole day, and a time without a zone is local.
			if (until.isDate) Object.assign(until, { isDate: false, hour: 23, minute: 59, second: 59 });
			if (until.zone === ICAL.Timezone.localTimezone) until.zone = start.zone;
		}
		// Some programs end a series before it starts. The first date still exists.
		if (until && until.compare(start) < 0) until = start.clone();
		rule.until = until ?? null;
		add('rrule', [rule]);
	}
	const extra = master
		.getAllProperties('rdate')
		.flatMap((property: any) => property.getValues())
		.map((value: any) => inSeriesZone(value.start ?? value, start));
	if (extra.length) {
		// Without a rule, ical.js returns the additional dates but not the start.
		if (!pattern.hasProperty('rrule')) extra.push(start.clone());
		add('rdate', extra);
	}
	return pattern;
}

/** Additional dates can be periods, which do not take as long as the first date. */
function periodEnds(master: any, start: any): Map<string, any> {
	const ends = new Map<string, any>();
	for (const property of master.getAllProperties('rdate'))
		for (const { start: slot, end, duration } of property.getValues())
			if (slot) ends.set(slotKey(slot), inSeriesZone(end ?? addDuration(slot, duration), start));
	return ends;
}

/** Collect a series from a resolved calendar. */
function openSeries(calendar: Component, master: any, localZone: string): Series {
	const start = master.getFirstPropertyValue('dtstart');
	if (!start) throw new Error('Event has no start time');

	// ical.js skips only the next date in its list, so one stale or repeated EXDATE
	// would bring back all that follow.
	const cancelled = new Set<string>();
	for (const property of master.getAllProperties('exdate'))
		for (const value of property.getValues())
			cancelled.add(
				value.isDate && !start.isDate
					? dateString(value)
					: slotKey(slotLike(value, start, localZone)),
			);

	const overrides = new Map<string, any>();
	let ranged = false;
	for (const override of calendar.getAllSubcomponents('vevent')) {
		const id: any = override.getFirstProperty('recurrence-id');
		if (!id || override.getFirstPropertyValue('uid') !== master.getFirstPropertyValue('uid'))
			continue;
		if (id.getParameter('range')) ranged = true;
		const slot = slotLike(id.getFirstValue(), start, localZone);
		id.setValue(slot);
		overrides.set(slotKey(slot), override);
	}
	return {
		start,
		pattern: patternOf(master, start),
		ends: periodEnds(master, start),
		overrides,
		ranged,
		isExcluded: (slot) =>
			cancelled.has(slotKey(slot)) || (!slot.isDate && cancelled.has(dateString(slot))),
	};
}

/**
 * A later start with the same dates from `from` on.
 *
 * A rule that repeats every few days, hours or minutes looks the same after any
 * number of whole intervals. A daily series of 2015 would otherwise be counted
 * through from the beginning for every query.
 */
function fastForward({ pattern, start }: Series, from: number): any {
	const rules = pattern.getAllProperties('rrule');
	if (rules.length !== 1) return start;
	const { freq, interval, count } = rules[0].getFirstValue();
	const unit = { SECONDLY: 1, MINUTELY: 60, HOURLY: 3600, DAILY: 86400, WEEKLY: 604800 }[
		freq as string
	];
	if (!unit || count) return start;
	const seconds = unit * interval;
	// One interval less, because local days can be an hour longer or shorter.
	const steps = Math.floor((from - +instantOf(start)) / (seconds * 1000)) - 1;
	if (steps <= 0) return start;
	const next = start.clone();
	if (unit >= 86400) next.adjust((steps * seconds) / 86400, 0, 0, 0);
	else next.adjust(0, 0, 0, steps * seconds);
	return next;
}

/** The dates of a series in order, without cancelled ones. Returns true if it gave up. */
function* slotsOf(series: Series, from = -Infinity): Generator<any, boolean> {
	const begin = Number.isFinite(from) ? fastForward(series, from) : series.start;
	const iterator = new ICAL.Event(series.pattern).iterator(begin);
	let previous = '';
	for (let i = 0; i < MAX_ITERATIONS; i++) {
		const slot = iterator.next();
		if (!slot) return false;
		const key = slotKey(slot);
		if (key === previous || series.isExcluded(slot)) continue;
		previous = key;
		yield slot;
	}
	return true;
}

const isRecurring = (vevent: any) => vevent.hasProperty('rrule') || vevent.hasProperty('rdate');

/**
 * All dates of the events in a calendar object that overlap a window.
 *
 * A time-range REPORT returns the whole object — the master VEVENT plus any
 * RECURRENCE-ID overrides — not the matching occurrences. `calendar` has to
 * come from readCalendar, and is used up by this function.
 */
export function occurrencesIn(
	calendar: Component,
	from: number,
	to: number,
	localZone: string,
): { occurrences: Occurrence[]; truncated: boolean } {
	const vevents: any[] = calendar.getAllSubcomponents('vevent');
	const occurrences: Occurrence[] = [];
	let truncated = false;
	const add = (occurrence: Occurrence) => {
		const { start, end } = occurrence;
		if (!overlaps(instantIn(start, localZone), instantIn(end, localZone), from, to)) return;
		occurrences.push(occurrence);
	};
	const whole = (component: any, slot?: any) => {
		const start = component.getFirstPropertyValue('dtstart');
		// An event we cannot place is kept: dropping it would hide it entirely.
		if (!start) occurrences.push({ component, start: undefined, end: undefined, slot });
		else add({ component, start, end: endFor(component, start), slot });
	};

	const masters = vevents.filter((v) => !v.hasProperty('recurrence-id'));
	// An invitation to single dates of a series, or a server that trimmed the
	// series to what matched. Report them as they are.
	if (!masters.length) for (const v of vevents) whole(v, v.getFirstPropertyValue('recurrence-id'));

	for (const master of masters) {
		if (!isRecurring(master)) {
			whole(master);
			continue;
		}
		const series = openSeries(calendar, master, localZone);
		for (const override of series.overrides.values()) {
			const slot = override.getFirstPropertyValue('recurrence-id');
			if (!series.isExcluded(slot)) whole(override, slot);
		}
		const event: any = new ICAL.Event(master, {
			exceptions: series.ranged ? [...series.overrides.values()] : [],
		});
		// Apart from periods, later dates are longer than the first only by the offset between
		// two zones.
		let longest = Math.max(
			0,
			instantIn(endFor(master, series.start), localZone) - instantIn(series.start, localZone),
		);
		for (const [slot, end] of series.ends)
			longest = Math.max(longest, +instantOf(end) - Number(slot));
		const earliest = series.ranged ? -Infinity : from - longest - 2 * DAY;
		const slots = slotsOf(series, earliest);
		for (let count = 0; ; ) {
			const { value: slot, done } = slots.next();
			if (done) {
				truncated ||= slot === true;
				break;
			}
			if (instantIn(slot, localZone) >= to) break;
			const key = slotKey(slot);
			if (+instantOf(slot) < earliest || series.overrides.has(key)) continue;
			const before = occurrences.length;
			const details = series.ranged ? event.getOccurrenceDetails(slot) : undefined;
			const component = details?.item.component ?? master;
			const start = details?.startDate ?? slot;
			const end = component === master ? series.ends.get(key) : undefined;
			add({ component, start, end: end ?? endFor(component, start), slot });
			if (occurrences.length === before) continue;
			if (++count > MAX_OCCURRENCES) {
				occurrences.pop();
				truncated = true;
				break;
			}
		}
	}
	const at = new Map(
		occurrences.map((o) => [o, o.start ? instantIn(o.start, localZone) : -Infinity]),
	);
	occurrences.sort((a, b) => at.get(a)! - at.get(b)!);
	return { occurrences, truncated };
}

/* ─────────────── calendar objects to event records ─────────────── */

/**
 * Parse a raw iCalendar VCALENDAR into a normalised event. Uses ical.js for
 * robust handling of folded lines, TZID, and RRULE.
 *
 * Returns the series master for a recurring event; use expandCalendarObject
 * when you want the individual occurrences.
 */
export function parseICalEvent(
	raw: string,
	url: string,
	etag?: string,
	localZone?: string,
): CalDavEvent | null {
	try {
		return expand(raw, url, etag, undefined, localZone).events[0] ?? null;
	} catch {
		return null;
	}
}

function expand(
	raw: string,
	url: string,
	etag: string | undefined,
	range: { from: number; to: number } | undefined,
	localZone = 'UTC',
): { events: CalDavEvent[]; truncated: boolean } {
	const calendar = readCalendar(raw, localZone);
	const vevents: any[] = calendar.getAllSubcomponents('vevent');
	if (!vevents.length) throw new Error('Missing VEVENT');
	let result: ReturnType<typeof occurrencesIn>;
	if (range) result = occurrencesIn(calendar, range.from, range.to, localZone);
	else {
		// Prefer the master. Nothing fixes the order of the components.
		const masters = vevents.filter((v) => !v.hasProperty('recurrence-id'));
		const occurrences = (masters.length ? masters : vevents).map((component) => {
			const start = component.getFirstPropertyValue('dtstart');
			const slot = component.getFirstPropertyValue('recurrence-id') ?? undefined;
			return { component, start, end: start && endFor(component, start), slot };
		});
		result = { occurrences, truncated: false };
	}
	const known = new Map<any, ReturnType<typeof describe>>();
	const events = result.occurrences.map((occurrence) => {
		const { component } = occurrence;
		if (!known.has(component)) known.set(component, describe(component, url, etag, raw, localZone));
		return toCalDavEvent(known.get(component)!, occurrence, localZone);
	});
	return { events, truncated: result.truncated };
}

/**
 * Turn one calendar object into the event records that fall inside a window,
 * expanding recurrence rules into individual occurrences.
 *
 * Without a range, recurrence is left alone and the master is returned as-is.
 *
 * A series with too many dates is cut off. `onLimit` is told about it, and
 * without it a strict call throws rather than returning part of the dates.
 */
export function expandCalendarObject(
	raw: string,
	url: string,
	etag?: string,
	rangeStart?: Date,
	rangeEnd?: Date,
	localZone?: string,
	strict = false,
	onLimit?: () => void,
): CalDavEvent[] {
	const range = rangeStart && rangeEnd ? { from: +rangeStart, to: +rangeEnd } : undefined;
	const run = () => {
		const { events, truncated } = expand(raw, url, etag, range, localZone);
		if (truncated && strict && !onLimit) throw new Error(LIMIT_MESSAGE);
		if (truncated) onLimit?.();
		return events;
	};
	if (strict) return run();
	try {
		return run();
	} catch {
		return [];
	}
}

/* ─────────────── changing single dates ─────────────── */

/** An object to be written back, next to a resolved copy to look dates up in. */
function openForEdit(raw: string, localZone: string) {
	const calendar = openCalendar(raw);
	const vevents: any[] = calendar.getAllSubcomponents('vevent');
	const resolved = readCalendar(raw, localZone);
	const views: any[] = resolved.getAllSubcomponents('vevent');
	const index = views.findIndex((v) => !v.hasProperty('recurrence-id'));
	if (!vevents.length) throw new Error('The stored calendar resource contains no VEVENT.');
	const masterView = views[index];
	return {
		calendar,
		vevents,
		views,
		master: vevents[index],
		masterView,
		series:
			masterView && isRecurring(masterView)
				? openSeries(resolved, masterView, localZone)
				: undefined,
	};
}
type Editable = ReturnType<typeof openForEdit>;

/** The key of the date a caller asks for. Read operations return a UTC instant or a date. */
function requestedKey(
	recurrenceId: string,
	like: any,
	localZone: string,
): { key: string; at: number } | undefined {
	const written = parseWrittenDate(recurrenceId);
	if (!written) return;
	if (like?.isDate) {
		const { year, month, day } = written;
		return { key: dateString(written), at: Date.UTC(year, month - 1, day) };
	}
	const zone = like?.zone?.tzid;
	const at = +workflowDate(recurrenceId, zone !== 'UTC' && isKnownZone(zone) ? zone : localZone);
	return { key: String(at), at };
}

/** Find a single date: the component that changes it, and the slot the rule generated. */
function findOccurrence(edit: Editable, recurrenceId: string, localZone: string) {
	const ids = edit.views.map((v) => v.getFirstPropertyValue('recurrence-id'));
	const like = edit.series?.start ?? ids.find(Boolean);
	const wanted = like && requestedKey(recurrenceId, like, localZone);
	if (wanted) {
		const index = ids.findIndex((id) => id && slotKey(id) === wanted.key);
		let slot: any;
		if (edit.series) {
			// The slot has to come from the rule rather than from the caller's string:
			// EXDATE and RECURRENCE-ID must both carry the original start.
			for (const next of slotsOf(edit.series, wanted.at - 2 * DAY)) {
				if (slotKey(next) === wanted.key) slot = next;
				if (slot || +instantOf(next) > wanted.at) break;
			}
		}
		if (slot || index >= 0) return { slot, index };
	}
	throw new Error(
		`No occurrence of this series starts at ${recurrenceId}. Use the "recurrenceId" value from a read operation.`,
	);
}

/**
 * Look up dates of a series by their original start. Finds cancelled dates as
 * well, because an invitation can bring them back.
 */
export function slotFinder(raw: string, localZone: string): (at: number) => any {
	const { series } = openForEdit(raw, localZone);
	return (at) => {
		if (!series) return undefined;
		for (const slot of slotsOf({ ...series, isExcluded: () => false }, at - 2 * DAY)) {
			if (+instantOf(slot) === at) return slot;
			if (+instantOf(slot) > at) break;
		}
		return undefined;
	};
}

/** The component that describes one date, if the date was changed individually. */
export function findOverride(
	raw: string,
	recurrenceId: string,
	localZone = 'UTC',
): { calendar: Component; override: any } | undefined {
	const edit = openForEdit(raw, localZone);
	const { index } = findOccurrence(edit, recurrenceId, localZone);
	return index < 0 ? undefined : { calendar: edit.calendar, override: edit.vevents[index] };
}

/** Copy DTSTART's storage form onto another date property. */
export function dateLike(name: string, source: any, value: any, owner: any): any {
	const prop = new ICAL.Property(name, owner);
	prop.setValue(value);
	const tzid = source?.getParameter('tzid');
	if (tzid && !value.isDate && value.zone !== ICAL.Timezone.utcTimezone)
		prop.setParameter('tzid', tzid);
	return prop;
}

/**
 * Remove a single occurrence from a series by excluding its slot.
 *
 * The whole series lives in one resource under one UID, so a single occurrence
 * cannot be deleted on its own — it is cancelled by adding its slot to EXDATE.
 * Any override previously written for that slot goes too, or it would linger as
 * an orphan the server still returns.
 *
 * Returns an empty string if nothing is left. That happens for an invitation to
 * a single date, which contains no series.
 */
export function removeOccurrence(raw: string, recurrenceId: string, localZone = 'UTC'): string {
	const edit = openForEdit(raw, localZone);
	const { calendar, vevents, master } = edit;
	const { slot, index } = findOccurrence(edit, recurrenceId, localZone);
	if (index >= 0) calendar.removeSubcomponent(vevents[index]);
	if (slot)
		master.addProperty(dateLike('exdate', master.getFirstProperty('dtstart'), slot, master));
	if (master) bumpRevision(master);
	if (!calendar.getAllSubcomponents('vevent').length) return '';
	addTimezones(calendar);
	return `${calendar.toString()}\r\n`;
}

/**
 * Change a single occurrence by writing a RECURRENCE-ID override beside the
 * master, or updating the override already there.
 *
 * A new override starts as a copy of the master so the occurrence keeps the
 * series' details, minus the recurrence properties themselves — an override
 * that carried the RRULE would define a second series.
 */
export function patchOccurrence(
	raw: string,
	recurrenceId: string,
	patch: PatchEventInput,
	localZone = 'UTC',
): string {
	const edit = openForEdit(raw, localZone);
	const { calendar, vevents, master, masterView } = edit;
	const { slot, index } = findOccurrence(edit, recurrenceId, localZone);
	let override = vevents[index];
	if (!override) {
		override = new ICAL.Component(ICAL.parse(master.toString()) as never);
		for (const name of ['rrule', 'rdate', 'exdate']) override.removeAllProperties(name);
		const dtstart = master.getFirstProperty('dtstart');
		override.addProperty(dateLike('recurrence-id', dtstart, slot, override));

		// Start the override at the slot the rule generated, keeping the duration of
		// this date, so a patch that only changes the title leaves the time alone.
		override.removeAllProperties('dtstart');
		override.addProperty(dateLike('dtstart', dtstart, slot, override));
		const own = edit.series?.ends.get(slotKey(slot));
		const name = master.hasProperty('dtend') ? 'dtend' : 'dtstart';
		if (own || name === 'dtend') {
			const { zone } = masterView.getFirstPropertyValue(name);
			const end = own ?? endFor(masterView, slot);
			for (const old of ['dtend', 'duration']) override.removeAllProperties(old);
			override.addProperty(
				dateLike(
					'dtend',
					master.getFirstProperty(name),
					end.isDate ? end : timeInZone(instantOf(end), zone),
					override,
				),
			);
		}
		calendar.addSubcomponent(override);
	}

	applyPatchFields(override, patch);
	bumpRevision(override);
	addTimezones(calendar);
	return `${calendar.toString()}\r\n`;
}

/**
 * The recurrence rule of the series master, if the object holds one.
 *
 * Used to recognise that a write would hit an entire series rather than the
 * single event the caller had in mind: every occurrence shares one UID and one
 * resource, so a delete by UID removes all of them.
 */
export function seriesRecurrenceRule(raw: string): string | undefined {
	try {
		const vevents: any[] = openCalendar(raw).getAllSubcomponents('vevent');
		const master = vevents.find((v) => !v.hasProperty('recurrence-id'));
		const rule = master?.getFirstPropertyValue('rrule');
		// An invitation to a single date holds just this date.
		return rule
			? String(rule)
			: master?.hasProperty('rdate') || vevents.length > 1
				? 'recurring'
				: undefined;
	} catch {
		return undefined;
	}
}
