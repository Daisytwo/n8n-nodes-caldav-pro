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
} from '../GenericFunctions';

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
		return extractResponses(response.body).map((row) => {
			const prop = getFirstPropstat(row)?.prop;
			const raw = prop?.['calendar-data'];
			return taskData(
				new ICAL.Component(ICAL.parse(typeof raw === 'string' ? raw : raw['#text'])),
				absoluteUrl(row.href, calendar),
				etagValue(prop.getetag),
			);
		});
	}
	const create = op === 'createTask';
	const uid = randomUUID();
	const url = create ? calendar + uid + '.ics' : absoluteUrl(text('taskUrl'), calendar);
	if (!url.startsWith(calendar) || url === calendar)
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
		if (text('due')) {
			const due = workflowDate(text('due'), ctx.getTimezone());
			if (!Number.isFinite(+due)) throw new Error('Invalid due date');
			task.updatePropertyWithValue('due', ICAL.Time.fromJSDate(due, true));
		}
	} else throw new Error('Unknown task operation');
	bumpRevision(task);
	if (dry) return [{ ...taskData(cal, url), operation: op, dryRun: true, changesApplied: false }];
	const saved = await davRequest.call(ctx, 'PUT', url, cal.toString() + '\r\n', headers);
	return [taskData(cal, url, etagValue(saved.headers.etag))];
}
