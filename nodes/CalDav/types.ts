export interface CalDavCalendar {
	url: string;
	displayName: string;
	color?: string;
	ctag?: string;
	/**
	 * True when the server reports no write privilege for this account —
	 * typically a calendar shared with you, or a subscribed feed such as a
	 * holiday calendar. Undefined when the server does not report privileges
	 * at all, which must not be read as "read-only".
	 */
	readOnly?: boolean;
}

export interface CalDavEvent {
	uid: string;
	url: string;
	etag?: string;
	summary?: string;
	description?: string;
	location?: string;
	/** All-day events: "YYYY-MM-DD". Timed events: an ISO 8601 UTC instant. */
	start?: string;
	end?: string;
	/**
	 * The same moment as the event's own wall clock, with its offset attached
	 * ("2026-07-28T21:00:00+02:00"). Read this to display a time; read `start`
	 * to sort or compute with one.
	 */
	startLocal?: string;
	endLocal?: string;
	allDay?: boolean;
	/** The TZID the event is stored under, when it has one. */
	timezone?: string;
	rrule?: string;
	/**
	 * Set on a single occurrence of a recurring series, identifying which slot
	 * it is. All occurrences of a series share one UID and one URL.
	 */
	recurrenceId?: string;
	attendees?: string[];
	/** The same attendees with their answers. */
	attendeeDetails?: CalDavAttendee[];
	organizer?: CalDavPerson;
	/** A negative number is after the start, such as -540 for 9:00 on an all-day event. */
	reminders?: Array<{ minutesBefore: number; action: string }>;
	raw?: string;
	status?: string;
	transparency?: string;
	categories?: string[];
	attachments?: string[];
}

export interface CalDavPerson {
	email: string;
	name?: string;
}

export interface CalDavAttendee extends CalDavPerson {
	/** NEEDS-ACTION, ACCEPTED, DECLINED or TENTATIVE. */
	response: string;
	role?: string;
	/** What the server reports about the delivery of the invitation, such as "1.2" for delivered. */
	scheduleStatus?: string;
}

export interface EventReminder {
	minutesBefore: number;
	action?: 'DISPLAY' | 'EMAIL';
}

export interface ParsedEtag {
	value: string;
	weak: boolean;
}
