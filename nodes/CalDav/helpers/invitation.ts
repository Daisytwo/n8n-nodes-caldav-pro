import { createHash } from 'node:crypto';
import { ICAL } from '../vendor';
import { instantIn } from './eventFields';
import { dateLike, occurrencesIn, slotFinder } from './recurrence';
import { DATE_PROPERTIES, instantOf, isKnownZone, openCalendar, readCalendar } from './timezone';
import { addTimezones } from './vtimezone';

type Component = InstanceType<typeof ICAL.Component>;
export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const owner = 'x-n8n-invitation-organizer';
const cancellationVersion = 'x-n8n-sequence';
const text = (e: Component, key: string) => String(e.getFirstPropertyValue(key) ?? '');
const isSeries = (e: Component) => e.hasProperty('rrule') || e.hasProperty('rdate');
const cancelled = (e: Component) => text(e, 'status').toUpperCase() === 'CANCELLED';
const sequence = (e: Component) => {
	const value = Number(e.getFirstPropertyValue('sequence') ?? 0);
	if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid invitation sequence');
	return value;
};
const zone = (e: Component, key: string) =>
	e.getFirstProperty(key)?.getParameter('tzid') as string | undefined;

const slotId = (time: any) => instantOf(time).toISOString();
function slot(e: Component) {
	const property = e.getFirstProperty('recurrence-id');
	if (!property) return '';
	if (property.getParameter('range')) throw new Error('Range exceptions require manual review');
	return slotId(property.getFirstValue());
}
/** Parse with all times resolved. A zone that nobody can explain needs a person to look at it. */
function parse(raw: string, fallback: string) {
	const defined = new Set(
		openCalendar(raw)
			.getAllSubcomponents('vtimezone')
			.map((definition) => definition.getFirstPropertyValue('tzid')),
	);
	const root = readCalendar(raw, fallback);
	if (root.name !== 'vcalendar') throw new Error('Expected VCALENDAR');
	for (const event of root.getAllSubcomponents('vevent'))
		for (const property of DATE_PROPERTIES.flatMap((name) => event.getAllProperties(name))) {
			const tzid = property.getParameter('tzid') as string | undefined;
			if (tzid && !defined.has(tzid) && !isKnownZone(tzid))
				throw new Error('Unresolved invitation time zone');
			for (const value of property.getValues() as any[])
				if (!Number.isFinite(+instantOf(value?.start ?? value)))
					throw new Error('Invalid calendar time');
		}
	return root;
}
export function readInvitation(raw: string, fallback: string) {
	if (!raw || Buffer.byteLength(raw) > 2 * 1024 * 1024)
		throw new Error('Expected invitation ICS up to 2 MiB');
	const root = parse(raw, fallback);
	const method = text(root, 'method').toUpperCase();
	if (
		root.getAllProperties('method').length !== 1 ||
		!['REQUEST', 'PUBLISH', 'CANCEL'].includes(method)
	)
		throw new Error('Expected REQUEST, PUBLISH or CANCEL');
	const events = root.getAllSubcomponents('vevent');
	if (!events.length || events.length > 250) throw new Error('Expected 1 to 250 event components');
	const uid = text(events[0], 'uid');
	const organizer = text(events[0], 'organizer').trim().toLowerCase();
	if (!uid.trim() || uid.length > 1024 || /[\x00-\x1f]/.test(uid))
		throw new Error('Invalid invitation UID');
	if (!/^mailto:[^\s@]+@[^\s@]+$/.test(organizer))
		throw new Error('A calendar organizer email address is required');
	const slots = new Set<string>();
	for (const e of events) {
		const id = slot(e);
		if (
			text(e, 'uid') !== uid ||
			e.getAllProperties('uid').length !== 1 ||
			text(e, 'organizer').trim().toLowerCase() !== organizer ||
			e.getAllProperties('organizer').length !== 1 ||
			slots.has(id)
		)
			throw new Error('Ambiguous UID, organizer or recurrence ID');
		for (const key of [
			'dtstart',
			'dtend',
			'duration',
			'recurrence-id',
			'sequence',
			'dtstamp',
			'status',
		]) {
			if (e.getAllProperties(key).length > 1)
				throw new Error('Ambiguous invitation property ' + key);
		}
		if (e.hasProperty('dtend') && e.hasProperty('duration'))
			throw new Error('Choose DTEND or DURATION');
		if (
			e.hasProperty('dtstart') &&
			e.hasProperty('dtend') &&
			e.getFirstProperty('dtstart')?.type !== e.getFirstProperty('dtend')?.type
		)
			throw new Error('Mixed date types');
		slots.add(id);
		sequence(e);
		if (method !== 'CANCEL' && !cancelled(e) && !e.hasProperty('dtstart'))
			throw new Error('Missing DTSTART');
		if (id && isSeries(e)) throw new Error('An override cannot start another series');
	}
	const master = events.find((e) => !e.hasProperty('recurrence-id'));
	const remove = !!master && (method === 'CANCEL' || cancelled(master));
	if (remove && events.length > 1)
		throw new Error('A full cancellation must be a single master event');
	return { root, method, events, master, uid, organizer, remove, fallback };
}
export type Invitation = ReturnType<typeof readInvitation>;

// A local calendar copy never invites attendees or imports executable alarms.
function localCopy(source: Component, organizer: string, previous?: Component) {
	const copy = new ICAL.Component('vevent');
	for (const key of [
		'uid',
		'dtstart',
		'dtend',
		'duration',
		'summary',
		'location',
		'description',
		'sequence',
		'dtstamp',
		'recurrence-id',
		'rrule',
		'exdate',
		'rdate',
		'status',
		'transp',
		'class',
	]) {
		for (const p of source.getAllProperties(key))
			copy.addProperty(new ICAL.Property(structuredClone(p.toJSON())));
	}
	if (!copy.hasProperty('dtstamp'))
		copy.addPropertyWithValue('dtstamp', ICAL.Time.now().convertToZone(ICAL.Timezone.utcTimezone));
	copy.addPropertyWithValue(owner, organizer);
	for (const alarm of previous?.getAllSubcomponents('valarm') ?? [])
		copy.addSubcomponent(new ICAL.Component(structuredClone(alarm.toJSON())));
	return copy;
}

export type Decision = {
	action: 'create' | 'update' | 'delete' | 'updateOccurrence' | 'cancelOccurrence' | 'skip';
	reason?: string;
	body?: string;
	series?: boolean;
	summary?: string;
	version?: number;
};
const skip = (reason: string): Decision => ({ action: 'skip', reason });
// A higher sequence always wins. A mail client can also resend a corrected
// invitation at the same sequence with a later DTSTAMP.
function newer(a: Component, b: Component) {
	const stampA = text(a, 'dtstamp'),
		stampB = text(b, 'dtstamp');
	return (
		sequence(a) > sequence(b) ||
		(sequence(a) === sequence(b) && !!stampA && !!stampB && stampA > stampB)
	);
}
function verifyRule(master: Component) {
	const rule = master.getFirstPropertyValue('rrule') as InstanceType<typeof ICAL.Recur> | null;
	if (
		master.getAllProperties('rrule').length > 1 ||
		master.hasProperty('exrule') ||
		(rule &&
			(!['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'].includes(rule.freq) ||
				rule.interval < 1 ||
				rule.parts.BYSECOND ||
				rule.parts.BYMINUTE ||
				rule.parts.BYHOUR))
	)
		throw new Error('Unsupported recurrence frequency. Review the series manually.');
}
export function decide(inv: Invitation, stored?: string): Decision {
	const { master: incoming, organizer, uid, fallback } = inv;
	const base = stored ? parse(stored, fallback) : new ICAL.Component('vcalendar');
	const originals = base.getAllSubcomponents('vevent');
	let master = originals.find((e) => !e.hasProperty('recurrence-id'));
	if (
		stored &&
		(!master ||
			originals.some(
				(e) =>
					text(e, 'uid') !== uid ||
					text(e, owner) !== organizer ||
					e.hasProperty('organizer') ||
					e.hasProperty('attendee'),
			) ||
			originals.filter((e) => !e.hasProperty('recurrence-id')).length !== 1)
	)
		return skip('unmanagedOrDifferentOrganizer');
	if (!master && !incoming) return skip('missingSeries');
	if (!master && inv.remove) return skip('alreadyAbsent');
	if (!stored) {
		base.addPropertyWithValue('version', '2.0');
		base.addPropertyWithValue('prodid', '-//n8n CalDAV Pro//Invitation//EN');
	}
	const incomingVersion = Math.max(...inv.events.map(sequence));
	const label =
		text(incoming || inv.events[0], 'summary') || (master && text(master, 'summary')) || uid;
	const meta = { summary: label, version: incomingVersion };
	if (master && incoming) {
		const last = sequence(master);
		if (sequence(incoming) < last) return skip('stale');
		if (inv.remove) {
			if (
				originals.some((e) => sequence(e) > sequence(incoming)) ||
				master
					.getAllProperties('exdate')
					.some((p) => Number(p.getParameter(cancellationVersion)) > sequence(incoming))
			)
				return skip('stale');
			return { action: 'delete', series: isSeries(master), ...meta };
		}
		if (isSeries(master) !== isSeries(incoming)) return skip('seriesShapeChanged');
	}
	let changed = false;
	if (incoming && (!master || newer(incoming, master))) {
		if (
			master &&
			isSeries(master) &&
			(originals.length > 1 ||
				master.getAllProperties('exdate').some((p) => p.getParameter(cancellationVersion))) &&
			(text(incoming, 'rrule') !== text(master, 'rrule') ||
				text(incoming, 'dtstart') !== text(master, 'dtstart'))
		)
			return skip('seriesWithDetachedOverrides');
		const next = localCopy(incoming, organizer, master);
		if (master) {
			for (const p of master.getAllProperties('exdate'))
				if (p.getParameter(cancellationVersion))
					next.addProperty(new ICAL.Property(structuredClone(p.toJSON())));
			base.removeSubcomponent(master);
		}
		master = next;
		base.addSubcomponent(master);
		changed = true;
	}
	if (!master) return skip('missingSeries');
	verifyRule(master);
	for (const tz of inv.root.getAllSubcomponents('vtimezone')) {
		if (!base.getAllSubcomponents('vtimezone').some((z) => text(z, 'tzid') === text(tz, 'tzid')))
			base.addSubcomponent(new ICAL.Component(structuredClone(tz.toJSON())));
	}
	let removed = 0;
	let find: ReturnType<typeof slotFinder> | undefined;
	for (const e of inv.events) {
		if (e === incoming) continue;
		if (!isSeries(master)) return skip('missingSeries');
		const id = slot(e);
		const old = originals.find((o) => slot(o) === id);
		const exclusion = master
			.getAllProperties('exdate')
			.find((p) => p.getValues().some((t) => slotId(t) === id));
		const cancel = inv.method === 'CANCEL' || cancelled(e);
		if (sequence(e) < sequence(master) || (old && sequence(e) < sequence(old)))
			return skip('stale');
		if (exclusion) {
			const rev = exclusion.getParameter(cancellationVersion);
			if (cancel && rev && sequence(e) > Number(rev)) {
				exclusion.setParameter(cancellationVersion, String(sequence(e)));
				changed = true;
				removed++;
			}
			if (cancel || !rev || sequence(e) <= Number(rev) || exclusion.getValues().length !== 1)
				continue;
			master.removeProperty(exclusion);
		}
		if (old && !cancel && !newer(e, old)) continue;
		// The series itself stays the same for all changes in one invitation.
		find ??= slotFinder(`${base.toString()}\r\n`, fallback);
		const t = find(Date.parse(id));
		if (!t) throw new Error('Occurrence is not part of this series');
		if (old) base.removeSubcomponent(old);
		if (cancel) {
			const ex = dateLike('exdate', master.getFirstProperty('dtstart'), t, master);
			ex.setParameter(cancellationVersion, String(sequence(e)));
			master.addProperty(ex);
			removed++;
		} else {
			const copy = localCopy(e, organizer, old);
			copy.removeAllProperties('recurrence-id');
			copy.addProperty(dateLike('recurrence-id', master.getFirstProperty('dtstart'), t, copy));
			base.addSubcomponent(copy);
		}
		changed = true;
	}
	if (!changed) return skip('alreadyCurrent');
	addTimezones(base);
	const action = !stored
		? 'create'
		: incoming
			? 'update'
			: removed === inv.events.length
				? 'cancelOccurrence'
				: 'updateOccurrence';
	return { action, body: base.toString() + '\r\n', series: isSeries(master), ...meta };
}

export type Window = { start: number; end: number };
export const day = 86400000;
export function eventDetails(raw: string) {
	const root = openCalendar(raw);
	const events = root.getAllSubcomponents('vevent');
	const e = events.find((v) => !v.hasProperty('recurrence-id')) ?? events[0];
	if (!e || !text(e, 'uid') || events.some((v) => text(v, 'uid') !== text(e, 'uid')))
		throw new Error('Expected one calendar resource per UID');
	return {
		uid: text(e, 'uid'),
		summary: text(e, 'summary'),
		start: text(e, 'dtstart'),
		end: text(e, 'dtend'),
		timezone: zone(e, 'dtstart') || '',
		rule: text(e, 'rrule'),
	};
}
/** The times an event occupies. With `only`, just these changed dates of a series. */
export function busyWindows(
	raw: string,
	fallback: string,
	range: Window,
	only?: Set<string>,
): Window[] {
	const calendar = parse(raw, fallback);
	const events = calendar.getAllSubcomponents('vevent');
	if (!events.length) throw new Error('Empty calendar resource');
	for (const e of events) {
		if (!e.hasProperty('recurrence-id') && (only || cancelled(e))) {
			calendar.removeSubcomponent(e);
			continue;
		}
		if (cancelled(e)) continue;
		verifyRule(e);
		if (!e.hasProperty('dtstart')) throw new Error('Event has no start time');
	}
	const { occurrences, truncated } = occurrencesIn(calendar, range.start, range.end, fallback);
	const result: Window[] = [];
	for (const { component, start: first, end: last, slot: original } of occurrences) {
		if (cancelled(component) || (only && !only.has(slotId(original)))) continue;
		const start = instantIn(first, fallback);
		const end = instantIn(last, fallback);
		if (end < start) throw new Error('Event ends before its start');
		if (text(component, 'transp').toUpperCase() === 'TRANSPARENT') continue;
		if (end > start) result.push({ start, end });
	}
	if (truncated || result.length > 2000)
		throw new Error('Too many slots for automatic conflict checking');
	return result.sort((a, b) => a.start - b.start);
}

export function previewWindows(inv: Invitation, change: Decision) {
	if (!change.body || change.action === 'cancelOccurrence') return { windows: [] };
	const occurrenceOnly = !inv.master;
	const e = inv.master ?? inv.events.find((v) => v.hasProperty('dtstart'));
	if (!e) return { windows: [] };
	const first = instantIn(e.getFirstPropertyValue('dtstart'), inv.fallback);
	const start =
		change.series && !occurrenceOnly ? Math.max(first, Math.floor(Date.now() / day) * day) : first;
	const range = occurrenceOnly
		? { start: -Infinity, end: Infinity }
		: { start, end: start + 366 * day };
	const windows = busyWindows(
		change.body,
		inv.fallback,
		range,
		occurrenceOnly ? new Set(inv.events.map(slot)) : undefined,
	);
	return {
		windows,
		checkedUntil: change.series && !occurrenceOnly ? new Date(range.end).toISOString() : undefined,
	};
}
