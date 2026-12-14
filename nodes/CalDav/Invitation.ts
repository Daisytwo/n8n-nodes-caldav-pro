import { createHash } from 'node:crypto';
import ICAL from 'ical.js';
import { instantOf, wallClockToInstant } from './GenericFunctions';

type Component = InstanceType<typeof ICAL.Component>;
type Time = InstanceType<typeof ICAL.Time>;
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

function instant(t: Time, tz?: string, fallback?: string) {
	const floating = !t.isDate && t.zone.tzid === 'floating';
	if (tz && floating) {
		try {
			new Intl.DateTimeFormat('en', { timeZone: tz });
		} catch {
			throw new Error('Unresolved invitation time zone');
		}
	}
	const result = instantOf(t, tz || (floating ? fallback : undefined));
	if (!Number.isFinite(result.getTime())) throw new Error('Invalid calendar time');
	return result;
}
function slot(e: Component, fallback: string) {
	const value = e.getFirstPropertyValue('recurrence-id') as Time | undefined;
	if (!value) return '';
	if (e.getFirstProperty('recurrence-id')?.getParameter('range'))
		throw new Error('Range exceptions require manual review');
	return instant(value, zone(e, 'recurrence-id'), fallback).toISOString();
}
function parse(raw: string) {
	const root = new ICAL.Component(ICAL.parse(raw.replace(/^\uFEFF/, '')));
	if (root.name !== 'vcalendar') throw new Error('Expected VCALENDAR');
	return root;
}
export function readInvitation(raw: string, fallback: string) {
	if (!raw || Buffer.byteLength(raw) > 2 * 1024 * 1024)
		throw new Error('Expected invitation ICS up to 2 MiB');
	const root = parse(raw);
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
		const id = slot(e, fallback);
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
function findSlot(master: Component, id: string, fallback: string) {
	const it = new ICAL.Event(master).iterator();
	for (let i = 0; i < 20000; i++) {
		const t = it.next();
		if (!t) break;
		const key = instant(t, zone(master, 'dtstart'), fallback).toISOString();
		if (key === id) return t;
		if (key > id) break;
	}
	throw new Error('Occurrence is not part of this series');
}
export function decide(inv: Invitation, stored?: string): Decision {
	const { master: incoming, organizer, uid, fallback } = inv;
	const base = stored ? parse(stored) : new ICAL.Component('vcalendar');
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
	for (const e of inv.events) {
		if (e === incoming) continue;
		if (!isSeries(master)) return skip('missingSeries');
		const id = slot(e, fallback);
		const old = originals.find((o) => slot(o, fallback) === id);
		const exclusion = master
			.getAllProperties('exdate')
			.find((p) =>
				p
					.getValues()
					.some(
						(t) =>
							instant(t, p.getParameter('tzid') as string | undefined, fallback).toISOString() ===
							id,
					),
			);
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
		const t = findSlot(master, id, fallback);
		if (old) base.removeSubcomponent(old);
		if (cancel) {
			const ex = new ICAL.Property('exdate');
			if (t.isDate) ex.resetType('date');
			ex.setValue(t);
			const tz = zone(master, 'dtstart');
			if (tz) ex.setParameter('tzid', tz);
			ex.setParameter(cancellationVersion, String(sequence(e)));
			master.addProperty(ex);
			removed++;
		} else {
			const copy = localCopy(e, organizer, old);
			const rid = copy.getFirstProperty('recurrence-id')!;
			rid.setValue(t);
			rid.removeParameter('tzid');
			const tz = zone(master, 'dtstart');
			if (tz) rid.setParameter('tzid', tz);
			base.addSubcomponent(copy);
		}
		changed = true;
	}
	if (!changed) return skip('alreadyCurrent');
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
function at(time: Time, tz: string | undefined, fallback: string) {
	return (
		time.isDate
			? wallClockToInstant(
					{ year: time.year, month: time.month, day: time.day, hour: 0, minute: 0, second: 0 },
					fallback,
				)
			: instant(time, tz, fallback)
	).getTime();
}
export function eventDetails(raw: string) {
	const root = parse(raw);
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
// Enumerate overrides separately: moving a slot can put it inside the window
// even when its original recurrence ID is outside it.
export function busyWindows(
	raw: string,
	fallback: string,
	range: Window,
	only?: Set<string>,
): Window[] {
	const events = parse(raw).getAllSubcomponents('vevent');
	if (!events.length) throw new Error('Empty calendar resource');
	const overrides = new Set(
		events.filter((e) => e.hasProperty('recurrence-id')).map((e) => slot(e, fallback)),
	);
	const result: Window[] = [];
	for (const e of events) {
		if (cancelled(e)) continue;
		const id = slot(e, fallback);
		if (only && (!id || !only.has(id))) continue;
		verifyRule(e);
		if (!e.hasProperty('dtstart')) throw new Error('Event has no start time');
		const ev = new ICAL.Event(e);
		const tz = zone(e, 'dtstart');
		const add = (start: Time, end: Time) => {
			const a = at(start, tz, fallback);
			const b = at(end, e.hasProperty('dtend') ? zone(e, 'dtend') : tz, fallback);
			if (b < a) throw new Error('Event ends before its start');
			if (text(e, 'transp').toUpperCase() === 'TRANSPARENT') return;
			if (b > a && a < range.end && b > range.start) result.push({ start: a, end: b });
			if (result.length > 2000) throw new Error('Too many slots for automatic conflict checking');
		};
		if (!ev.isRecurring()) {
			add(ev.startDate, ev.endDate);
			continue;
		}
		const iterator = ev.iterator();
		for (let i = 0; ; i++) {
			const next = iterator.next();
			if (!next || at(next, tz, fallback) >= range.end) break;
			if (i >= 20000) throw new Error('The recurrence check exceeded its limit');
			if (overrides.has(instant(next, tz, fallback).toISOString())) continue;
			const end = next.clone();
			end.addDuration(ev.duration);
			add(next, end);
		}
	}
	return result.sort((a, b) => a.start - b.start);
}

export function previewWindows(inv: Invitation, change: Decision) {
	if (!change.body || change.action === 'cancelOccurrence') return { windows: [] };
	const occurrenceOnly = !inv.master;
	const e = inv.master ?? inv.events.find((v) => v.hasProperty('dtstart'));
	if (!e) return { windows: [] };
	const first = at(new ICAL.Event(e).startDate, zone(e, 'dtstart'), inv.fallback);
	const start =
		change.series && !occurrenceOnly ? Math.max(first, Math.floor(Date.now() / day) * day) : first;
	const range = occurrenceOnly
		? { start: -Infinity, end: Infinity }
		: { start, end: start + 366 * day };
	const windows = busyWindows(
		change.body,
		inv.fallback,
		range,
		occurrenceOnly ? new Set(inv.events.map((v) => slot(v, inv.fallback))) : undefined,
	);
	return {
		windows,
		checkedUntil: change.series && !occurrenceOnly ? new Date(range.end).toISOString() : undefined,
	};
}
