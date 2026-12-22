import { ICAL } from '../vendor';
import type { CalDavEvent } from '../types';
import { formatEventTime, instantOf, formatLocalTime, wallClockToInstant } from './timezone';
import { masterOf, bumpRevision, applyPatchFields, type PatchEventInput } from './builder';
function readAttendees(vevent: any): string[] {
	return vevent
		.getAllProperties('attendee')
		.map((p: any) => {
			const val = p.getFirstValue();
			return typeof val === 'string' ? val.replace(/^mailto:/i, '') : '';
		})
		.filter(Boolean);
}

function readReminders(vevent: any): Array<{ minutesBefore: number; action: string }> {
	const reminders: Array<{ minutesBefore: number; action: string }> = [];
	for (const valarm of vevent.getAllSubcomponents('valarm')) {
		const action = (valarm.getFirstPropertyValue('action') as string | null) ?? 'DISPLAY';
		const trigger = valarm.getFirstProperty('trigger');
		if (!trigger) continue;
		const tv = trigger.getFirstValue();
		// ICAL.Duration: negative durations are "before start". Convert to minutes.
		let minutes = 0;
		if (tv && typeof tv === 'object' && 'toSeconds' in tv) {
			const seconds = (tv as any).toSeconds();
			minutes = Math.round(Math.abs(seconds) / 60);
		} else if (typeof tv === 'string') {
			const match = /([-+]?)P?T?(\d+)([HMD])/i.exec(tv);
			if (match) {
				const n = parseInt(match[2], 10);
				minutes =
					match[3].toUpperCase() === 'H' ? n * 60 : match[3].toUpperCase() === 'D' ? n * 1440 : n;
			}
		}
		reminders.push({ minutesBefore: minutes, action: String(action) });
	}
	return reminders;
}

/** The TZID written on a component's DTSTART, if any. */
function startTzid(vevent: any): string | undefined {
	return vevent.getFirstProperty('dtstart')?.getParameter('tzid') as string | undefined;
}

function endTzid(vevent: any): string | undefined {
	const end = vevent.getFirstProperty('dtend');
	return end ? end.getParameter('tzid') : startTzid(vevent);
}

// ical.js treats IANA TZIDs without VTIMEZONE as floating. For a recurring
// DTSTART/DTEND pair RFC 5545 uses the exact duration of the first instance.
function occurrenceEnd(master: any, details: any) {
	if (details.item.component !== master || details.startDate.isDate || !master.hasProperty('dtend'))
		return details.endDate;
	const initial = new ICAL.Event(master);
	const zone = startTzid(master);
	const duration =
		+instantOf(initial.endDate, endTzid(master)) - +instantOf(initial.startDate, zone);
	return ICAL.Time.fromJSDate(new Date(+instantOf(details.startDate, zone) + duration), true);
}

/**
 * Assemble one output record. `times` overrides the component's own DTSTART /
 * DTEND, which is how a single occurrence of a series reports its own slot
 * while still carrying the series' details.
 */
function toCalDavEvent(
	vevent: any,
	url: string,
	etag: string | undefined,
	raw: string,
	times?: { start: any; end: any; recurrenceId?: any; tzid?: string },
	localZone?: string,
): CalDavEvent {
	const event = new ICAL.Event(vevent);
	const tzid = times?.tzid ?? startTzid(vevent);
	const start = times?.start ?? event.startDate;
	const end = times?.end ?? event.endDate;
	const endZone = endTzid(vevent);
	const rruleProp = vevent.getFirstProperty('rrule');
	const reminders = readReminders(vevent);
	return {
		uid: event.uid,
		url,
		etag,
		status: vevent.getFirstPropertyValue('status') ?? undefined,
		transparency: vevent.getFirstPropertyValue('transp') ?? undefined,
		attachments: vevent
			.getAllProperties('attach')
			.filter((p: any) => p.type === 'uri')
			.map((p: any) => String(p.getFirstValue())),
		summary: event.summary ?? undefined,
		description: event.description ?? undefined,
		location: event.location ?? undefined,
		start: start ? formatEventTime(start, tzid) : undefined,
		end: end ? formatEventTime(end, endZone) : undefined,
		startLocal: start ? formatLocalTime(start, tzid, localZone) : undefined,
		endLocal: end ? formatLocalTime(end, endZone, localZone) : undefined,
		allDay: start?.isDate ?? false,
		timezone: tzid,
		rrule: rruleProp ? rruleProp.getFirstValue()?.toString() : undefined,
		recurrenceId: times?.recurrenceId ? formatEventTime(times.recurrenceId, tzid) : undefined,
		attendees: readAttendees(vevent),
		reminders: reminders.length ? reminders : undefined,
		raw,
	};
}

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
		const comp = new ICAL.Component(ICAL.parse(raw));
		const vevents = comp.getAllSubcomponents('vevent');
		if (!vevents.length) return null;
		// Prefer the master. Taking the first component blindly would return an
		// overridden instance when the server happens to serialise it first.
		const master = vevents.find((v: any) => !v.hasProperty('recurrence-id')) ?? vevents[0];
		return toCalDavEvent(master, url, etag, raw, undefined, localZone);
	} catch {
		return null;
	}
}

/**
 * Find the slot a `recurrenceId` names, as the series itself generates it.
 *
 * The value has to come from the rule rather than from the caller's string:
 * an overridden instance may have been moved, and EXDATE and RECURRENCE-ID
 * must both carry the *original* slot, not where the event ended up.
 */
function findOccurrence(master: any, tzid: string | undefined, recurrenceId: string): any | null {
	const event = new ICAL.Event(master);
	if (!event.isRecurring()) return null;
	const target = new Date(recurrenceId).getTime();
	const iterator = event.iterator();
	let next: any;
	let iterations = 0;
	while ((next = iterator.next())) {
		if (++iterations > MAX_ITERATIONS_PER_OBJECT) break;
		if (formatEventTime(next, tzid) === recurrenceId) return next;
		// The iterator is ordered, so once we are past the target it is not here.
		if (!Number.isNaN(target) && instantOf(next, tzid).getTime() > target) break;
	}
	return null;
}

/** Copy DTSTART's storage form onto another date property. */
function dateLike(name: string, source: any, value: any, owner: any): any {
	const prop = new ICAL.Property(name, owner);
	const isDate = source?.type === 'date';
	if (isDate) prop.resetType('date');
	prop.setValue(value);
	const tzid = source?.getParameter('tzid');
	if (!isDate && tzid) prop.setParameter('tzid', tzid);
	return prop;
}

/**
 * Remove a single occurrence from a series by excluding its slot.
 *
 * The whole series lives in one resource under one UID, so a single occurrence
 * cannot be deleted on its own — it is cancelled by adding its slot to EXDATE.
 * Any override previously written for that slot goes too, or it would linger as
 * an orphan the server still returns.
 */
export function removeOccurrence(raw: string, recurrenceId: string): string {
	const comp = new ICAL.Component(ICAL.parse(raw));
	const master = masterOf(comp);
	if (!master) throw new Error('The stored calendar resource contains no VEVENT.');
	const dtstart = master.getFirstProperty('dtstart');
	const tzid = dtstart?.getParameter('tzid') as string | undefined;

	const slot = findOccurrence(master, tzid, recurrenceId);
	if (!slot) {
		throw new Error(
			`No occurrence of this series starts at ${recurrenceId}. Use the "recurrenceId" value from a read operation.`,
		);
	}

	master.addProperty(dateLike('exdate', dtstart, slot, master));

	for (const override of comp.getAllSubcomponents('vevent')) {
		if (!override.hasProperty('recurrence-id')) continue;
		const rid = override.getFirstProperty('recurrence-id')?.getFirstValue();
		if (formatEventTime(rid, tzid) === recurrenceId) comp.removeSubcomponent(override);
	}

	bumpRevision(master);
	return `${comp.toString()}\r\n`;
}

/**
 * Change a single occurrence by writing a RECURRENCE-ID override beside the
 * master, or updating the override already there.
 *
 * A new override starts as a copy of the master so the occurrence keeps the
 * series' details, minus the recurrence properties themselves — an override
 * that carried the RRULE would define a second series.
 */
export function patchOccurrence(raw: string, recurrenceId: string, patch: PatchEventInput): string {
	const comp = new ICAL.Component(ICAL.parse(raw));
	const master = masterOf(comp);
	if (!master) throw new Error('The stored calendar resource contains no VEVENT.');
	const dtstart = master.getFirstProperty('dtstart');
	const tzid = dtstart?.getParameter('tzid') as string | undefined;

	let override = comp
		.getAllSubcomponents('vevent')
		.find(
			(v: any) =>
				v.hasProperty('recurrence-id') &&
				formatEventTime(v.getFirstProperty('recurrence-id')?.getFirstValue(), tzid) ===
					recurrenceId,
		);

	if (!override) {
		const slot = findOccurrence(master, tzid, recurrenceId);
		if (!slot) {
			throw new Error(
				`No occurrence of this series starts at ${recurrenceId}. Use the "recurrenceId" value from a read operation.`,
			);
		}
		override = new ICAL.Component(ICAL.parse(master.toString()));
		for (const name of ['rrule', 'rdate', 'exdate']) override.removeAllProperties(name);
		override.addProperty(dateLike('recurrence-id', dtstart, slot, override));

		// Start the override at the slot the rule generated, keeping the series'
		// duration, so a patch that only changes the title leaves the time alone.
		const details = new ICAL.Event(master).getOccurrenceDetails(slot);
		override.removeAllProperties('dtstart');
		override.removeAllProperties('dtend');
		override.addProperty(dateLike('dtstart', dtstart, details.startDate, override));
		if (!master.hasProperty('duration')) {
			const end = occurrenceEnd(master, details);
			if (end.zone === ICAL.Timezone.utcTimezone) override.addPropertyWithValue('dtend', end);
			else override.addProperty(dateLike('dtend', dtstart, end, override));
		}
		comp.addSubcomponent(override);
	}

	applyPatchFields(override, patch);
	bumpRevision(override);
	return `${comp.toString()}\r\n`;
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
		const comp = new ICAL.Component(ICAL.parse(raw));
		const vevents = comp.getAllSubcomponents('vevent');
		const master = vevents.find((v: any) => !v.hasProperty('recurrence-id'));
		const rule = master?.getFirstProperty('rrule')?.getFirstValue();
		return rule
			? String(rule)
			: master?.hasProperty('rdate') || vevents.some((v) => v.hasProperty('recurrence-id'))
				? 'recurring'
				: undefined;
	} catch {
		return undefined;
	}
}

/**
 * Whether an event overlaps the requested window.
 *
 * An all-day event covers its dates in the reader's zone. A CalDAV server compares
 * them in UTC, so in Berlin it also returns yesterday's event for "Today".
 */
export function eventInWindow(
	event: CalDavEvent,
	rangeStart: Date,
	rangeEnd: Date,
	localZone = 'UTC',
): boolean {
	const instant = (value?: string) => {
		const date = event.allDay ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value ?? '') : null;
		if (!date) return Date.parse(value ?? '');
		const [year, month, day] = date.slice(1).map(Number);
		return +wallClockToInstant({ year, month, day, hour: 0, minute: 0, second: 0 }, localZone);
	};
	const start = instant(event.start);
	// An event we cannot place is kept: dropping it would hide it entirely.
	if (!Number.isFinite(start)) return true;
	const parsedEnd = instant(event.end);
	// A zero-length event still occupies its start instant.
	const end = parsedEnd > start ? parsedEnd : start + 1;
	return end > rangeStart.getTime() && start < rangeEnd.getTime();
}

// Guard rails for pathological series (an RRULE with no UNTIL/COUNT over a wide
// window, or a corrupt rule that fails to advance).
const MAX_OCCURRENCES_PER_OBJECT = 1000;
const MAX_ITERATIONS_PER_OBJECT = 20000;

/**
 * Turn one calendar object into the event records that fall inside a window,
 * expanding recurrence rules into individual occurrences.
 *
 * A time-range REPORT returns the whole object — the master VEVENT plus any
 * RECURRENCE-ID overrides — not the matching occurrences. Reading only the
 * master, as this node did before, reported a weekly series at its original
 * 2020 start date and made "Get Next" skip it entirely.
 *
 * Without a range, recurrence is left alone and the master is returned as-is.
 */
export function expandCalendarObject(
	raw: string,
	url: string,
	etag?: string,
	rangeStart?: Date,
	rangeEnd?: Date,
	localZone?: string,
	strict = false,
): CalDavEvent[] {
	try {
		const comp = new ICAL.Component(ICAL.parse(raw));
		const vevents = comp.getAllSubcomponents('vevent');
		if (!vevents.length) {
			if (strict) throw new Error('Missing VEVENT');
			return [];
		}

		const inWindow = (event: CalDavEvent) =>
			!rangeStart || !rangeEnd || eventInWindow(event, rangeStart, rangeEnd, localZone);
		const masters = vevents.filter((v: any) => !v.hasProperty('recurrence-id'));
		const overrides = vevents.filter((v: any) => v.hasProperty('recurrence-id'));

		// An object can arrive holding only overrides when the server trims the
		// series to what matched. Report them as standalone events.
		if (!masters.length) {
			return overrides
				.map((v: any) => toCalDavEvent(v, url, etag, raw, undefined, localZone))
				.filter(inWindow);
		}

		const out: CalDavEvent[] = [];
		for (const master of masters) {
			const event = new ICAL.Event(master);
			if (!rangeStart || !rangeEnd || !event.isRecurring()) {
				const single = toCalDavEvent(master, url, etag, raw, undefined, localZone);
				if (inWindow(single)) out.push(single);
				continue;
			}
			for (const o of overrides) {
				if ((o.getFirstPropertyValue('uid') as string) === event.uid) {
					event.relateException(new ICAL.Event(o));
				}
			}

			const tzid = startTzid(master);
			// Compare date-only occurrences at midnight in the query zone, including on DST days.
			const inWindowZone = (t: any, zone?: string) =>
				t.isDate && localZone
					? wallClockToInstant(
							{ year: t.year, month: t.month, day: t.day, hour: 0, minute: 0, second: 0 },
							localZone,
						)
					: instantOf(t, zone);
			const emitted = new Set<string>();
			const iterator = event.iterator();
			let next: any;
			let iterations = 0;
			let collected = 0;
			while ((next = iterator.next())) {
				if (++iterations > MAX_ITERATIONS_PER_OBJECT) {
					if (strict) throw new Error('Recurrence iteration limit reached');
					break;
				}
				// EXDATE and overrides are applied by getOccurrenceDetails, so the
				// details — not the raw iterator time — decide the real slot.
				const details = event.getOccurrenceDetails(next);
				const actualZone = startTzid(details.item.component);
				const startsAt = inWindowZone(details.startDate, actualZone);
				if (startsAt >= rangeEnd) {
					// An exception can move a single date past the end without moving later slots.
					if (inWindowZone(next, tzid) >= rangeEnd) break;
					continue;
				}
				const endDate = occurrenceEnd(master, details);
				const endsAt = inWindowZone(endDate, endTzid(details.item.component));
				// Keep occurrences that overlap the window, matching how the server
				// selected the object in the first place.
				if (endsAt.getTime() <= rangeStart.getTime()) continue;
				const recurrenceId = formatEventTime(next, tzid);
				emitted.add(recurrenceId);
				out.push({
					...toCalDavEvent(
						details.item.component,
						url,
						etag,
						raw,
						{ start: details.startDate, end: endDate, tzid: actualZone },
						localZone,
					),
					recurrenceId,
				});
				if (++collected >= MAX_OCCURRENCES_PER_OBJECT) {
					if (strict) throw new Error('Recurrence output limit reached');
					break;
				}
			}
			// A later original slot may have moved into the requested window. The
			// regular iterator can already have passed the end before reaching it.
			for (const override of overrides) {
				if (override.getFirstPropertyValue('uid') !== event.uid) continue;
				const rid = override.getFirstPropertyValue('recurrence-id');
				const recurrenceId = formatEventTime(rid, tzid);
				if (emitted.has(recurrenceId) || inWindowZone(rid, tzid) < rangeEnd) continue;
				const actual = new ICAL.Event(override);
				const zone = startTzid(override);
				if (
					inWindowZone(actual.startDate, zone) < rangeEnd &&
					inWindowZone(actual.endDate, endTzid(override)) > rangeStart
				) {
					out.push({
						...toCalDavEvent(override, url, etag, raw, undefined, localZone),
						recurrenceId,
					});
				}
			}
		}
		return out;
	} catch (error) {
		if (strict) throw error;
		return [];
	}
}
