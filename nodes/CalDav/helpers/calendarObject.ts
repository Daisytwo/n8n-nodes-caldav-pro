import { ICAL } from '../vendor';
import type { CalDavEvent } from '../types';
import { masterOf } from './builder';
import { findOverride, parseICalEvent, patchOccurrence } from './recurrence';
import { DATE_PROPERTIES, isKnownZone, openCalendar, openCalendars, utcTime } from './timezone';
import { addTimezones } from './vtimezone';

type Component = InstanceType<typeof ICAL.Component>;

/**
 * Open a stored event for a change, or an imported one before it is stored.
 *
 * An invitation to single dates of a series contains only those dates, without
 * the series they belong to.
 */
export function eventObject(raw: string) {
	const cal = openCalendar(raw);
	const events: any[] = cal.getAllSubcomponents('vevent');
	const master = masterOf(cal);
	const uid = master?.getFirstPropertyValue('uid');
	if (cal.name !== 'vcalendar' || !master) throw new Error('This entry contains no event.');
	const others = cal
		.getAllSubcomponents()
		.filter(({ name }) => name !== 'vtimezone' && name !== 'vevent');
	if (
		!uid ||
		!master.hasProperty('dtstart') ||
		others.length ||
		events.some((event) => event.getFirstPropertyValue('uid') !== uid) ||
		events.filter((event) => !event.hasProperty('recurrence-id')).length > 1
	)
		throw new Error('Expected one event or series with a start and a single UID.');
	// A stored event must not carry one, but some programs leave it in.
	cal.removeAllProperties('method');
	return { cal, master, events, uid: String(uid) };
}

const serialize = (calendar: Component) => `${calendar.toString()}\r\n`;

/** Reduce a series to one of its dates, with everything that applies to this date. */
function singleDate(raw: string, slot: string, zone: string) {
	// An unchanged date exists only in the rule, so it is written out first.
	const found =
		findOverride(raw, slot, zone) ??
		findOverride(patchOccurrence(raw, slot, {}, zone), slot, zone)!;
	for (const event of found.calendar.getAllSubcomponents('vevent'))
		if (event !== found.override) found.calendar.removeSubcomponent(event);
	return found;
}

export function eventRecord(
	raw: string,
	url: string,
	etag: string | undefined,
	zone: string,
	slot = '',
): Omit<CalDavEvent, 'raw'> {
	const source = slot ? serialize(singleDate(raw, slot, zone).calendar) : raw;
	const event = parseICalEvent(source, url, etag, zone);
	if (!event?.uid) throw new Error('Could not read the event UID');
	const { raw: _source, ...rest } = event;
	return rest;
}

/** An independent copy with a UID of its own. A single date becomes an ordinary event. */
export function copyCalendar(raw: string, uid: string, slot = '', zone = 'UTC'): string {
	let { cal, events } = eventObject(raw);
	if (slot) {
		const { calendar, override } = singleDate(serialize(cal), slot, zone);
		cal = calendar;
		events = [override];
	}
	const [first] = events;
	if (events.length === 1 && first.hasProperty('recurrence-id'))
		for (const name of ['recurrence-id', 'rrule', 'rdate', 'exdate'])
			first.removeAllProperties(name);
	for (const event of events) {
		event.updatePropertyWithValue('uid', uid);
		event.updatePropertyWithValue('sequence', 0);
		event.updatePropertyWithValue('dtstamp', utcTime(new Date()));
	}
	return serialize(cal);
}

/** The component that a change applies to: one changed date, or the event itself. */
function eventAt(raw: string, slot: string, zone: string): { calendar: Component; event: any } {
	if (!slot) {
		const { cal, master } = eventObject(raw);
		return { calendar: cal, event: master };
	}
	const found = findOverride(raw, slot, zone);
	if (!found) throw new Error('No matching occurrence');
	return { calendar: found.calendar, event: found.override };
}

export function addAttachments(raw: string, urls: string, slot = '', zone = 'UTC'): string {
	const { calendar, event } = eventAt(raw, slot, zone);
	event.removeAllProperties('attach');
	for (const line of urls
		.split(/\r?\n/)
		.map((x) => x.trim())
		.filter(Boolean)) {
		const url = new URL(line);
		if (url.protocol !== 'https:' || url.username || url.password)
			throw new Error('Attachment URLs must be HTTPS without credentials');
		event.addPropertyWithValue('attach', url.href);
	}
	return serialize(calendar);
}

/** Set the answer of one attendee. An invitation to single dates is answered for all of them. */
export function respond(raw: string, address: string, status: string): string {
	const { cal, master, events } = eventObject(raw);
	if (!['ACCEPTED', 'DECLINED', 'TENTATIVE'].includes(status)) throw new Error('Invalid response');
	const email = address
		.trim()
		.replace(/^mailto:/i, '')
		.toLowerCase();
	for (const event of master.hasProperty('recurrence-id') ? events : [master]) {
		const matches = event
			.getAllProperties('attendee')
			.filter((p: any) => String(p.getFirstValue()).toLowerCase() === 'mailto:' + email);
		if (!email || matches.length !== 1 || !event.hasProperty('organizer'))
			throw new Error('Expected an organizer and exactly one matching attendee');
		matches[0].setParameter('partstat', status);
		matches[0].setParameter('rsvp', 'FALSE');
		event.updatePropertyWithValue('dtstamp', utcTime(new Date()));
	}
	return serialize(cal);
}

const PRODID = '-//Daisytwo//n8n-nodes-caldav-pro//EN';

/**
 * Split a file into one calendar object per UID, the form in which a CalDAV
 * server stores events. A file can also hold several VCALENDAR blocks.
 *
 * Each object carries only the VTIMEZONE components its own events reference, so
 * an event with a non-IANA TZID still resolves.
 */
export function splitObjects(body: string): Array<{ uid?: string; text: string }> {
	interface Group {
		uid?: string;
		zone: string;
		events: any[];
		definitions: Map<string, string>;
	}
	const groups = new Map<string, Group>();
	for (const [i, calendar] of openCalendars(body).entries()) {
		const zones = new Map<string, any>();
		for (const definition of calendar.getAllSubcomponents('vtimezone'))
			zones.set(String(definition.getFirstPropertyValue('tzid')), definition);
		const zone = String(calendar.getFirstPropertyValue('x-wr-timezone') ?? '');
		for (const [j, event] of calendar.getAllSubcomponents('vevent').entries()) {
			const uid = event.getFirstPropertyValue('uid');
			// A series master and its RECURRENCE-ID overrides have to stay together,
			// or the overrides are reported as separate events.
			const key = uid ? String(uid) : ` ${i} ${j}`;
			const group: Group = groups.get(key) ?? {
				uid: uid ? String(uid) : undefined,
				zone,
				events: [],
				definitions: new Map(),
			};
			groups.set(key, group);
			group.events.push(event);
			for (const property of event.getAllProperties()) {
				const tzid = String(property.getParameter('tzid') ?? '');
				if (zones.has(tzid) && !group.definitions.has(tzid))
					group.definitions.set(tzid, zones.get(tzid).toString());
			}
		}
	}
	return [...groups.values()].map(({ uid, zone, events, definitions }) => ({
		uid,
		text:
			[
				'BEGIN:VCALENDAR',
				'VERSION:2.0',
				`PRODID:${PRODID}`,
				...(zone ? [`X-WR-TIMEZONE:${zone}`] : []),
				...definitions.values(),
				...events.map((event) => event.toString()),
				'END:VCALENDAR',
			].join('\r\n') + '\r\n',
	}));
}

/** The events of an ICS file, each ready to be stored on its own. */
export function importedObjects(ics: string): Array<{ uid: string; text: string }> {
	if (!ics.trim()) throw new Error('ICS Text is required');
	const calendars = openCalendars(ics);
	for (const calendar of calendars) {
		if (calendar.name !== 'vcalendar') throw new Error('ICS Text must contain a VCALENDAR');
		const method = String(calendar.getFirstPropertyValue('method') ?? 'PUBLISH').toUpperCase();
		if (['REQUEST', 'CANCEL'].includes(method))
			throw new Error(
				`This file is an invitation (METHOD:${method}). Use Preview Invitation and Apply Invitation for it.`,
			);
		if (method !== 'PUBLISH')
			throw new Error(`A file with METHOD:${method} does not contain an event to import.`);
	}
	const objects = splitObjects(ics);
	if (!objects.length) throw new Error('ICS Text contains no events');
	const untouched =
		objects.length === 1 && calendars.length === 1 && !calendars[0].hasProperty('method');
	return objects.map(({ text }) => {
		// Keep a file for a single event as it is, including its other properties.
		const { cal, uid } = eventObject(untouched ? withoutTasks(calendars[0]) : text);
		addTimezones(cal);
		return { uid, text: serialize(cal) };
	});
}

function withoutTasks(calendar: Component): string {
	const copy = new ICAL.Component(structuredClone(calendar.toJSON()) as never);
	for (const component of [...copy.getAllSubcomponents()])
		if (!['vevent', 'vtimezone'].includes(component.name)) copy.removeSubcomponent(component);
	return copy.toString();
}

/** Properties that change with every write, whatever it contains. */
const BOOKKEEPING = ['sequence', 'dtstamp', 'last-modified', 'created'];

/** What decides the offset in a VTIMEZONE. Servers and apps like to add to the rest. */
const ZONE_RULES = ['tzid', 'dtstart', 'tzoffsetfrom', 'tzoffsetto', 'rrule', 'rdate'];

/**
 * What the times in a calendar depend on besides themselves, as readCalendar resolves them:
 * the definitions of zones that only this file knows, and the zone of times that name none.
 */
function zonesUsed(calendar: Component, zone: string): { tzids: Set<string>; local: string } {
	const tzids = new Set<string>();
	const own = String(calendar.getFirstPropertyValue('x-wr-timezone') ?? '');
	let local = '';
	for (const component of calendar.getAllSubcomponents()) {
		if (component.name === 'vtimezone') continue;
		for (const property of DATE_PROPERTIES.flatMap((name) => component.getAllProperties(name))) {
			const tzid = String(property.getParameter('tzid') ?? '');
			if (tzid && !isKnownZone(tzid)) tzids.add(tzid);
			for (const value of property.getValues() as any[])
				for (const time of value?.icalclass === 'icalperiod' ? [value.start, value.end] : [value])
					if (time?.zone === ICAL.Timezone.localTimezone && !time.isDate && !tzid)
						local = isKnownZone(own) ? own : zone;
		}
	}
	return { tzids, local };
}

/**
 * Whether two versions of an event or a task say the same, so that nothing has to
 * be written. The order of properties and of the parts of a rule does not matter.
 * With `slot`, only this date of a series is compared. A zone counts if a time depends on it.
 */
export function sameContent(a: string, b: string, slot = '', zone = 'UTC'): boolean {
	const describe = (component: any, rules?: string[]): string => {
		const lines = component
			.getAllProperties()
			.filter(({ name }: { name: string }) =>
				rules ? rules.includes(name) : !BOOKKEEPING.includes(name),
			)
			.map((property: any) => {
				const line = property.toICALString();
				if (property.name !== 'rrule') return line;
				return line
					.replace(/^RRULE:/, '')
					.split(';')
					.sort()
					.join(';');
			});
		return JSON.stringify([
			component.name,
			lines.sort(),
			component
				.getAllSubcomponents()
				.map((child: any) => describe(child, rules))
				.sort(),
		]);
	};
	const entries = (raw: string) => {
		const calendar = slot ? singleDate(raw, slot, zone).calendar : openCalendar(raw);
		const { tzids, local } = zonesUsed(calendar, zone);
		const parts = calendar.getAllSubcomponents().flatMap((component) => {
			if (component.name !== 'vtimezone') return [describe(component)];
			const used = tzids.has(String(component.getFirstPropertyValue('tzid') ?? ''));
			return used ? [describe(component, ZONE_RULES)] : [];
		});
		return [local, ...parts.sort()].join('\n');
	};
	return entries(a) === entries(b);
}
