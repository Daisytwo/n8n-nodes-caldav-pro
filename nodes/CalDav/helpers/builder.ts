import { ICAL } from '../vendor';
import type { CalDavPerson, EventReminder } from '../types';
import {
	applyDateRange,
	instantOf,
	isKnownZone,
	openCalendar,
	parseWrittenDate,
	platformZone,
	timeInZone,
	utcTime,
	workflowDate,
} from './timezone';
import { readReminders } from './eventFields';
import { addTimezones } from './vtimezone';
/* ─────────────── iCalendar build/parse helpers ─────────────── */

/** The fields of an event besides its title and times. */
export interface EventDetails {
	description?: string;
	location?: string;
	timezone?: string;
	rrule?: string;
	attendees?: CalDavPerson[];
	reminders?: EventReminder[];
	/** The address the invitations come from. An event without one invites nobody. */
	organizer?: CalDavPerson;
	/** OPAQUE or TRANSPARENT. */
	transparency?: string;
	/** Comma-separated. */
	categories?: string;
	/** CONFIRMED, TENTATIVE or CANCELLED. */
	status?: string;
}

export interface BuildEventInput extends EventDetails {
	uid: string;
	summary: string;
	start: string;
	end: string;
	allDay?: boolean;
}

const PRODID = '-//Daisytwo//n8n-nodes-caldav-pro//EN';

const utcNow = () => utcTime(new Date());

/* ─────────────── recurrence rules ─────────────── */

const RULE_PARTS =
	/^(FREQ|UNTIL|COUNT|INTERVAL|WKST|BY(SECOND|MINUTE|HOUR|DAY|MONTHDAY|YEARDAY|WEEKNO|MONTH|SETPOS))$/;

/** The last date of a rule in the form that RFC 5545 demands for this start. */
function untilFor(value: string, dtstart: any): any {
	const compact = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z?))?$/i.exec(value);
	let text = value;
	if (compact) {
		const [, year, month, day, hour, minute, second, utc] = compact;
		text = `${year}-${month}-${day}${hour ? `T${hour}:${minute}:${second}${utc}` : ''}`;
	}
	const written = parseWrittenDate(text);
	if (!written) return;
	const { year, month, day } = written;
	if (dtstart.type === 'date') return ICAL.Time.fromData({ year, month, day, isDate: true });
	const tzid = dtstart.getParameter('tzid');
	// A date includes the whole day.
	const until = utcTime(
		workflowDate(
			written.hasTime ? text : `${text}T23:59:59`,
			tzid && isKnownZone(tzid) ? tzid : 'UTC',
		),
	);
	// Only a start without any zone wants a last date without one.
	if (!tzid && dtstart.getFirstValue().zone !== ICAL.Timezone.utcTimezone)
		until.zone = ICAL.Timezone.localTimezone;
	return until;
}

/**
 * Read a rule from a node field.
 *
 * ical.js drops what it does not understand. "FREQ=DAILY; COUNT=3" would repeat
 * forever, and "UNTIL=2027-04-30" would end the series before it begins.
 */
function readRule(input: string, dtstart: any): any {
	const invalid = (hint: string) =>
		new Error(
			`Invalid recurrence rule "${input}": ${hint}. Expected something like "FREQ=WEEKLY;BYDAY=MO;COUNT=10".`,
		);
	const parts = new Map<string, string>();
	for (const part of input.replace(/^\s*RRULE:/i, '').split(';')) {
		if (!part.trim()) continue;
		const [name, value, ...rest] = part.split('=').map((text) => text.trim().toUpperCase());
		if (!RULE_PARTS.test(name) || !value || rest.length)
			throw invalid(`"${part.trim()}" is not a valid part`);
		if (parts.has(name)) throw invalid(`${name} is given twice`);
		parts.set(name, value);
	}
	if (!parts.has('FREQ')) throw invalid('FREQ is missing');
	for (const name of ['COUNT', 'INTERVAL'])
		if (parts.has(name) && !/^0*[1-9]\d*$/.test(parts.get(name)!))
			throw invalid(`${name} must be a positive number`);
	if (parts.has('COUNT') && parts.has('UNTIL')) throw invalid('use either COUNT or UNTIL');
	const last = parts.get('UNTIL');
	const until = last && untilFor(last, dtstart);
	if (last && !until) throw invalid(`"${last}" is not a valid date`);
	parts.delete('UNTIL');
	const rule: any = ICAL.Recur.fromString([...parts].map((part) => part.join('=')).join(';'));
	if (until) {
		if (instantOf(until) < instantOf(dtstart.getFirstValue()))
			throw invalid('UNTIL is before the start');
		rule.until = until;
	}
	return rule;
}

/** Keep the last date of an unchanged rule valid when the start becomes all-day or timed. */
function alignUntil(vevent: any, previousZone: string) {
	const property = vevent.getFirstProperty('rrule');
	const until = property?.getFirstValue().until;
	const dtstart = vevent.getFirstProperty('dtstart');
	if (!until || until.isDate === (dtstart.type === 'date')) return;
	const last = until.isDate ? until : timeInZone(instantOf(until), platformZone(previousZone));
	const rule = property.getFirstValue().clone();
	rule.until = untilFor(last.toICALString().slice(0, 8), dtstart);
	vevent.updatePropertyWithValue('rrule', rule);
}

/* ─────────────── other properties ─────────────── */

function setPerson(property: any, { email, name }: CalDavPerson) {
	property.setValue(`mailto:${email.trim().replace(/^mailto:/i, '')}`);
	if (name) property.setParameter('cn', name);
}

function setAttendees(vevent: any, attendees: CalDavPerson[]) {
	const uri = (property: any) => String(property.getFirstValue()).toLowerCase();
	const existing = new Map<string, any>(
		vevent.getAllProperties('attendee').map((property: any) => [uri(property), property]),
	);
	vevent.removeAllProperties('attendee');
	const added = new Set<string>();
	for (const attendee of attendees) {
		if (!attendee?.email?.trim()) continue;
		let property = new ICAL.Property('attendee', vevent);
		setPerson(property, attendee);
		if (added.has(uri(property))) continue;
		added.add(uri(property));
		const known = existing.get(uri(property));
		if (known) {
			// Someone who has already answered stays accepted or declined.
			if (attendee.name) known.setParameter('cn', attendee.name);
			property = known;
		} else property.setParameter('rsvp', 'TRUE');
		vevent.addProperty(property);
	}
}

function createAlarm(vevent: any, reminder: Required<EventReminder>, description: string): any {
	const alarm = new ICAL.Component('valarm');
	alarm.addPropertyWithValue('action', reminder.action);
	alarm.addPropertyWithValue('trigger', ICAL.Duration.fromSeconds(-reminder.minutesBefore * 60));
	alarm.addPropertyWithValue('description', description || 'Reminder');
	if (reminder.action === 'EMAIL') {
		alarm.addPropertyWithValue('summary', description || 'Reminder');
		for (const attendee of vevent.getAllProperties('attendee'))
			alarm.addPropertyWithValue('attendee', attendee.getFirstValue());
	}
	return alarm;
}

function setReminders(vevent: any, reminders: EventReminder[], description: string) {
	const requested = reminders.map(({ minutesBefore, action }) => {
		const minutes = Number(minutesBefore);
		if (!Number.isFinite(minutes)) throw new Error('Minutes Before must be a number');
		const email = String(action).toUpperCase() === 'EMAIL' && vevent.hasProperty('attendee');
		return {
			minutesBefore: Math.floor(minutes),
			action: email ? ('EMAIL' as const) : ('DISPLAY' as const),
		};
	});
	const existing = vevent.getAllSubcomponents('valarm');
	const key = (list: Array<{ minutesBefore: number; action: string }> = []) =>
		list
			.map((reminder) => `${reminder.action} ${reminder.minutesBefore}`)
			.sort()
			.join();
	// Calendar apps keep notes in an alarm, such as when it was dismissed.
	if (
		existing.length === requested.length &&
		requested.every(({ action }) => action === 'DISPLAY') &&
		key(readReminders(vevent, 'UTC')) === key(requested)
	)
		return;
	for (const alarm of existing) vevent.removeSubcomponent(alarm);
	for (const reminder of requested)
		vevent.addSubcomponent(createAlarm(vevent, reminder, description));
}

function setCategories(vevent: any, categories: string) {
	const names = categories
		.split(',')
		.map((name) => name.trim())
		.filter(Boolean);
	vevent.removeAllProperties('categories');
	if (!names.length) return;
	const property = new ICAL.Property('categories', vevent);
	property.setValues(names);
	vevent.addProperty(property);
}

/**
 * Set a text property, or remove it when the caller passes an empty string.
 * That gives Update an explicit way to clear a field, distinct from "leave
 * untouched" (which is signalled by passing undefined and never reaching here).
 */
function setOrClear(vevent: any, name: string, value: string) {
	if (value === '') {
		vevent.removeAllProperties(name);
		return;
	}
	vevent.updatePropertyWithValue(name, value);
}

/**
 * Build a complete RFC 5545 VCALENDAR/VEVENT.
 *
 * Serialisation goes through ical.js rather than string concatenation so that
 * line folding, text escaping, and parameter quoting follow the spec instead of
 * a hand-rolled approximation.
 */
export function buildICalEvent(input: BuildEventInput): string {
	const vcal = new ICAL.Component('vcalendar');
	vcal.addPropertyWithValue('version', '2.0');
	vcal.addPropertyWithValue('prodid', PRODID);
	vcal.addPropertyWithValue('calscale', 'GREGORIAN');

	const vevent = new ICAL.Component('vevent');
	vcal.addSubcomponent(vevent);

	vevent.addPropertyWithValue('uid', input.uid);
	vevent.addPropertyWithValue('dtstamp', utcNow());
	const { description, location, rrule, attendees, reminders, ...rest } = input;
	applyPatchFields(vevent, {
		...rest,
		description: description || undefined,
		location: location || undefined,
		rrule: rrule || undefined,
		attendees: attendees?.length ? attendees : undefined,
		reminders: reminders?.length ? reminders : undefined,
	});
	addTimezones(vcal);
	return `${vcal.toString()}\r\n`;
}

/**
 * Fields an Update may change. Every key is optional and carries three states:
 *   - absent (undefined) → leave whatever the server already has
 *   - empty string / empty array → clear the property
 *   - a value → overwrite
 * That distinction is what keeps Update from silently wiping fields the caller
 * simply didn't mention.
 */
export interface PatchEventInput extends EventDetails {
	summary?: string;
	start?: string;
	end?: string;
	allDay?: boolean;
	/** Zone for times without an offset if the stored event names no usable one. */
	fallbackTimezone?: string;
}

/**
 * Apply a partial update to an existing VEVENT, preserving everything the
 * patch doesn't mention — including properties this node doesn't model at all
 * (custom X- properties).
 *
 * Rebuilding the event from scratch, as an earlier version did, dropped all of
 * those plus any field the caller left blank.
 */
export function applyPatchFields(vevent: any, patch: PatchEventInput) {
	if (
		patch.start === undefined &&
		patch.end === undefined &&
		(patch.timezone || patch.allDay !== undefined)
	) {
		throw new Error('Provide Start and End to change Timezone or All Day.');
	}
	if (patch.start !== undefined || patch.end !== undefined) {
		if (patch.start === undefined || patch.end === undefined) {
			throw new Error('Start and End must be updated together.');
		}
		const dtstart = vevent.getFirstProperty('dtstart');
		// Fall back to how the event is currently stored, so updating only the
		// time of an all-day event doesn't silently convert it to a timed one,
		// and an event's existing TZID survives an update that omits Timezone.
		const existingAllDay = dtstart?.type === 'date';
		const existingTz = dtstart?.getParameter('tzid') as string | undefined;
		const allDay = patch.allDay ?? existingAllDay;
		const known = existingTz && isKnownZone(existingTz) ? existingTz : undefined;
		const tz = patch.timezone ?? known ?? patch.fallbackTimezone;
		// In UTC, the later dates of a series would move when the clocks change.
		if (existingTz && !tz && !allDay && vevent.hasProperty('rrule'))
			throw new Error(
				`This series uses the time zone "${existingTz}", which is not an IANA name. Set Timezone.`,
			);
		vevent.removeAllProperties('duration');
		applyDateRange(vevent, patch.start, patch.end, allDay, tz);
		if (patch.rrule === undefined) alignUntil(vevent, known ?? tz ?? 'UTC');
	}

	if (patch.summary !== undefined) setOrClear(vevent, 'summary', patch.summary);
	if (patch.description !== undefined) setOrClear(vevent, 'description', patch.description);
	if (patch.location !== undefined) setOrClear(vevent, 'location', patch.location);
	if (patch.transparency !== undefined) setOrClear(vevent, 'transp', patch.transparency);
	if (patch.status !== undefined) setOrClear(vevent, 'status', patch.status);
	if (patch.categories !== undefined) setCategories(vevent, patch.categories);
	if (patch.rrule !== undefined) {
		if (patch.rrule.replace(/^\s*RRULE:/i, '').trim() === '') {
			vevent.removeAllProperties('rrule');
		} else {
			const rule = readRule(patch.rrule, vevent.getFirstProperty('dtstart'));
			vevent.updatePropertyWithValue('rrule', rule);
		}
	}
	if (patch.organizer) {
		const property = new ICAL.Property('organizer', vevent);
		setPerson(property, patch.organizer);
		vevent.removeAllProperties('organizer');
		vevent.addProperty(property);
	}
	if (patch.attendees !== undefined) setAttendees(vevent, patch.attendees);
	if (patch.reminders !== undefined) {
		const label =
			patch.summary ?? (vevent.getFirstPropertyValue('summary') as string | null) ?? 'Reminder';
		setReminders(vevent, patch.reminders, String(label));
	}
}

/**
 * Mark a component as changed. RFC 5545: SEQUENCE must increase on every change
 * attendees should see, or clients may treat the update as a stale duplicate.
 */
export function bumpRevision(vevent: any) {
	const seq = Number(vevent.getFirstPropertyValue('sequence') ?? 0);
	vevent.updatePropertyWithValue('sequence', (Number.isFinite(seq) ? seq : 0) + 1);
	for (const name of ['dtstamp', 'last-modified']) {
		vevent.removeAllProperties(name);
		vevent.addPropertyWithValue(name, utcNow());
	}
}

/** The series master: the VEVENT that carries no RECURRENCE-ID. */
export function masterOf(comp: any): any {
	const vevents = comp.getAllSubcomponents('vevent');
	return vevents.find((v: any) => !v.hasProperty('recurrence-id')) ?? vevents[0];
}

export function patchICalEvent(raw: string, patch: PatchEventInput): string {
	const comp = openCalendar(raw);
	const vevents: any[] = comp.getAllSubcomponents('vevent');
	// The master, not the first component: nothing fixes the order of the
	// VEVENTs inside one object, and taking the first one renamed a moved
	// occurrence while leaving the series it belongs to untouched.
	const vevent = masterOf(comp);
	if (!vevent) {
		throw new Error('The stored calendar resource contains no VEVENT — refusing to overwrite it.');
	}
	if (vevents.length > 1 && vevent.hasProperty('recurrence-id'))
		throw new Error('This entry holds several single dates of a series. Choose one in Occurrence.');
	// Changing the anchor/rule can orphan cancelled or moved occurrences.
	// Keep duration-only and descriptive edits possible.
	const protectedSeries =
		vevent.hasProperty('exdate') || vevent.hasProperty('rdate') || vevents.length > 1;
	const anchor = () =>
		['dtstart', 'rrule']
			.map((name) => vevent.getFirstProperty(name)?.toICALString() ?? '')
			.join('\n');
	const before = anchor();
	applyPatchFields(vevent, patch);
	if (protectedSeries && anchor() !== before)
		throw new Error(
			'Cannot shift this series or change its rule while it has exceptions or extra dates. Edit one occurrence or reconcile the exceptions first.',
		);
	bumpRevision(vevent);
	addTimezones(comp);
	return `${comp.toString()}\r\n`;
}
