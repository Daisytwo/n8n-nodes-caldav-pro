import { ICAL } from '../vendor';
import { masterOf, formatEventTime, patchOccurrence, parseICalEvent } from '../GenericFunctions';

export function eventObject(raw: string) {
	const cal = new ICAL.Component(ICAL.parse(raw));
	const master = masterOf(cal);
	const uid = master?.getFirstPropertyValue('uid');
	if (
		cal.name !== 'vcalendar' ||
		!uid ||
		!master?.hasProperty('dtstart') ||
		cal.hasProperty('method') ||
		cal
			.getAllSubcomponents()
			.some(
				(v) =>
					v.name !== 'vtimezone' && (v.name !== 'vevent' || v.getFirstPropertyValue('uid') !== uid),
			) ||
		cal.getAllSubcomponents('vevent').filter((v) => !v.hasProperty('recurrence-id')).length !== 1
	)
		throw new Error('Expected one VEVENT or series with one UID and no scheduling METHOD.');
	return { cal, master, uid: String(uid) };
}
function instance(cal: ICAL.Component, master: any, slot: string) {
	if (!slot) return master;
	const tz = master.getFirstProperty('dtstart')?.getParameter('tzid');
	const match = cal
		.getAllSubcomponents('vevent')
		.find(
			(v) =>
				v.hasProperty('recurrence-id') &&
				formatEventTime(v.getFirstPropertyValue('recurrence-id'), tz) === slot,
		);
	if (!match) throw new Error('No matching occurrence');
	return match;
}
export function eventRecord(
	raw: string,
	url: string,
	etag: string | undefined,
	zone: string,
	slot = '',
) {
	if (slot) {
		const { cal, master } = eventObject(raw);
		const selected = instance(cal, master, slot);
		for (const e of cal.getAllSubcomponents('vevent'))
			if (e !== selected) cal.removeSubcomponent(e);
		raw = cal.toString();
	}
	const event = parseICalEvent(raw, url, etag, zone);
	if (!event?.uid) throw new Error('Could not read the event UID');
	const { raw: source, ...rest } = event;
	return { ...rest, ...(slot ? { recurrenceId: slot } : {}) };
}
export function copyCalendar(raw: string, uid: string, slot = '') {
	const { cal, master } = eventObject(slot ? patchOccurrence(raw, slot, {}) : raw);
	const selected = instance(cal, master, slot);
	for (const e of cal.getAllSubcomponents('vevent')) {
		if (slot && e !== selected) {
			cal.removeSubcomponent(e);
			continue;
		}
		if (slot)
			for (const key of ['recurrence-id', 'rrule', 'rdate', 'exdate']) e.removeAllProperties(key);
		e.updatePropertyWithValue('uid', uid);
		e.updatePropertyWithValue('sequence', 0);
		e.updatePropertyWithValue('dtstamp', ICAL.Time.fromJSDate(new Date(), true));
	}
	return cal.toString() + '\r\n';
}
export function addAttachments(raw: string, urls: string, slot: string) {
	const { cal, master } = eventObject(raw);
	const e = instance(cal, master, slot);
	e.removeAllProperties('attach');
	for (const line of urls
		.split(/\r?\n/)
		.map((x) => x.trim())
		.filter(Boolean)) {
		const url = new URL(line);
		if (url.protocol !== 'https:' || url.username || url.password)
			throw new Error('Attachment URLs must be HTTPS without credentials');
		e.addPropertyWithValue('attach', url.href);
	}
	return cal.toString() + '\r\n';
}
export function respond(raw: string, address: string, status: string) {
	const { cal, master } = eventObject(raw);
	const email = address.trim().toLowerCase();
	const matches = master
		.getAllProperties('attendee')
		.filter((p: ICAL.Property) => String(p.getFirstValue()).toLowerCase() === 'mailto:' + email);
	if (!email || matches.length !== 1 || !master.hasProperty('organizer'))
		throw new Error('Expected an organizer and exactly one matching attendee');
	if (!['ACCEPTED', 'DECLINED', 'TENTATIVE'].includes(status)) throw new Error('Invalid response');
	matches[0].setParameter('partstat', status);
	matches[0].setParameter('rsvp', 'FALSE');
	master.updatePropertyWithValue('dtstamp', ICAL.Time.fromJSDate(new Date(), true));
	return cal.toString() + '\r\n';
}
