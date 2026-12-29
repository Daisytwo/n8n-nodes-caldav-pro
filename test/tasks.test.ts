import { describe, expect, it } from 'vitest';
import { calDavServer, calendarFile, home, work, type ServerOptions } from './server';
import { unfold } from './helpers';

const file = work + 't.ics';
const todo = (...lines: string[]) =>
	calendarFile(
		['BEGIN:VTODO', 'UID:t', 'DTSTAMP:20260101T000000Z', 'SUMMARY:Pay', ...lines, 'END:VTODO'].join(
			'\r\n',
		),
	);
const open = (ics: string, options: ServerOptions = {}) =>
	calDavServer({ files: { [file]: ics }, ...options });
const task = { resource: 'task', taskUrl: file };
const edit = (dav: ReturnType<typeof open>, fields: Record<string, unknown>) =>
	dav.run('edit', { ...task, ...fields });
const property = (dav: ReturnType<typeof open>, name: string) =>
	unfold(dav.read(file)!).filter((line) => new RegExp(`^${name}[:;]`).test(line));

describe('the due date', () => {
	it('replaces a duration', async () => {
		const dav = open(todo('DTSTART:20270715T080000Z', 'DURATION:PT2H'));
		expect((await dav.run('list', task))[0].due).toBe('2027-07-15T10:00:00.000Z');
		await edit(dav, { due: '2027-07-15T11:00:00Z' });
		expect(property(dav, 'DUE')).toEqual(['DUE:20270715T110000Z']);
		expect(property(dav, 'DURATION')).toEqual([]);
	});
	const wholeDay = todo('DTSTART;VALUE=DATE:20270715');
	it.each([
		'2027-07-16',
		// The date field in the editor always adds a time.
		'2027-07-16T00:00:00',
		'2027-07-16T00:00:00+09:00',
		// Midnight in the workflow zone.
		'2027-07-15T22:00:00.000Z',
	])('is a whole day for a task that starts on one, given as %s', async (due) => {
		const dav = open(wholeDay);
		expect((await edit(dav, { due }))[0].due).toBe('2027-07-16');
		expect(property(dav, 'DUE')).toEqual(['DUE;VALUE=DATE:20270716']);
	});
	it('refuses a time for such a task', async () => {
		const dav = open(wholeDay);
		await expect(edit(dav, { due: '2027-07-16T11:00:00Z' })).rejects.toThrow('without a time');
		expect(dav.changes()).toEqual([]);
	});
	it.each([
		['DTSTART:20270715T080000Z', '2027-07-15T07:00:00Z'],
		['DTSTART;TZID=Europe/Berlin:20270715T080000', '2027-07-15T07:59:00'],
		['DTSTART:20270715T080000', '2027-07-15T05:59:00Z'],
		['DTSTART;VALUE=DATE:20270715', '2027-07-14'],
	])('cannot lie before %s', async (start, due) => {
		const dav = open(todo(start));
		await expect(edit(dav, { due })).rejects.toThrow('Due is before the start');
		expect(dav.changes()).toEqual([]);
	});
	it('names no zone if the start names none', async () => {
		const dav = open(todo('DTSTART:20270715T080000'));
		await edit(dav, { due: '2027-07-15T09:00:00Z' });
		expect(property(dav, 'DUE')).toEqual(['DUE:20270715T110000']);
		expect((await dav.run('list', task))[0].due).toBe('2027-07-15T09:00:00.000Z');
	});
	it('can be removed together with the reminders that depend on it', async () => {
		const alarm = (related: string) =>
			['BEGIN:VALARM', 'ACTION:DISPLAY', `TRIGGER;RELATED=${related}:-PT5M`, 'END:VALARM'].join(
				'\r\n',
			);
		const dav = open(
			todo('DTSTART:20270715T080000Z', 'DUE:20270716T080000Z', alarm('END'), alarm('START')),
		);
		expect((await edit(dav, { taskFields: { removeDue: true } }))[0].due).toBeUndefined();
		expect(property(dav, 'DUE')).toEqual([]);
		expect(property(dav, 'TRIGGER')).toEqual(['TRIGGER;RELATED=START:-PT5M']);
		await expect(edit(dav, { due: '2027-07-20', taskFields: { removeDue: true } })).rejects.toThrow(
			'either Due or Remove Due Date',
		);
	});
});

describe('description and priority', () => {
	it('are stored with a new task', async () => {
		const dav = calDavServer();
		const [created] = await dav.run('createTask', {
			resource: 'task',
			taskTitle: 'Pay',
			taskFields: { description: 'Bill 7', priority: 1 },
		});
		expect(created).toMatchObject({ summary: 'Pay', description: 'Bill 7', priority: 1 });
		expect(await dav.run('list', task)).toMatchObject([created]);
	});
	it('change alone, and are cleared if left empty', async () => {
		const dav = open(todo('DESCRIPTION:Old', 'PRIORITY:9', 'X-OWN:1'));
		await edit(dav, { taskFields: { priority: 5 } });
		expect([property(dav, 'DESCRIPTION'), property(dav, 'PRIORITY')]).toEqual([
			['DESCRIPTION:Old'],
			['PRIORITY:5'],
		]);
		await edit(dav, { taskFields: { description: '', priority: 0 } });
		expect(dav.read(file)).not.toMatch(/DESCRIPTION|PRIORITY/);
		expect(property(dav, 'X-OWN')).toEqual(['X-OWN:1']);
	});
	it.each([10, -1, 1.5, 'high'])('refuse the priority %s', async (priority) => {
		await expect(edit(open(todo()), { taskFields: { priority } })).rejects.toThrow('Priority must');
	});
});

it('filters the list by status', async () => {
	const dav = calDavServer({
		files: Object.fromEntries(
			['', 'STATUS:NEEDS-ACTION', 'STATUS:IN-PROCESS', 'STATUS:completed', 'STATUS:CANCELLED'].map(
				(status, i) => [`${work}${i}.ics`, todo(...(status ? [status] : []))],
			),
		),
	});
	const files = async (taskStatus?: string) =>
		(await dav.run('list', { resource: 'task', taskStatus })).map(({ url }) => url.at(-5));
	expect(await files()).toEqual(['0', '1', '2', '3', '4']);
	expect(await files('all')).toHaveLength(5);
	expect(await files('open')).toEqual(['0', '1', '2']);
	expect(await files('completed')).toEqual(['3']);
});

it('writes nothing if a task already says the same', async () => {
	const dav = open(todo('STATUS:COMPLETED', 'COMPLETED:20270101T000000Z'));
	expect((await dav.run('complete', task))[0]).toMatchObject({
		unchanged: true,
		completed: '2027-01-01T00:00:00.000Z',
	});
	expect((await edit(dav, { taskTitle: 'Pay' }))[0].unchanged).toBe(true);
	expect(dav.changes()).toEqual([]);
	await edit(dav, { taskTitle: 'Buy' });
	expect(dav.changes()).toHaveLength(1);
});

describe('errors of a task', () => {
	const failing = (statusCode: number) =>
		open(todo(), { answer: ({ method }) => (method === 'PUT' ? { statusCode } : undefined) });
	it.each([
		[403, 'read-only|rejected the write'],
		[412, 'modified by someone else'],
	])('explain status %i', async (status, message) => {
		await expect(edit(failing(status), { taskTitle: 'x' })).rejects.toThrow(new RegExp(message));
	});
	it('say what is missing', async () => {
		const dav = calDavServer();
		await expect(edit(dav, { taskTitle: 'x' })).rejects.toThrow('Task was not found');
		await expect(edit(dav, { taskUrl: '' })).rejects.toThrow('Task URL is required');
		await expect(dav.run('createTask', { resource: 'task' })).rejects.toThrow('Title is required');
		await expect(edit(dav, { taskUrl: home + 't.ics' })).rejects.toThrow('selected calendar');
		await expect(dav.run('list', { resource: 'task', calendar: '__ALL__' })).rejects.toThrow(
			'one calendar at a time',
		);
	});
});
