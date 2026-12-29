import { randomUUID } from 'crypto';
import type { IExecuteFunctions, IDataObject } from 'n8n-workflow';
import { ICAL } from '../vendor';
import {
	absoluteUrl,
	bumpRevision,
	dateLike,
	davRequest,
	etagValue,
	extractResponses,
	formatEventTime,
	getFirstPropstat,
	ifMatchHeader,
	isCutOff,
	isInCalendar,
	openCalendar,
	parseWrittenDate,
	readCalendar,
	resourceName,
	SERVER_HREF,
	timeInZone,
	utcTime,
	wallClockInZone,
	wallClockToInstant,
	workflowDate,
} from '../GenericFunctions';
import { sameContent } from '../helpers/calendarObject';
import { httpStatus } from '../helpers/errors';
import { endFor, instantIn } from '../helpers/eventFields';
import { addTimezones } from '../helpers/vtimezone';
import { rethrowWriteError } from '../helpers/write';

type Component = InstanceType<typeof ICAL.Component>;

const TASK_QUERY =
	'<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VTODO"/></c:comp-filter></c:filter></c:calendar-query>';

function taskData(raw: string, zone: string, url: string, etag?: string): IDataObject {
	const todo = readCalendar(raw, zone).getFirstSubcomponent('vtodo');
	if (!todo) throw new Error('Expected VTODO');
	const text = (name: string) => String(todo.getFirstPropertyValue(name) ?? '');
	const time = (name: string) => todo.getFirstPropertyValue(name) as any;
	const start = time('dtstart');
	// Some apps store how long a task takes instead of when it is due.
	const due = time('due') ?? (start && todo.hasProperty('duration') ? endFor(todo, start) : null);
	return {
		url,
		etag,
		uid: text('uid'),
		summary: text('summary'),
		description: text('description') || undefined,
		status: text('status').toUpperCase() || 'NEEDS-ACTION',
		// 1 is the highest and 9 the lowest priority. 0 means none.
		priority: Number(text('priority')) || undefined,
		start: start ? formatEventTime(start) : undefined,
		due: due ? formatEventTime(due) : undefined,
		completed: time('completed') ? formatEventTime(time('completed')) : undefined,
	};
}

async function listTasks(
	ctx: IExecuteFunctions,
	calendar: string,
	status: string,
): Promise<IDataObject[]> {
	const response = await davRequest.call(ctx, 'REPORT', calendar, TASK_QUERY, { Depth: '1' });
	const list: IDataObject[] = [];
	let skipped = 0;
	for (const row of extractResponses(response.body)) {
		const url = absoluteUrl(String(row.href ?? ''), calendar, SERVER_HREF);
		try {
			const prop = getFirstPropstat(row)?.prop;
			const data = prop?.['calendar-data'];
			const raw = typeof data === 'string' ? data : data?.['#text'];
			if (!raw) throw new Error('Missing task data');
			list.push(taskData(raw, ctx.getTimezone(), url, etagValue(prop.getetag)));
		} catch {
			// One unreadable task must not hide all the others.
			skipped++;
			ctx.logger?.warn?.(
				(isCutOff(row)
					? 'The server returned only part of the tasks: '
					: 'Skipping invalid task: ') + resourceName(url),
			);
		}
	}
	if (skipped && !list.length) throw new Error('None of the tasks could be read');
	return list.filter((task) => {
		if (status === 'all') return true;
		return status === 'completed'
			? task.status === 'COMPLETED'
			: !['COMPLETED', 'CANCELLED'].includes(String(task.status));
	});
}

/** Whether two times of a task are the same moment. */
const sameMoment = (a: any, b: any, zone: string) =>
	!!a && !!b && instantIn(a, zone) === instantIn(b, zone);

/** Alarms for the very moment a task is due. An iPhone stores that moment as a fixed time. */
function alarmsWhenDue(task: Component, due: any, zone: string): Component[] {
	return task.getAllSubcomponents('valarm').filter((alarm) => {
		const trigger = alarm.getFirstPropertyValue('trigger');
		return trigger instanceof ICAL.Time && sameMoment(trigger, due, zone);
	});
}

/**
 * Set the due date. RFC 5545 ties it to the start: both are dates or both have
 * a time, both name a zone or neither, and it has to be later. For a whole day, all
 * apps let a task be due on the day it starts.
 *
 * Apple, Synology and Thunderbird store a reminder as a task that starts at the moment
 * it is due. That is one date in two places, so the start moves along.
 */
function setDue(task: Component, stored: Component | undefined, value: string, zone: string) {
	const written = parseWrittenDate(value);
	if (!written)
		throw new Error(
			`Invalid due date: ${value}. Expected something like "2027-03-25" or "2027-03-25T14:00:00+01:00".`,
		);
	const start = stored?.getFirstPropertyValue('dtstart') as any;
	const before = stored?.getFirstPropertyValue('due') as any;
	const reminder = sameMoment(start, before, zone);
	/** A day at the time at which the task has been due so far. */
	const sameTimeOn = ({ year, month, day }: { year: number; month: number; day: number }) => {
		const clock = wallClockInZone(new Date(instantIn(before, zone)), zone);
		return wallClockToInstant({ ...clock, year, month, day }, zone);
	};
	let due = workflowDate(value, zone);
	// The date field in the editor always adds a time, which is midnight for a whole day.
	const day = [written, wallClockInZone(due, zone)].find(
		({ hour, minute, second }) => !hour && !minute && !second,
	);
	const wholeDay = start
		? start.isDate && (!!day || !reminder)
		: !written.hasTime || (before?.isDate && !!day);
	if (wholeDay && !day)
		throw new Error('This task starts on a whole day, so Due must be a date without a time');
	if (!wholeDay && !written.hasTime && before) due = sameTimeOn(written);

	const own = task.getFirstProperty('dtstart');
	const floating =
		!!start &&
		!start.isDate &&
		!own?.getParameter('tzid') &&
		(own?.getFirstValue() as any)?.zone === ICAL.Timezone.localTimezone;
	const timeOf = (target: any) => {
		const time = timeInZone(due, target);
		if (floating) time.zone = ICAL.Timezone.localTimezone;
		return time;
	};
	const time = wholeDay
		? ICAL.Time.fromData({ year: day!.year, month: day!.month, day: day!.day, isDate: true })
		: timeOf(floating ? start.zone : ICAL.Timezone.utcTimezone);
	if (reminder) {
		const begin = wholeDay || start.isDate ? time.clone() : timeOf(start.zone);
		const property = dateLike('dtstart', own, begin, task);
		task.removeAllProperties('dtstart');
		task.addProperty(property);
	} else if (start) {
		const wait = (wholeDay ? instantIn(time, zone) : +due) - instantIn(start, zone);
		if (wait < 0) throw new Error('Due is before the start of this task');
		if (!wait && !wholeDay) throw new Error('Due must be later than the start of this task');
	}
	for (const alarm of alarmsWhenDue(task, before, zone))
		alarm.updatePropertyWithValue('trigger', utcTime(wholeDay ? sameTimeOn(day!) : due));
	// A task has either a due date or a duration.
	for (const name of ['due', 'duration']) task.removeAllProperties(name);
	const property = new ICAL.Property('due', task);
	property.setValue(time);
	task.addProperty(property);
}

function removeDue(task: Component, stored: Component | undefined, zone: string) {
	const due = stored?.getFirstPropertyValue('due');
	// "15 minutes before it is due" has no meaning any more.
	const alarms = task
		.getAllSubcomponents('valarm')
		.filter((alarm) =>
			/^end$/i.test(String(alarm.getFirstProperty('trigger')?.getParameter('related'))),
		);
	for (const alarm of [...alarms, ...alarmsWhenDue(task, due, zone)])
		task.removeSubcomponent(alarm);
	for (const name of ['due', 'duration']) task.removeAllProperties(name);
}

function editTask(
	ctx: IExecuteFunctions,
	i: number,
	task: Component,
	stored: Component | undefined,
) {
	const text = (key: string) => String(ctx.getNodeParameter(key, i, '') ?? '').trim();
	const extra = ctx.getNodeParameter('taskFields', i, {}) as IDataObject;
	if (text('taskTitle')) task.updatePropertyWithValue('summary', text('taskTitle'));
	if (extra.description !== undefined && extra.description !== null) {
		const description = String(extra.description);
		if (description) task.updatePropertyWithValue('description', description);
		else task.removeAllProperties('description');
	}
	if (extra.priority !== undefined && extra.priority !== null) {
		const priority = Number(extra.priority);
		if (!Number.isInteger(priority) || priority < 0 || priority > 9)
			throw new Error('Priority must be a number from 0 (none) or 1 (highest) to 9 (lowest)');
		if (priority) task.updatePropertyWithValue('priority', priority);
		else task.removeAllProperties('priority');
	}
	if (text('due') && extra.removeDue === true)
		throw new Error('Choose either Due or Remove Due Date');
	if (text('due')) setDue(task, stored, text('due'), ctx.getTimezone());
	if (extra.removeDue === true) removeDue(task, stored, ctx.getTimezone());
}

function newTask(uid: string): Component {
	const cal = new ICAL.Component('vcalendar');
	cal.addPropertyWithValue('version', '2.0');
	cal.addPropertyWithValue('prodid', '-//Daisytwo//CalDAV Pro//EN');
	const task = new ICAL.Component('vtodo');
	task.addPropertyWithValue('uid', uid);
	task.addPropertyWithValue('status', 'NEEDS-ACTION');
	cal.addSubcomponent(task);
	return cal;
}

export async function tasks(
	ctx: IExecuteFunctions,
	i: number,
	calendar: string,
	op: string,
): Promise<IDataObject[]> {
	const text = (key: string) => String(ctx.getNodeParameter(key, i, '') ?? '').trim();
	if (op === 'list') return listTasks(ctx, calendar, text('taskStatus') || 'all');
	if (!['createTask', 'edit', 'complete', 'deleteTask'].includes(op))
		throw new Error('Unknown task operation');
	const create = op === 'createTask';
	if (create ? !text('taskTitle') : !text('taskUrl'))
		throw new Error(`Task ${create ? 'Title' : 'URL'} is required`);
	const uid = randomUUID();
	// Resolve "..", so that the path checked here is the one that is requested.
	const url = create
		? calendar + uid + '.ics'
		: new URL(absoluteUrl(text('taskUrl'), calendar, 'Task URL')).href;
	if (!isInCalendar(url, calendar)) throw new Error('Choose a task in the selected calendar');
	const zone = ctx.getTimezone();
	const headers: Record<string, string> = { 'Content-Type': 'text/calendar; charset=utf-8' };
	const explain = (error: unknown): never => {
		if (httpStatus(error) === '404') throw new Error('Task was not found in this calendar.');
		if (httpStatus(error) === '412')
			throw new Error('Task was modified by someone else. Read it again before retrying.');
		return rethrowWriteError.call(ctx, error, i, calendar);
	};
	let cal: Component;
	let stored: string | undefined;
	if (create) {
		cal = newTask(uid);
		headers['If-None-Match'] = '*';
	} else {
		const resp = await davRequest
			.call(ctx, 'GET', url, undefined, { Accept: 'text/calendar' })
			.catch(explain);
		stored = resp.body;
		cal = openCalendar(stored);
		const tag = ifMatchHeader(resp.headers.etag);
		if (!tag) throw new Error('Task edits require a strong ETag');
		headers['If-Match'] = tag;
	}
	const task = cal.getFirstSubcomponent('vtodo');
	if (
		!task ||
		cal.getAllSubcomponents('vtodo').length !== 1 ||
		task.hasProperty('rrule') ||
		task.hasProperty('rdate') ||
		task.hasProperty('recurrence-id') ||
		cal.getFirstSubcomponent('vevent')
	)
		throw new Error('Expected one non-recurring task');
	const result = (raw: string, etag?: string) => taskData(raw, zone, url, etag);
	const dry = ctx.getNodeParameter('dryRun', i, false) === true;
	const preview = { operation: op, dryRun: true, changesApplied: false };
	if (op === 'deleteTask') {
		if (dry) return [{ ...result(stored!), ...preview }];
		await davRequest.call(ctx, 'DELETE', url, undefined, headers).catch(explain);
		return [{ url, deleted: true }];
	}
	if (op !== 'complete')
		editTask(
			ctx,
			i,
			task,
			stored === undefined ? undefined : readCalendar(stored, zone).getFirstSubcomponent('vtodo')!,
		);
	else if (String(task.getFirstPropertyValue('status')).toUpperCase() !== 'COMPLETED') {
		task.updatePropertyWithValue('status', 'COMPLETED');
		task.updatePropertyWithValue('percent-complete', 100);
		task.updatePropertyWithValue('completed', utcTime(new Date()));
	}
	const unchanged = stored !== undefined && sameContent(stored, cal.toString());
	if (!unchanged) bumpRevision(task);
	addTimezones(cal);
	const body = `${cal.toString()}\r\n`;
	if (dry) return [{ ...result(body), ...preview }];
	if (unchanged) return [{ ...result(stored!, etagValue(headers['If-Match'])), unchanged: true }];
	const saved = await davRequest.call(ctx, 'PUT', url, body, headers).catch(explain);
	return [result(body, etagValue(saved.headers.etag))];
}
