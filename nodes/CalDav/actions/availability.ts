import type { IExecuteFunctions, IDataObject } from 'n8n-workflow';
import { localDateString } from '../GenericFunctions';
import { integer, query } from '../transport/query';
import { dayAt, dayMs, localIso } from '../helpers/window';

function minute(s: string) {
	if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s) && s !== '24:00')
		throw new Error('Working hours must be HH:mm');
	return +s.slice(0, 2) * 60 + +s.slice(3);
}
export async function availability(
	ctx: IExecuteFunctions,
	i: number,
	server: string,
	user: string,
	operation: string,
): Promise<IDataObject> {
	const p = (name: string, fallback: unknown) => ctx.getNodeParameter(name, i, fallback);
	const { events, meta, rangeStart, rangeEnd, before, after, zone } = await query(
		ctx,
		i,
		server,
		user,
		operation,
		true,
	);
	const lo = +rangeStart,
		hi = +rangeEnd;
	const stamp = (t: string, allDay?: boolean) => (allDay ? +dayAt(t, zone) : Date.parse(t));
	const format = (a: number, b: number) => ({
		start: new Date(a).toISOString(),
		end: new Date(b).toISOString(),
		startLocal: localIso(a, zone),
		endLocal: localIso(b, zone),
	});
	const include = p('includeAllDay', true),
		ignore = p('ignoreTransparent', true);
	const busy = events
		.filter(
			(e) =>
				e.status?.toUpperCase() !== 'CANCELLED' &&
				(include || !e.allDay) &&
				(!ignore || e.transparency?.toUpperCase() !== 'TRANSPARENT'),
		)
		.map((e) => {
			const a = stamp(e.start!, e.allDay),
				b = stamp(e.end!, e.allDay);
			if (!Number.isFinite(a + b) || b < a) throw new Error('Cannot determine event duration');
			return {
				a: a - before * 60000,
				b: b + after * 60000,
				event: {
					uid: e.uid,
					recurrenceId: e.recurrenceId,
					summary: e.summary,
					calendar: e.calendarName || e.calendarUrl,
					...format(a, b),
				},
			};
		})
		.filter((x) => x.a < hi && x.b > lo && x.b > x.a)
		.sort((a, b) => a.a - b.a);
	const base = { ...meta, timezone: zone, ...format(lo, hi) };
	if (operation === 'check' || operation === 'conflicts')
		return {
			...base,
			available: meta.complete ? !busy.length : null,
			conflictCount: busy.length,
			conflicts: busy.map((x) => x.event),
		};
	const merged: { a: number; b: number }[] = [];
	for (const { a, b } of busy) {
		const last = merged.at(-1);
		if (last && a <= last.b) last.b = Math.max(last.b, Math.min(b, hi));
		else merged.push({ a: Math.max(a, lo), b: Math.min(b, hi) });
	}
	if (operation === 'busy') return { ...base, busy: merged.map(({ a, b }) => format(a, b)) };
	if (operation !== 'slots') throw new Error('Unknown availability operation');
	if (!meta.complete) return { ...base, slots: [], available: null };
	const from = minute(String(p('workStart', '08:00'))),
		to = minute(String(p('workEnd', '17:00')));
	if (from >= to) throw new Error('Working hours must end after they start');
	if (hi - lo > 367 * dayMs) throw new Error('Search at most one year at a time');
	const duration = integer(p('duration', 60), 'Duration', 1) * 60000;
	const step = integer(p('interval', 15), 'Slot Interval', 1) * 60000;
	const limit = integer(p('maxResults', 3), 'Max Results', 1, 1000);
	const days = p('workDays', ['1', '2', '3', '4', '5']) as string[];
	if (!Array.isArray(days) || !days.length) throw new Error('Select at least one working day');
	const holidays = new Set(
		String(p('holidays', ''))
			.split(/[,\s]+/)
			.filter(Boolean),
	);
	for (const day of holidays)
		if (
			!/^\d{4}-\d{2}-\d{2}$/.test(day) ||
			!Number.isFinite(Date.parse(day)) ||
			new Date(day).toISOString().slice(0, 10) !== day
		)
			throw new Error('Expected holiday dates as YYYY-MM-DD');
	const slots: IDataObject[] = [];
	let pos = 0;
	for (
		let d = Date.parse(localDateString(rangeStart, zone));
		d <= Date.parse(localDateString(rangeEnd, zone)) && slots.length < limit;
		d += dayMs
	) {
		const day = new Date(d),
			date = day.toISOString().slice(0, 10);
		if (!days.includes(String(day.getUTCDay())) || holidays.has(date)) continue;
		const stop = Math.min(+dayAt(date, zone, to), hi);
		for (
			let t = +dayAt(date, zone, from);
			t + duration <= stop && slots.length < limit;
			t += step
		) {
			if (t < lo || t < Date.now()) continue;
			while (pos < merged.length && merged[pos].b <= t) pos++;
			if (!merged[pos] || merged[pos].a >= t + duration) slots.push(format(t, t + duration));
		}
	}
	return { ...base, slots, available: slots.length > 0 };
}
