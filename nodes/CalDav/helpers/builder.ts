import { ICAL } from '../vendor';
import type { EventReminder } from '../types';
import { applyDateRange, isKnownZone } from './timezone';
/* ─────────────── iCalendar build/parse helpers ─────────────── */

export interface BuildEventInput {
	uid: string;
	summary: string;
	start: string;
	end: string;
	description?: string;
	location?: string;
	allDay?: boolean;
	timezone?: string;
	rrule?: string;
	attendees?: Array<{ email: string; name?: string }>;
	reminders?: EventReminder[];
}

const PRODID = '-//Daisytwo//n8n-nodes-caldav-pro//EN';

function utcNow(): any {
	const d = new Date();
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

function setAttendees(vevent: any, attendees: Array<{ email: string; name?: string }>) {
	vevent.removeAllProperties('attendee');
	for (const a of attendees) {
		if (!a?.email) continue;
		const prop = new ICAL.Property('attendee', vevent);
		prop.setValue(`mailto:${a.email}`);
		if (a.name) prop.setParameter('cn', a.name);
		prop.setParameter('rsvp', 'TRUE');
		vevent.addProperty(prop);
	}
}

function setReminders(vevent: any, reminders: EventReminder[], description: string) {
	for (const existing of vevent.getAllSubcomponents('valarm')) {
		vevent.removeSubcomponent(existing);
	}
	const eventAttendees = vevent.getAllProperties('attendee');
	for (const r of reminders) {
		const alarm = new ICAL.Component('valarm');
		const requestedAction = (r.action ?? 'DISPLAY').toUpperCase();
		const action =
			requestedAction === 'EMAIL' && eventAttendees.length === 0 ? 'DISPLAY' : requestedAction;
		alarm.addPropertyWithValue('action', action);
		const mins = Math.max(0, Math.floor(r.minutesBefore));
		alarm.addPropertyWithValue('trigger', ICAL.Duration.fromSeconds(-mins * 60));
		alarm.addPropertyWithValue('description', description || 'Reminder');
		if (action === 'EMAIL') {
			alarm.addPropertyWithValue('summary', description || 'Reminder');
			for (const attendee of eventAttendees) {
				alarm.addProperty(new ICAL.Property(attendee.toJSON(), alarm));
			}
		}
		vevent.addSubcomponent(alarm);
	}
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
	const stamp = new ICAL.Property('dtstamp', vevent);
	stamp.setValue(utcNow());
	vevent.addProperty(stamp);

	applyDateRange(vevent, input.start, input.end, !!input.allDay, input.timezone);
	vevent.addPropertyWithValue('summary', input.summary);

	if (input.description) vevent.addPropertyWithValue('description', input.description);
	if (input.location) vevent.addPropertyWithValue('location', input.location);
	if (input.rrule) {
		vevent.addPropertyWithValue(
			'rrule',
			ICAL.Recur.fromString(input.rrule.replace(/^RRULE:/i, '')),
		);
	}
	if (input.attendees?.length) setAttendees(vevent, input.attendees);
	if (input.reminders?.length) setReminders(vevent, input.reminders, input.summary);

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
export interface PatchEventInput {
	summary?: string;
	start?: string;
	end?: string;
	description?: string;
	location?: string;
	allDay?: boolean;
	timezone?: string;
	/** Zone for times without an offset if the stored event names no usable one. */
	fallbackTimezone?: string;
	rrule?: string;
	attendees?: Array<{ email: string; name?: string }>;
	reminders?: EventReminder[];
}

/**
 * Apply a partial update to an existing VEVENT, preserving everything the
 * patch doesn't mention — including properties this node doesn't model at all
 * (CATEGORIES, ORGANIZER, ATTACH, STATUS, custom X- properties).
 *
 * Rebuilding the event from scratch, as an earlier version did, dropped all of
 * those plus any field the caller left blank.
 */
/** Apply the patch's fields to one VEVENT, leaving anything it omits alone. */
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
		const tz =
			patch.timezone ??
			(patch.fallbackTimezone && !(existingTz && isKnownZone(existingTz))
				? patch.fallbackTimezone
				: existingTz);
		vevent.removeAllProperties('duration');
		applyDateRange(vevent, patch.start, patch.end, allDay, tz);
	}

	if (patch.summary !== undefined) setOrClear(vevent, 'summary', patch.summary);
	if (patch.description !== undefined) setOrClear(vevent, 'description', patch.description);
	if (patch.location !== undefined) setOrClear(vevent, 'location', patch.location);
	if (patch.rrule !== undefined) {
		const value = patch.rrule.replace(/^RRULE:/i, '');
		if (value === '') {
			vevent.removeAllProperties('rrule');
		} else {
			vevent.updatePropertyWithValue('rrule', ICAL.Recur.fromString(value));
		}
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
		const prop = new ICAL.Property(name, vevent);
		prop.setValue(utcNow());
		vevent.addProperty(prop);
	}
}

/** The series master: the VEVENT that carries no RECURRENCE-ID. */
export function masterOf(comp: any): any {
	const vevents = comp.getAllSubcomponents('vevent');
	return vevents.find((v: any) => !v.hasProperty('recurrence-id')) ?? vevents[0];
}

export function patchICalEvent(raw: string, patch: PatchEventInput): string {
	const comp = new ICAL.Component(ICAL.parse(raw));
	// The master, not the first component: nothing fixes the order of the
	// VEVENTs inside one object, and taking the first one renamed a moved
	// occurrence while leaving the series it belongs to untouched.
	const vevent = masterOf(comp);
	if (!vevent) {
		throw new Error('The stored calendar resource contains no VEVENT — refusing to overwrite it.');
	}
	// Changing the anchor/rule can orphan cancelled or moved occurrences.
	// Keep duration-only and descriptive edits possible.
	const protectedSeries =
		vevent.hasProperty('exdate') ||
		vevent.hasProperty('rdate') ||
		comp.getAllSubcomponents('vevent').some((item) => item.hasProperty('recurrence-id'));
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
	return `${comp.toString()}\r\n`;
}
