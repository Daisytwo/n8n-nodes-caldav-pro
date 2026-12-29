import type { INodeProperties } from 'n8n-workflow';

export const eventOperations: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: {
			show: {
				resource: ['event'],
			},
		},
		options: [
			{
				name: 'Apply Invitation',
				value: 'applyInvitation',
				description: 'Recheck and apply one approved invitation change',
				action: 'Apply an invitation',
			},
			{
				name: 'Create',
				value: 'create',
				description: 'Create a new calendar event',
				action: 'Create an event',
			},
			{ name: 'Create or Update', value: 'upsert', action: 'Create or update an event by UID' },
			{
				name: 'Delete',
				value: 'delete',
				description: 'Delete a calendar event by its UID or URL',
				action: 'Delete an event',
			},
			{ name: 'Duplicate', value: 'duplicate', action: 'Duplicate an event' },
			{ name: 'Export ICS', value: 'export', action: 'Export an event as ICS' },
			{
				name: 'Get',
				value: 'get',
				description: 'Get a single calendar event by its UID or URL',
				action: 'Get an event',
			},
			{
				name: 'Get Many',
				value: 'getAll',
				description: 'Get many events from a calendar within a time window',
				action: 'Get many events',
			},
			{
				name: 'Get Next',
				value: 'getNext',
				description: 'Get the next upcoming event(s) starting from now',
				action: 'Get the next event',
			},
			{ name: 'Import ICS', value: 'import', action: 'Import events from ICS text' },
			{
				name: 'Move',
				value: 'move',
				description:
					'Move to another calendar and ask the server not to notify attendees. A detached occurrence gets a new UID.',
				action: 'Move an event',
			},
			{
				name: 'Preview Invitation',
				value: 'previewInvitation',
				description: 'Check a calendar invitation against visible calendars without writing',
				action: 'Preview an invitation',
			},
			{ name: 'Respond', value: 'respond', action: 'Update an attendee response' },
			{
				name: 'Search',
				value: 'search',
				description: 'Search events by keyword in title, description, or location',
				action: 'Search events',
			},
			{
				name: 'Update',
				value: 'update',
				description: 'Update an existing calendar event',
				action: 'Update an event',
			},
		],
		default: 'create',
	},
];

export const calendarParameter: INodeProperties = {
	displayName: 'Calendar Name or ID',
	name: 'calendar',
	type: 'options',
	typeOptions: {
		loadOptionsMethod: 'getCalendars',
	},
	required: true,
	default: '',
	description:
		'The CalDAV calendar to operate on. Three options: (1) pick a specific calendar from the dropdown; (2) pick "🏠 Default Calendar (From Credentials)" to use the calendar configured in the CalDAV credential — works for any operation; (3) pick "⭐ All Calendars (Search Across)" to query every visible calendar at once — only valid for Get Many / Get Next / Search. For Move, this is the SOURCE calendar. The values are full calendar URLs. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
	displayOptions: {
		show: {
			resource: ['event'],
		},
	},
};

const invitationApply = { show: { resource: ['event'], operation: ['applyInvitation'] } };
const invitationFields: INodeProperties[] = [
	{
		displayName: 'Invitation ICS',
		name: 'invitationIcs',
		type: 'string',
		typeOptions: { rows: 5 },
		required: true,
		default: '',
		description: 'One UID with its optional exceptions from IMAP Prepare CalDAV Sync',
		displayOptions: {
			show: { resource: ['event'], operation: ['previewInvitation', 'applyInvitation'] },
		},
	},
	{
		displayName: 'Review ID',
		name: 'reviewId',
		type: 'string',
		required: true,
		default: '',
		description: 'The reviewId returned by Preview Invitation for these exact inputs',
		displayOptions: invitationApply,
	},
	{
		displayName: 'Approved',
		name: 'approved',
		type: 'boolean',
		default: false,
		description:
			'Whether a human approved this exact preview. Map only a trusted approval response.',
		displayOptions: invitationApply,
	},
	{
		displayName: 'Allow Conflicts',
		name: 'allowConflicts',
		type: 'boolean',
		default: false,
		description: 'Whether to apply a reviewed change despite reported overlaps',
		displayOptions: invitationApply,
	},
	{
		displayName: 'Allow Delete',
		name: 'allowDelete',
		type: 'boolean',
		default: false,
		description: 'Whether to allow an approved cancellation to delete the managed event',
		displayOptions: invitationApply,
	},
];

export const eventFields: INodeProperties[] = [
	...invitationFields,
	// ─────────── shared: Calendar ───────────

	// ─────────── Event: Get / Delete / Update by UID ───────────
	{
		displayName: 'Event UID',
		name: 'uid',
		type: 'string',
		default: '',
		description:
			'The unique identifier of the event (the value of the iCalendar "UID" property). Returned by the Create operation as "uid". The event is located by querying the calendar for this UID. Either this or Event URL is required; Event URL is faster and more reliable when you have it. If you give both, they have to name the same event.',
		displayOptions: {
			show: {
				resource: ['event'],
				operation: ['delete', 'get', 'move', 'update', 'respond', 'duplicate', 'export'],
			},
		},
	},
	{
		displayName: 'Event URL',
		name: 'eventUrl',
		type: 'string',
		default: '',
		placeholder: 'https://sync.example.com/calendars/user/uuid/abc123.ics',
		description:
			'The exact URL of the event resource, as returned in the "URL" field by Get / Get Many / Get Next / Search. Prefer this when chaining from a read operation: it addresses the event directly and skips the UID lookup. The event has to be in the selected calendar. If the events come from several calendars, use the "calendarUrl" field of the read operation as an expression in Calendar.',
		displayOptions: {
			show: {
				resource: ['event'],
				operation: ['delete', 'get', 'move', 'update', 'respond', 'duplicate', 'export'],
			},
		},
	},
	{
		displayName: 'Occurrence',
		name: 'recurrenceId',
		type: 'string',
		default: '',
		placeholder: '2026-04-13T08:00:00.000Z',
		description:
			'Act on one occurrence of a recurring event instead of the whole series. Pass the "recurrenceId" value exactly as a read operation returned it for that occurrence. Deleting cancels just that date; updating moves or changes just that one, leaving the rest of the series alone. Leave empty for a non-recurring event, or to act on a whole series together with "Entire Series".',
		displayOptions: {
			show: {
				resource: ['event'],
				operation: ['delete', 'update', 'move', 'duplicate'],
			},
		},
	},
	{
		displayName: 'Entire Series',
		name: 'entireSeries',
		type: 'boolean',
		default: false,
		description:
			'Whether to act on every occurrence of a recurring event. All occurrences share one UID and one resource, so acting by UID alone would hit the whole series; when the target turns out to be recurring and neither this nor "Occurrence" is set, the operation is refused rather than silently affecting every date. Use "Occurrence" instead to act on a single date. Has no effect on non-recurring events.',
		displayOptions: {
			show: {
				resource: ['event'],
				operation: [
					'applyInvitation',
					'delete',
					'update',
					'move',
					'duplicate',
					'respond',
					'import',
					'create',
					'upsert',
				],
			},
		},
	},
	{
		displayName: 'Target Calendar Name or ID',
		name: 'targetCalendar',
		type: 'options',
		typeOptions: {
			loadOptionsMethod: 'getCalendars',
		},
		required: true,
		default: '',
		description:
			'The destination calendar to move the event into. Pick a specific calendar — "All Calendars" is not valid here. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		displayOptions: {
			show: {
				resource: ['event'],
				operation: ['move', 'duplicate'],
			},
		},
	},
	{
		displayName: 'Query',
		name: 'query',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'Alice',
		description:
			'Text to search for. Matched case-insensitively against the event title (SUMMARY), description, location, and UID. Examples: "Alice" finds every event mentioning Alice; "Zahnarzt" finds dentist appointments.',
		displayOptions: {
			show: {
				resource: ['event'],
				operation: ['search'],
			},
		},
	},
	{
		displayName: 'Lookahead Days',
		name: 'lookaheadDays',
		type: 'number',
		typeOptions: { minValue: 1 },
		default: 30,
		description:
			'How far into the future to look for the next event(s). 7 = next week, 30 = next month, 365 = next year. The window starts at the current time.',
		displayOptions: {
			show: {
				resource: ['event'],
				operation: ['getNext'],
			},
		},
	},

	// ─────────── Event: Create / Update fields ───────────
	// Create and Update take the same three fields under the same names, but not
	// with the same rules. Create needs all of them and offers convenient
	// defaults; Update is a patch, where a field left empty has to mean "leave
	// what the server has". A "$now" default on Update moved every event whose
	// title someone changed, so the two cases are declared separately.
	{
		displayName: 'Summary',
		name: 'summary',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'Team meeting',
		description: 'The title of the calendar event, e.g. "Team meeting" or "Dentist appointment"',
		displayOptions: {
			show: {
				resource: ['event'],
				operation: ['create', 'upsert'],
			},
		},
	},
	{
		displayName: 'Start',
		name: 'start',
		type: 'dateTime',
		required: true,
		default: '={{ $now }}',
		description:
			'Event start time. Simplest form: the local wall clock plus the Timezone field, e.g. "2026-04-20T14:00:00" with Timezone "Europe/Berlin" — no need to know whether summer time applies. An explicit offset ("2026-04-20T14:00:00+02:00") or UTC ("...Z") is taken at face value.',
		displayOptions: {
			show: {
				resource: ['event'],
				operation: ['create', 'upsert'],
			},
		},
	},
	{
		displayName: 'End',
		name: 'end',
		type: 'dateTime',
		required: true,
		default: "={{ $now.plus(1, 'hour') }}",
		description:
			'Event end time, in the same form as Start. Must be after Start. For all-day events give the day after the last day: from the 24th to the 26th ends on the 27th. The same day as Start also gives a one-day event.',
		displayOptions: {
			show: {
				resource: ['event'],
				operation: ['create', 'upsert'],
			},
		},
	},
	{
		displayName: 'Summary',
		name: 'summary',
		type: 'string',
		default: '',
		placeholder: 'Team meeting',
		description:
			'New title for the event. Leave empty to keep the title the event already has — an empty value means "unchanged", not "clear the title".',
		displayOptions: {
			show: {
				resource: ['event'],
				operation: ['update'],
			},
		},
	},
	{
		displayName: 'Start',
		name: 'start',
		type: 'dateTime',
		default: '',
		description:
			'New start time. Leave empty to keep the stored one. Same forms as on Create: a wall clock plus the Timezone field, or an explicit offset. Start and End have to be given together, so the event is never left with only one end moved.',
		displayOptions: {
			show: {
				resource: ['event'],
				operation: ['update'],
			},
		},
	},
	{
		displayName: 'End',
		name: 'end',
		type: 'dateTime',
		default: '',
		description:
			'New end time. Leave empty to keep the stored one. Must be given together with Start. For all-day events give the day after the last day.',
		displayOptions: {
			show: {
				resource: ['event'],
				operation: ['update'],
			},
		},
	},
	{
		displayName: 'Additional Fields',
		name: 'additionalFields',
		type: 'collection',
		placeholder: 'Add Field',
		default: {},
		description:
			'On Update these are applied as a patch: any field you do not add here keeps its current value on the server, and adding a field but leaving it empty clears it. You therefore do not need to restate the whole event to change one detail.',
		displayOptions: {
			show: {
				resource: ['event'],
				operation: ['create', 'update', 'upsert'],
			},
		},
		options: [
			{
				displayName: 'All Day',
				name: 'allDay',
				type: 'boolean',
				default: false,
				description:
					'Whether the event spans full days (no time component). If true, only the calendar date part of Start/End is used and the time and timezone are ignored. A one-day event needs Start and End on the same day. On Update, provide Start and End when changing this setting.',
			},
			{
				displayName: 'Attachment URLs',
				name: 'attachments',
				type: 'string',
				typeOptions: { rows: 3 },
				default: '',
				description:
					'One HTTPS link per line. Replaces all attachments. Leave this field out to preserve attachments.',
			},
			{
				displayName: 'Attendees',
				name: 'attendees',
				type: 'fixedCollection',
				typeOptions: { multipleValues: true },
				default: {},
				description:
					'Email addresses of the people who take part. To have the server invite them, add Send Invitations and turn it on. On Update this replaces the existing attendee list in full, so include everyone who should remain. The answers of those who stay are kept. Without an attendee, it removes all of them.',
				placeholder: 'Add Attendee',
				options: [
					{
						name: 'attendee',
						displayName: 'Attendee',
						values: [
							{
								displayName: 'Email',
								name: 'email',
								type: 'string',
								placeholder: 'alice@example.com',
								default: '',
								description: "The attendee's email address",
							},
							{
								displayName: 'Name',
								name: 'name',
								type: 'string',
								default: '',
								description: 'Optional display name of the attendee',
							},
						],
					},
				],
			},
			{
				displayName: 'Categories',
				name: 'categories',
				type: 'string',
				default: '',
				placeholder: 'Work, Customer',
				description: 'Comma-separated. On Update this replaces all categories.',
			},
			{
				displayName: 'Description',
				name: 'description',
				type: 'string',
				typeOptions: { rows: 3 },
				default: '',
				description: 'Longer free-text description of the event (notes, agenda, links)',
			},
			{
				displayName: 'Location',
				name: 'location',
				type: 'string',
				default: '',
				placeholder: 'Berlin or https://meet.example.com/abc',
				description: 'Physical address or meeting URL for the event',
			},
			{
				displayName: 'Organizer Email',
				name: 'organizerEmail',
				type: 'string',
				default: '',
				placeholder: 'me@example.com',
				description:
					'The address that Send Invitations uses as the sender. It has to belong to the account in the CalDAV credential. Leave empty to use the address that the server lists for the account.',
			},
			{
				displayName: 'Reminders',
				name: 'reminders',
				type: 'fixedCollection',
				typeOptions: { multipleValues: true },
				default: {},
				placeholder: 'Add Reminder',
				description:
					'Alarms before or after the event starts. Multiple reminders are allowed (e.g. 1 day + 15 minutes before). On Update this replaces the existing alarms in full. Without a reminder, it removes all of them.',
				options: [
					{
						name: 'reminder',
						displayName: 'Reminder',
						values: [
							{
								displayName: 'Minutes Before',
								name: 'minutesBefore',
								type: 'number',
								default: 15,
								description:
									'How many minutes before the event start the reminder fires. Examples: 10 = 10min before, 60 = 1 hour before, 1440 = 1 day before. A negative number is after the start: -540 = 9:00 on an all-day event.',
							},
							{
								displayName: 'Action',
								name: 'action',
								type: 'options',
								default: 'DISPLAY',
								description:
									'How the reminder is delivered. "Display" pops up a desktop/mobile notification (most common). "Email" is only written when the event has at least one attendee, because RFC 5545 EMAIL alarms require attendees; without attendees it falls back to Display.',
								options: [
									{ name: 'Display', value: 'DISPLAY' },
									{ name: 'Email', value: 'EMAIL' },
								],
							},
						],
					},
				],
			},
			{
				displayName: 'RRULE (Recurrence)',
				name: 'rrule',
				type: 'string',
				default: '',
				placeholder: 'FREQ=WEEKLY;BYDAY=MO;COUNT=10',
				description:
					'RFC 5545 recurrence rule without the "RRULE:" prefix. Examples: "FREQ=DAILY;COUNT=5", "FREQ=WEEKLY;BYDAY=MO,WE,FR", "FREQ=MONTHLY;BYMONTHDAY=15", "FREQ=WEEKLY;UNTIL=2027-04-30".',
			},
			{
				displayName: 'Send Invitations',
				name: 'sendInvitations',
				type: 'boolean',
				default: false,
				description:
					'Whether the server should email invitations and changes to the attendees. This needs a server that sends invitations, such as Nextcloud. If you add this field and leave it off, the server is asked to notify nobody. Without this field, the server decides. It then only notifies people about events that already have an organizer.',
			},
			{
				displayName: 'Show As',
				name: 'transparency',
				type: 'options',
				default: 'OPAQUE',
				options: [
					{ name: 'Busy', value: 'OPAQUE' },
					{ name: 'Free', value: 'TRANSPARENT' },
				],
				description:
					'Whether other people see this time as busy. Free events are ignored when looking for conflicts and free slots.',
			},
			{
				displayName: 'Status',
				name: 'status',
				type: 'options',
				default: 'CONFIRMED',
				options: [
					{ name: 'Cancelled', value: 'CANCELLED' },
					{ name: 'Confirmed', value: 'CONFIRMED' },
					{ name: 'Tentative', value: 'TENTATIVE' },
				],
				description:
					'A cancelled event stays in the calendar, but no longer blocks its time and does not trigger workflows when it starts',
			},
			{
				displayName: 'Timezone',
				name: 'timezone',
				type: 'string',
				default: '',
				placeholder: 'Europe/Berlin',
				description:
					'IANA timezone identifier, e.g. "Europe/Berlin". When Start/End carry no offset they are read as wall-clock times in this zone, so the correct summer or winter offset is applied for you. Without an offset or a selected zone, Create uses the workflow time zone. Update uses the zone stored with the event, or the workflow time zone if it has none. Set this for recurring events, so they keep their local time when the clocks change. To change the zone, supply both Start and End.',
			},
			{
				displayName: 'UID',
				name: 'uid',
				displayOptions: { show: { '/operation': ['create'] } },
				type: 'string',
				default: '',
				description:
					'Override the generated event UID. Leave empty for an auto-generated v4 UUID. Used only on Create.',
			},
		],
	},

	// ─────────── Event: Get All filters ───────────
	{
		displayName: 'Simplify',
		name: 'simplify',
		type: 'boolean',
		default: true,
		description:
			'Whether to return a simplified version of the response. When enabled the full iCalendar source ("raw") is omitted, which keeps the output readable and — for a recurring series, where every occurrence repeats the same source — much smaller. Turn this off if you need the original VCALENDAR text.',
		displayOptions: {
			show: {
				resource: ['event'],
				operation: ['get', 'getAll', 'getNext', 'search'],
			},
		},
	},
	{
		displayName: 'Return All',
		name: 'returnAll',
		type: 'boolean',
		default: false,
		description: 'Whether to return all results or only up to a given limit',
		displayOptions: {
			show: {
				resource: ['event'],
				operation: ['getAll', 'getNext', 'search'],
			},
		},
	},
	{
		displayName: 'Limit',
		name: 'limit',
		type: 'number',
		default: 50,
		typeOptions: { minValue: 1 },
		description: 'Max number of results to return',
		displayOptions: {
			show: {
				resource: ['event'],
				operation: ['getAll', 'getNext', 'search'],
				returnAll: [false],
			},
		},
	},
	{
		displayName: 'Time Min',
		name: 'timeMin',
		type: 'dateTime',
		required: true,
		default: '={{ $now.startOf("day") }}',
		description:
			'Earliest event start time to return, in ISO 8601 format, e.g. "2026-04-20T00:00:00+02:00". Required by CalDAV servers for performance.',
		displayOptions: {
			show: {
				resource: ['event'],
				operation: ['getAll', 'search'],
				timeRange: ['custom'],
			},
		},
	},
	{
		displayName: 'Time Max',
		name: 'timeMax',
		type: 'dateTime',
		required: true,
		default: '={{ $now.plus(7, "days").endOf("day") }}',
		description:
			'Latest event start time to return, in ISO 8601 format, e.g. "2026-04-27T23:59:59+02:00". Must be after Time Min.',
		displayOptions: {
			show: {
				resource: ['event'],
				operation: ['getAll', 'search'],
				timeRange: ['custom'],
			},
		},
	},
];
