import { ICAL } from '../vendor';
import { DATE_PROPERTIES, isKnownZone, wallClockAsUtc, zoneOffset } from './timezone';

type Component = InstanceType<typeof ICAL.Component>;

const DAY = 86400000;
const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
/** The Gregorian calendar needs up to 11 years until a weekday has been on each date. */
const YEARS_AHEAD = 12;

interface Change {
	at: number;
	from: number;
	to: number;
	/** The wall clock at the change, still read with the old offset. */
	local: Date;
}

/** Every change of a zone's offset within the given years. */
function offsetChanges(zone: string, firstYear: number, lastYear: number): Change[] {
	const found: Change[] = [];
	const end = Date.UTC(lastYear + 1, 0, 1);
	for (let start = Date.UTC(firstYear, 0, 1); start < end; start += 7 * DAY) {
		const from = zoneOffset(start, zone);
		const to = zoneOffset(start + 7 * DAY, zone);
		if (from === to) continue;
		let before = start;
		let after = start + 7 * DAY;
		while (after - before > 1000) {
			const middle = Math.floor((before + after) / 2000) * 1000;
			if (zoneOffset(middle, zone) === from) before = middle;
			else after = middle;
		}
		found.push({ at: after, from, to, local: new Date(after + from) });
	}
	return found;
}

/** Describe the same weekday in the same month of consecutive years, such as "last Sunday". */
function weekdayRule(changes: Change[]): string | undefined {
	const month = changes[0].local.getUTCMonth();
	const weekday = WEEKDAYS[changes[0].local.getUTCDay()];
	const days = changes.map(({ local }) => local.getUTCDate());
	const rule = (part: string) => `FREQ=YEARLY;BYMONTH=${month + 1};${part}`;
	const daysInMonth = ({ local }: Change) =>
		new Date(Date.UTC(local.getUTCFullYear(), month + 1, 0)).getUTCDate();
	if (changes.every((change, i) => days[i] > daysInMonth(change) - 7))
		return rule(`BYDAY=-1${weekday}`);
	const nth = Math.ceil(days[0] / 7);
	if (days.every((day) => Math.ceil(day / 7) === nth)) return rule(`BYDAY=${nth}${weekday}`);
	const first = Math.min(...days);
	if (Math.max(...days) - first !== 6) return;
	const week = Array.from({ length: 7 }, (_, i) => first + i);
	return rule(`BYMONTHDAY=${week.join(',')};BYDAY=${weekday}`);
}

function isRegular(changes: Change[]): boolean {
	const key = ({ local, from, to }: Change) =>
		[local.getUTCMonth(), local.getUTCDay(), local.getTime() % DAY, from, to].join();
	return changes.every(
		(change, i) =>
			key(change) === key(changes[0]) &&
			change.local.getUTCFullYear() === changes[0].local.getUTCFullYear() + i,
	);
}

/** Split the changes into runs that one yearly rule describes, and the rest. */
function groupChanges(changes: Change[]): Change[][] {
	const groups: Change[][] = [];
	for (const change of changes) {
		const group = groups.find((list) => isRegular([...list, change]));
		if (group) group.push(change);
		else groups.push([change]);
	}
	// Two or three years can look regular by chance.
	return groups.flatMap((group) =>
		group.length >= 5 && weekdayRule(group) ? [group] : group.map((change) => [change]),
	);
}

const floating = (date: Date) =>
	ICAL.Time.fromJSDate(date, true).toString().replace('Z', '') as string;

function observance({ from, to, local }: Omit<Change, 'at'>, rule?: string): Component {
	const component = new ICAL.Component(to > from ? 'daylight' : 'standard');
	const offset = (ms: number) => ICAL.UtcOffset.fromSeconds(ms / 1000);
	component.addPropertyWithValue('tzoffsetfrom', offset(from));
	component.addPropertyWithValue('tzoffsetto', offset(to));
	component.addPropertyWithValue('dtstart', floating(local));
	if (rule) component.addPropertyWithValue('rrule', ICAL.Recur.fromString(rule));
	return component;
}

/**
 * Describe a zone from the platform's database.
 *
 * @param first Wall clock of the earliest time in the event, as if it were UTC
 * @param last Wall clock of the latest one
 * @param repeats Whether later dates can follow
 */
export function createTimezone(
	zone: string,
	first: number,
	last: number,
	repeats = false,
): Component {
	const firstYear = new Date(first).getUTCFullYear() - 1;
	const lastYear = new Date(last).getUTCFullYear() + YEARS_AHEAD;
	const changes = offsetChanges(zone, firstYear, lastYear);
	const component = new ICAL.Component('vtimezone');
	component.addPropertyWithValue('tzid', zone);
	if (!changes.length || +changes[0].local > first - DAY) {
		const offset = zoneOffset(Date.UTC(firstYear, 0, 1), zone);
		const local = new Date(Date.UTC(Math.min(1970, firstYear), 0, 1));
		component.addSubcomponent(observance({ from: offset, to: offset, local }));
	}
	for (const group of groupChanges(changes)) {
		const end = group[group.length - 1];
		if (group.length === 1) {
			// Changes without a rule matter only as far as the event reaches. Each gets
			// a block of its own, because ical.js skips DTSTART if there is an RDATE.
			if (repeats || +end.local < last + 366 * DAY) component.addSubcomponent(observance(end));
			continue;
		}
		const until =
			end.local.getUTCFullYear() < lastYear
				? ';UNTIL=' + new Date(end.at).toISOString().replace(/[-:]|\.\d+/g, '')
				: '';
		component.addSubcomponent(observance(group[0], weekdayRule(group) + until));
	}
	return component;
}

/**
 * Add the VTIMEZONE that RFC 5545 requires for every TZID. One that the object
 * already has stays as it is.
 */
export function addTimezones(calendar: Component) {
	const used = new Map<string, { first: number; last: number; repeats: boolean }>();
	// A copy, because ical.js returns the list that removing changes.
	const components = [...calendar.getAllSubcomponents()];
	for (const component of components) {
		if (component.name === 'vtimezone') continue;
		const repeats = component.hasProperty('rrule');
		for (const property of DATE_PROPERTIES.flatMap((name) => component.getAllProperties(name))) {
			const tzid = property.getParameter('tzid');
			if (typeof tzid !== 'string' || !isKnownZone(tzid)) continue;
			for (const value of property.getValues() as any[]) {
				const at = wallClockAsUtc(value.start ?? value);
				const range = used.get(tzid) ?? { first: at, last: at, repeats };
				used.set(tzid, {
					first: Math.min(range.first, at),
					last: Math.max(range.last, at, repeats ? Date.now() : at),
					repeats: range.repeats || repeats,
				});
			}
		}
	}
	for (const definition of calendar.getAllSubcomponents('vtimezone'))
		used.delete(String(definition.getFirstPropertyValue('tzid')));
	if (!used.size) return;
	// Definitions come first by convention, so everything else moves behind them.
	for (const component of components) calendar.removeSubcomponent(component);
	for (const [zone, { first, last, repeats }] of used)
		calendar.addSubcomponent(createTimezone(zone, first, last, repeats));
	for (const component of components) calendar.addSubcomponent(component);
}
