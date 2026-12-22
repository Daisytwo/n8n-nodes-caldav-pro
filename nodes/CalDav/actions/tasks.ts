import { ICAL } from '../vendor';
import { randomUUID } from 'crypto';
import type { IExecuteFunctions, IDataObject } from 'n8n-workflow';
import {
	absoluteUrl,
	davRequest,
	extractResponses,
	getFirstPropstat,
	ifMatchHeader,
	etagValue,
	bumpRevision,
	workflowDate,
	formatEventTime,
	resourceName,
} from '../GenericFunctions';
import { isCollectionUrl } from '../helpers/write';

function taskData(cal: ICAL.Component, url: string, etag?: string): IDataObject {
	const todo = cal.getFirstSubcomponent('vtodo');
	if (!todo) throw new Error('Expected VTODO');
	const due = todo.getFirstProperty('due');
	return {
		url,
		etag,
		uid: String(todo.getFirstPropertyValue('uid')),
		summary: String(todo.getFirstPropertyValue('summary') ?? ''),
		status: String(todo.getFirstPropertyValue('status') ?? 'NEEDS-ACTION'),
		due: due ? formatEventTime(due.getFirstValue(), due.getParameter('tzid') as string) : undefined,
	};
}
/** Replace the due date including its parameters. A TZID must not stay next to a UTC time. */
function setDue(task: ICAL.Component, value: string, zone: string) {
	const due = workflowDate(value, zone);
	if (!Number.isFinite(+due)) throw new Error('Invalid due date');
	// RFC 5545 wants the same kind of value as in DTSTART.
	const start = task.getFirstProperty('dtstart');
	const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value) && (!start || start.type === 'date');
	const property = new ICAL.Property('due');
	if (dateOnly) property.resetType('date');
	property.setValue(dateOnly ? ICAL.Time.fromDateString(value) : ICAL.Time.fromJSDate(due, true));
	task.removeAllProperties('due');
	task.addProperty(property);
}
export async function tasks(
	ctx: IExecuteFunctions,
	i: number,
	calendar: string,
	op: string,
): Promise<IDataObject[]> {
	const text = (key: string) => String(ctx.getNodeParameter(key, i, '')).trim();
	if (op === 'list') {
		const query =
			'<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VTODO"/></c:comp-filter></c:filter></c:calendar-query>';
		const response = await davRequest.call(ctx, 'REPORT', calendar, query, { Depth: '1' });
		const list: IDataObject[] = [];
		let skipped = 0;
		for (const row of extractResponses(response.body)) {
			const url = absoluteUrl(String(row.href ?? ''), calendar);
			try {
				const prop = getFirstPropstat(row)?.prop;
				const data = prop?.['calendar-data'];
				const raw = typeof data === 'string' ? data : data?.['#text'];
				if (!raw) throw new Error('Missing task data');
				list.push(taskData(new ICAL.Component(ICAL.parse(raw)), url, etagValue(prop.getetag)));
			} catch {
				// One unreadable task must not hide all the others.
				skipped++;
				ctx.logger?.warn?.('Skipping invalid task: ' + resourceName(url));
			}
		}
		if (skipped && !list.length) throw new Error('None of the tasks could be read');
		return list;
	}
	const create = op === 'createTask';
	const uid = randomUUID();
	// Resolve "..", so that the path checked here is the one that is requested.
	const url = create
		? calendar + uid + '.ics'
		: new URL(absoluteUrl(text('taskUrl'), calendar)).href;
	if (!url.startsWith(calendar) || isCollectionUrl(url, calendar))
		throw new Error('Choose a task in the selected calendar');
	const dry = ctx.getNodeParameter('dryRun', i, false) === true;
	const headers: Record<string, string> = { 'Content-Type': 'text/calendar; charset=utf-8' };
	let cal: ICAL.Component;
	if (create) {
		if (!text('taskTitle')) throw new Error('Task title required');
		cal = new ICAL.Component('vcalendar');
		cal.addPropertyWithValue('version', '2.0');
		cal.addPropertyWithValue('prodid', '-//Daisytwo//CalDAV Pro//EN');
		const t = new ICAL.Component('vtodo');
		t.addPropertyWithValue('uid', uid);
		t.addPropertyWithValue('status', 'NEEDS-ACTION');
		cal.addSubcomponent(t);
		headers['If-None-Match'] = '*';
	} else {
		const resp = await davRequest.call(ctx, 'GET', url);
		cal = new ICAL.Component(ICAL.parse(resp.body));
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
	if (op === 'deleteTask') {
		if (dry) return [{ ...taskData(cal, url), operation: op, dryRun: true, changesApplied: false }];
		await davRequest.call(ctx, 'DELETE', url, undefined, headers);
		return [{ url, deleted: true }];
	}
	if (op === 'complete') {
		task.updatePropertyWithValue('status', 'COMPLETED');
		task.updatePropertyWithValue('percent-complete', 100);
		task.updatePropertyWithValue('completed', ICAL.Time.fromJSDate(new Date(), true));
	} else if (create || op === 'edit') {
		if (text('taskTitle')) task.updatePropertyWithValue('summary', text('taskTitle'));
		if (text('due')) setDue(task, text('due'), ctx.getTimezone());
	} else throw new Error('Unknown task operation');
	bumpRevision(task);
	if (dry) return [{ ...taskData(cal, url), operation: op, dryRun: true, changesApplied: false }];
	const saved = await davRequest.call(ctx, 'PUT', url, cal.toString() + '\r\n', headers);
	return [taskData(cal, url, etagValue(saved.headers.etag))];
}
