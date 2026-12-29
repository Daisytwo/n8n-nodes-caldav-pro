import type { CalDavAttendee, CalDavEvent } from '../types';
import { instantOf, utcTime, wallClockToInstant } from './timezone';

const DAY = 86400000;

/* ─────────────── times ─────────────── */

/** The instant a time stands for. An all-day date begins at midnight in the reader's zone. */
export function instantIn(time: any, zone: string): number {
	if (!time.isDate) return +instantOf(time);
	const { year, month, day } = time;
	return +wallClockToInstant({ year, month, day, hour: 0, minute: 0, second: 0 }, zone);
}

/** A zero-length event still occupies its start instant. */
export function overlaps(start: number, end: number, from: number, to: number): boolean {
	return Math.max(end, start + 1) > from && start < to;
}

/**
 * Add a DURATION. Days follow the calendar and hours are exact, which differs when the
 * clocks change in between (RFC 5545, section 3.3.6).
 */
export function addDuration(start: any, duration: any): any {
	const end = start.clone();
	const sign = duration.isNegative ? -1 : 1;
	end.adjust(sign * (duration.weeks * 7 + duration.days), 0, 0, 0);
	const seconds = duration.hours * 3600 + duration.minutes * 60 + duration.seconds;
	if (end.isDate || !seconds) return end;
	return utcTime(new Date(+instantOf(end) + sign * seconds * 1000));
}

/**
 * The end of a date that begins at `start`. With DTEND, every date of a series has the
 * exact duration of the first one (RFC 5545, section 3.8.5.3).
 */
export function endFor(vevent: any, start: any): any {
	const first = vevent.getFirstPropertyValue('dtstart');
	const dtend = vevent.getFirstPropertyValue('dtend');
	const duration = vevent.getFirstPropertyValue('duration');
	if (dtend) {
		if (start === first) return dtend;
		const length = +instantOf(dtend) - +instantOf(first);
		if (!start.isDate) return utcTime(new Date(+instantOf(start) + length));
		const end = start.clone();
		end.adjust(Math.round(length / DAY), 0, 0, 0);
		return end;
	}
	if (duration) return addDuration(start, duration);
	const end = start.clone();
	if (end.isDate) end.adjust(1, 0, 0, 0);
	return end;
}

/* ─────────────── reading the properties of one VEVENT ─────────────── */

function mailAddress(property: any): string {
	const value = property.getFirstValue();
	return typeof value === 'string' ? value.replace(/^mailto:/i, '') : '';
}

function readAttendees(vevent: any): CalDavAttendee[] {
	const text = (property: any, name: string) =>
		(property.getFirstParameter(name) as string | undefined) || undefined;
	return vevent
		.getAllProperties('attendee')
		.map((property: any) => ({
			email: mailAddress(property),
			name: text(property, 'cn'),
			response: (text(property, 'partstat') ?? 'NEEDS-ACTION').toUpperCase(),
			role: text(property, 'role'),
			scheduleStatus: text(property, 'schedule-status'),
		}))
		.filter((attendee: CalDavAttendee) => attendee.email);
}

/**
 * How many minutes before the start each alarm fires. A negative number is after
 * the start, such as -540 for 9:00 on an all-day event.
 */
export function readReminders(vevent: any, zone: string): CalDavEvent['reminders'] {
	const reminders: Array<{ minutesBefore: number; action: string }> = [];
	const start = vevent.getFirstPropertyValue('dtstart');
	for (const alarm of vevent.getAllSubcomponents('valarm')) {
		try {
			const trigger = alarm.getFirstProperty('trigger');
			const value = trigger?.getFirstValue();
			let after: number;
			if (value?.icaltype === 'duration') {
				after = value.toSeconds() * 1000;
				if (String(trigger.getParameter('related')).toUpperCase() === 'END')
					after += instantIn(endFor(vevent, start), zone) - instantIn(start, zone);
			} else if (value?.icaltype === 'date-time')
				after = +instantOf(value) - instantIn(start, zone);
			else continue;
			reminders.push({
				minutesBefore: -Math.round(after / 60000) || 0,
				action: String(alarm.getFirstPropertyValue('action') ?? 'DISPLAY'),
			});
		} catch {
			// An unreadable alarm must not hide the event.
		}
	}
	return reminders.length ? reminders : undefined;
}

export function tzidOf(vevent: any, name: string): string | undefined {
	return vevent.getFirstProperty(name)?.getParameter('tzid') as string | undefined;
}

/** Everything about an event except its times. All dates of a series share it. */
export function describe(
	vevent: any,
	url: string,
	etag: string | undefined,
	raw: string,
	zone: string,
) {
	const text = (name: string) => {
		const value = vevent.getFirstPropertyValue(name);
		return value === null || value === undefined ? undefined : String(value);
	};
	const attendees = readAttendees(vevent);
	const organizer = vevent.getFirstProperty('organizer');
	const categories = vevent
		.getAllProperties('categories')
		.flatMap((property: any) => property.getValues().map(String))
		.filter(Boolean);
	return {
		uid: text('uid') as string,
		url,
		etag,
		status: text('status'),
		transparency: text('transp'),
		categories: categories.length ? (categories as string[]) : undefined,
		attachments: vevent
			.getAllProperties('attach')
			.filter((p: any) => p.type === 'uri')
			.map((p: any) => String(p.getFirstValue())) as string[],
		summary: text('summary'),
		description: text('description'),
		location: text('location'),
		timezone: tzidOf(vevent, 'dtstart'),
		rrule: text('rrule'),
		organizer: organizer
			? {
					email: mailAddress(organizer),
					name: (organizer.getFirstParameter('cn') as string | undefined) || undefined,
				}
			: undefined,
		attendees: attendees.map(({ email }) => email),
		attendeeDetails: attendees.length ? attendees : undefined,
		reminders: readReminders(vevent, zone),
		raw,
	};
}
