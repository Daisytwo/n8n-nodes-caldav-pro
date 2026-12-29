import type { INodeProperties } from 'n8n-workflow';

const reads = ['getAll', 'getNext', 'search'];
const avail = ['check', 'busy', 'conflicts', 'slots'];
const writes = [
	'applyInvitation',
	'create',
	'update',
	'delete',
	'move',
	'upsert',
	'import',
	'respond',
	'duplicate',
];
const taskWrites = ['createTask', 'edit', 'complete', 'deleteTask'];
type Scope = Record<string, string[]>;
const event = (...operation: string[]) => ({ resource: ['event'], operation });
const av = (...operation: string[]) => ({ resource: ['availability'], operation });
const task = (...operation: string[]) => ({ resource: ['task'], operation });
const multi = { resource: ['event', 'availability'], operation: [...reads, ...avail] };
function field(
	show: Scope,
	displayName: string,
	name: string,
	type: INodeProperties['type'],
	initial: INodeProperties['default'],
	opts: Partial<INodeProperties> = {},
): INodeProperties {
	return { displayName, name, type, default: initial, displayOptions: { show }, ...opts };
}
const choice = (
	show: Scope,
	label: string,
	name: string,
	initial: string,
	list: string[][],
	route = false,
) =>
	field(show, label, name, 'options', initial, {
		noDataExpression: route,
		options: list.map(([name, value, action]) => ({ name, value, ...(action ? { action } : {}) })),
	});
const flag = (
	show: Scope,
	label: string,
	name: string,
	value = false,
	description = 'Whether to enable this option',
) => field(show, label, name, 'boolean', value, { description });
const num = (
	show: Scope,
	label: string,
	name: string,
	value: number,
	minValue = 0,
	maxValue = 1440,
) => field(show, label, name, 'number', value, { typeOptions: { minValue, maxValue } });
const slots = av('slots');
const calendarOptions = {
	typeOptions: { loadOptionsMethod: 'getCalendars' },
	description:
		'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
};

export const automationFields: INodeProperties[] = [
	choice(
		{ resource: ['availability'] },
		'Operation',
		'operation',
		'check',
		[
			['Check Availability', 'check', 'Check availability'],
			['Find Conflicts', 'conflicts', 'Find conflicting events'],
			['Find Free Slots', 'slots', 'Find free time slots'],
			['Get Busy Times', 'busy', 'Get busy times'],
		],
		true,
	),
	choice(
		{ resource: ['task'] },
		'Operation',
		'operation',
		'list',
		[
			['Complete', 'complete', 'Complete a task'],
			['Create', 'createTask', 'Create a task'],
			['Delete', 'deleteTask', 'Delete a task'],
			['Get Many', 'list', 'Get many tasks'],
			['Update', 'edit', 'Edit a task'],
		],
		true,
	),
	field({ resource: ['task', 'availability'] }, 'Calendar Name or ID', 'calendar', 'options', '', {
		required: true,
		...calendarOptions,
	}),
	field(task('edit', 'complete', 'deleteTask'), 'Task URL', 'taskUrl', 'string', '', {
		required: true,
	}),
	field(task('createTask', 'edit'), 'Task Title', 'taskTitle', 'string', '', {
		description: 'Required for a new task. On Update, leave empty to keep the title.',
	}),
	field(task('createTask', 'edit'), 'Due', 'due', 'dateTime', '', {
		description:
			'A date without a time, such as 2027-03-25, makes the task due on that whole day. On Update, leave empty to keep the date. If the stored task starts at a certain time, a date alone only changes the day. A start or an alarm at the moment the task is due moves along.',
	}),
	field(
		task('createTask', 'edit'),
		'Additional Fields',
		'taskFields',
		'collection',
		{},
		{
			placeholder: 'Add Field',
			description:
				'On Update, any field you do not add here keeps its value, and adding a field but leaving it empty clears it',
			options: [
				{
					displayName: 'Description',
					name: 'description',
					type: 'string',
					typeOptions: { rows: 3 },
					default: '',
				},
				{
					displayName: 'Priority',
					name: 'priority',
					type: 'options',
					default: 0,
					options: [
						{ name: 'High', value: 1 },
						{ name: 'Low', value: 9 },
						{ name: 'Medium', value: 5 },
						{ name: 'None', value: 0 },
					],
				},
				{
					displayName: 'Remove Due Date',
					name: 'removeDue',
					type: 'boolean',
					default: false,
					displayOptions: { show: { '/operation': ['edit'] } },
					description: 'Whether to remove the due date and the alarms that depend on it',
				},
			],
		},
	),
	choice(task('list'), 'Task Status', 'taskStatus', 'all', [
		['All', 'all'],
		['Completed', 'completed'],
		['Open', 'open'],
	]),
	field(multi, 'Additional Calendar Names or IDs', 'additionalCalendars', 'multiOptions', [], {
		...calendarOptions,
		typeOptions: { loadOptionsMethod: 'getIndividualCalendars' },
		displayOptions: { show: multi, hide: { calendar: ['__ALL__'] } },
	}),
	num(multi, 'Max Concurrent Requests', 'maxConcurrency', 4, 1, 12),
	...[
		{ ...event(...reads), '@version': [1] },
		{ ...event(...reads), '@version': [2, 3] },
		av(...avail),
	].map((show) =>
		choice(
			show as unknown as Scope,
			'On Calendar Error',
			'calendarError',
			'@version' in show && show['@version'][0] === 1 ? 'skip' : 'warn',
			[
				['Continue with Warning', 'warn'],
				['Skip Calendar', 'skip'],
				['Stop Workflow', 'stop'],
			],
		),
	),
	flag(
		event(...reads),
		'Summarize Results',
		'aggregate',
		false,
		'Whether to return one item with events and calendar coverage, including empty results',
	),
	choice(
		{ resource: ['event', 'icsFeed', 'availability'], operation: ['getAll', 'search', ...avail] },
		'Time Range',
		'timeRange',
		'custom',
		[
			['Custom Range', 'custom'],
			['Next 7 Days', 'nextSeven'],
			['Next Month', 'nextMonth'],
			['Next Week', 'nextWeek'],
			['This Month', 'thisMonth'],
			['This Week', 'thisWeek'],
			['This Weekend', 'weekend'],
			['Today', 'today'],
			['Tomorrow', 'tomorrow'],
			['Yesterday', 'yesterday'],
		],
	),
	field(
		{ ...av(...avail), timeRange: ['custom'] },
		'Time Min',
		'timeMin',
		'dateTime',
		'={{ $now }}',
		{ required: true },
	),
	field(
		{ ...av(...avail), timeRange: ['custom'] },
		'Time Max',
		'timeMax',
		'dateTime',
		'={{ $now.plus({hours:1}) }}',
		{ required: true },
	),
	field(av(...avail), 'Timezone', 'slotTimezone', 'string', '', {
		placeholder: 'Europe/Berlin',
		description:
			'IANA timezone for windows, working hours and output. Defaults to the workflow timezone.',
	}),
	flag(av(...avail), 'Include All-Day Events', 'includeAllDay', true),
	flag(av(...avail), 'Ignore Transparent Events', 'ignoreTransparent', true),
	num(av(...avail), 'Buffer Before (Minutes)', 'bufferBefore', 0),
	num(av(...avail), 'Buffer After (Minutes)', 'bufferAfter', 0),
	num(slots, 'Duration (Minutes)', 'duration', 60, 1),
	num(slots, 'Slot Interval (Minutes)', 'interval', 15, 1),
	num(slots, 'Max Results', 'maxResults', 3, 1, 1000),
	field(slots, 'Working Hours Start', 'workStart', 'string', '08:00'),
	field(slots, 'Working Hours End', 'workEnd', 'string', '17:00'),
	field(slots, 'Working Days', 'workDays', 'multiOptions', ['1', '2', '3', '4', '5'], {
		options: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'].map(
			(name, i) => ({ name, value: String(i) }),
		),
	}),
	field(slots, 'Exclude Holidays', 'holidays', 'string', '', {
		description: 'Comma-separated local dates to skip, e.g. 2027-01-01, 2027-12-25',
	}),
	choice(
		{ resource: ['event', 'icsFeed'], operation: ['get', ...reads] },
		'Output Profile',
		'outputProfile',
		'legacy',
		[
			['Compact', 'compact'],
			['Full', 'full'],
			['Standard', 'standard'],
			['Use Simplify Setting', 'legacy'],
		],
	),
	field(event('upsert'), 'Stable UID', 'externalId', 'string', '', {
		required: true,
		description: 'Use a stable value such as the source event identifier',
	}),
	field(event('import'), 'ICS Text', 'ics', 'string', '', {
		required: true,
		typeOptions: { rows: 6 },
		description:
			'The content of an .ics file with one or more events. Each event keeps its UID and becomes one output item. Tasks are ignored, and the server is asked to invite nobody.',
	}),
	field(event('respond'), 'Attendee Email', 'attendeeEmail', 'string', '', {
		required: true,
		description: 'Your existing attendee address. Reply delivery depends on the scheduling server.',
	}),
	choice(event('respond'), 'Response', 'response', 'ACCEPTED', [
		['Accept', 'ACCEPTED'],
		['Decline', 'DECLINED'],
		['Tentative', 'TENTATIVE'],
	]),
	choice(event('create', 'import'), 'Duplicate Handling', 'duplicateHandling', 'allow', [
		['Allow (Never Overwrite)', 'allow'],
		['Return Existing Event', 'return'],
		['Skip', 'skip'],
		['Throw Error', 'error'],
		['Update Existing Event', 'update'],
	]),
	flag(
		event('update', 'delete', 'move', 'respond'),
		'Require Strong ETag',
		'requireEtag',
		false,
		'Whether to write only if the server sends a strong ETag for the event. Without one, the server cannot notice that someone else changed the event at the same time.',
	),
	flag(
		event(...writes.filter((x) => x !== 'delete')),
		'Return Full Event',
		'returnFullEvent',
		false,
		'Whether to read the saved event back from the server',
	),
	flag(
		{ resource: ['event', 'task'], operation: [...writes, ...taskWrites] },
		'Dry Run',
		'dryRun',
		false,
		'Whether to preview the operation without writing to the server',
	),
];
