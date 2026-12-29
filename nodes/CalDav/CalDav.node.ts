import type {
	ICredentialDataDecryptedObject,
	ICredentialTestFunctions,
	IExecuteFunctions,
	ILoadOptionsFunctions,
	INodeExecutionData,
	INodePropertyOptions,
	INodeType,
	INodeTypeDescription,
	IDataObject,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeOperationError } from 'n8n-workflow';
import {
	davRequest,
	discoverCalendars,
	parseICalEvent,
	resolveDefaultCalendar,
	etagValue,
} from './GenericFunctions';
import { messageWithAdvice } from './CalendarDiagnostics';
import { MAIN } from './connection';
import { readEvents, profile, present } from './transport/query';
import { calendarOptions, requireResourceCredentials } from './helpers/credentials';
import { httpStatus, nodeError } from './helpers/errors';
import { readWindow } from './helpers/window';
import { checkedUrl, locateEvent } from './helpers/write';
import { syncInvitation } from './actions/invitation';
import { writeEvent } from './actions/writeEvent';
import { tasks } from './actions/tasks';
import { availability } from './actions/availability';
import { automationFields } from './AutomationDescription';
import {
	assertSafeFeedUrl,
	expandIcsFeed,
	fetchIcsFeed,
	testIcsFeed,
	toFeedEvent,
} from './IcsFeedFunctions';
import { calendarOperations, calendarFields } from './CalendarDescription';
import { eventOperations, eventFields, calendarParameter } from './EventDescription';
import { icsFeedOperations, icsFeedFields } from './IcsFeedDescription';

export class CalDav implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'CalDAV',
		name: 'calDav',
		icon: 'file:calDav.svg',
		group: ['input'],
		// 1: skips calendars that fail in a query. 2: reports them.
		// 3: Event URL has to belong to the selected calendar and match Event UID, and
		// an empty Attendees or Reminders field clears the list on Update.
		version: [1, 2, 3],
		defaultVersion: 3,
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		description:
			'Read and write calendar events over CalDAV (Infomaniak, NextCloud, iCloud, Fastmail, Synology). Works as an AI Agent tool. Returned events carry two forms of each time: "startLocal"/"endLocal" are the event\'s own local time with its UTC offset already applied — use these to tell someone when an event is. "start"/"end" are UTC instants for sorting and arithmetic; do not convert them by hand.',
		defaults: {
			name: 'CalDAV',
		},
		usableAsTool: true,
		inputs: [MAIN],
		outputs: [MAIN],
		credentials: [
			// Keep credential selection independent of resource in the editor's setup
			// view. The active resource requires its own credential at runtime.
			{
				name: 'calDavApi',
				required: false,
			},
			{
				name: 'icsFeedApi',
				required: false,
				testedBy: 'icsFeedApiTest',
			},
		],
		properties: [
			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				options: [
					{ name: 'Availability', value: 'availability' },
					{ name: 'Calendar', value: 'calendar' },
					{ name: 'Event', value: 'event' },
					{ name: 'ICS Feed (Read-Only)', value: 'icsFeed' },
					{ name: 'Task', value: 'task' },
				],
				default: 'event',
			},
			// Both credentials stay selectable for every resource — gating them by
			// resource is what n8n mistakes for an auth switch (issue #4). These
			// notices say which one the selected resource actually reads instead.
			{
				displayName:
					'Calendar, Event, Availability and Task use only the CalDAV API credential. ICS Feed API can be left empty.',
				name: 'calDavCredentialNotice',
				type: 'notice',
				default: '',
				displayOptions: { show: { resource: ['calendar', 'event', 'availability', 'task'] } },
			},
			{
				displayName:
					'ICS Feed uses only the ICS Feed API credential (Feed URL configuration). CalDAV API can be left empty.',
				name: 'icsFeedCredentialNotice',
				type: 'notice',
				default: '',
				displayOptions: { show: { resource: ['icsFeed'] } },
			},
			...calendarOperations,
			...calendarFields,
			...eventOperations,
			calendarParameter,
			...automationFields,
			...eventFields,
			...icsFeedOperations,
			...icsFeedFields,
		],
	};

	methods = {
		loadOptions: {
			async getIndividualCalendars(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				// A stale dropdown request must not access CalDAV credentials for a feed.
				if (this.getNodeParameter('resource') === 'icsFeed') return [];
				return (await calendarOptions(this)).filter(({ value }) => value);
			},
			async getCalendars(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				if (this.getNodeParameter('resource') === 'icsFeed') return [];
				const calendars = await calendarOptions(this);
				if (!calendars.some(({ value }) => value)) return calendars;
				// Pseudo-entries:
				//   __DEFAULT__: resolve to the credential's "Default Calendar"
				//                hint at execute time. Valid for every operation.
				//   __ALL__:     iterate over every visible calendar. Valid only
				//                for Get Many / Get Next / Search.
				return [
					{
						name: '🏠 Default Calendar (From Credentials)',
						value: '__DEFAULT__',
					},
					{
						name: '⭐ All Calendars (Search Across)',
						value: '__ALL__',
					},
					...calendars,
				];
			},
		},
		credentialTest: {
			async icsFeedApiTest(
				this: ICredentialTestFunctions,
				credential: { data?: ICredentialDataDecryptedObject },
			) {
				return testIcsFeed(this, String(credential.data?.feedUrl ?? ''));
			},
		},
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];

		const resource = this.getNodeParameter('resource', 0) as string;
		const operation = this.getNodeParameter('operation', 0) as string;
		// The feed resource must not touch the CalDAV credential at all — not even
		// to read it. Asking for it here would make the node unusable with only a
		// feed configured, and would put an account's password one mistake away
		// from a request aimed at an external host.
		const creds: IDataObject =
			resource === 'icsFeed' ? {} : await requireResourceCredentials.call(this, 'calDavApi');
		// Unlike node parameters, credentials do not vary per input item. Read the
		// secret once so multiple input items still issue only one credential lookup.
		const feedCreds =
			resource === 'icsFeed'
				? ((await requireResourceCredentials.call(this, 'icsFeedApi')) as {
						feedUrl?: string;
						feedName?: string;
					})
				: undefined;
		const serverUrl = creds.serverUrl as string;
		const username = creds.username as string;

		for (let i = 0; i < items.length; i++) {
			try {
				if (resource === 'calendar') {
					if (operation === 'getAll') {
						const calendars = await discoverCalendars.call(this, serverUrl, username);
						for (const cal of calendars) {
							returnData.push({ json: cal as unknown as IDataObject, pairedItem: { item: i } });
						}
					} else {
						throw new NodeOperationError(
							this.getNode(),
							`Unknown calendar operation: ${operation}`,
						);
					}
				} else if (resource === 'availability') {
					returnData.push({
						json: await availability(this, i, serverUrl, username, operation),
						pairedItem: { item: i },
					});
				} else if (resource === 'event' && ['getAll', 'getNext', 'search'].includes(operation)) {
					for (const json of await readEvents(this, i, serverUrl, username, operation))
						returnData.push({ json, pairedItem: { item: i } });
				} else if (resource === 'event' || resource === 'task') {
					const calendar = String(this.getNodeParameter('calendar', i, ''));
					if (!calendar)
						throw new NodeOperationError(
							this.getNode(),
							'Calendar is required. Pick one from the dropdown.',
							{ itemIndex: i },
						);
					if (calendar === '__ALL__')
						throw new NodeOperationError(
							this.getNode(),
							resource === 'task'
								? 'Tasks are read and written in one calendar at a time. Pick a specific calendar instead of "All Calendars".'
								: '"All Calendars" can only be used with Get Many / Get Next / Search. Pick a specific calendar.',
							{ itemIndex: i },
						);
					const resolved =
						calendar === '__DEFAULT__'
							? await resolveDefaultCalendar.call(this, serverUrl, username)
							: calendar;
					const calUrlNormalised = checkedUrl.call(
						this,
						resolved.endsWith('/') ? resolved : resolved + '/',
						serverUrl,
						'Calendar',
						i,
					);
					if (resource === 'task') {
						for (const json of await tasks(this, i, calUrlNormalised, operation))
							returnData.push({ json, pairedItem: { item: i } });
					} else if (operation === 'previewInvitation' || operation === 'applyInvitation') {
						const json = await syncInvitation(
							this,
							i,
							serverUrl,
							username,
							calUrlNormalised,
							operation === 'applyInvitation',
						);
						returnData.push({ json, pairedItem: { item: i } });
					} else if (operation === 'get') {
						const { uid, eventUrl } = await locateEvent.call(this, i, calUrlNormalised, serverUrl);

						const resp = await davRequest
							.call(this, 'GET', eventUrl, undefined, { Accept: 'text/calendar' })
							.catch((error) => {
								if (!uid || httpStatus(error) !== '404') throw error;
								throw new NodeOperationError(
									this.getNode(),
									'Event UID was not found in this calendar.',
									{ itemIndex: i },
								);
							});
						const parsed = parseICalEvent(
							resp.body,
							eventUrl,
							etagValue(resp.headers.etag),
							this.getTimezone(),
						);
						if (!parsed) {
							throw new NodeApiError(this.getNode(), {
								message: `Event ${uid} not parseable`,
								description: resp.body,
							} as unknown as JsonObject);
						}
						if (uid && parsed.uid !== uid)
							throw new NodeOperationError(
								this.getNode(),
								'Stored UID does not match the requested UID',
								{ itemIndex: i },
							);
						const record = present(parsed as unknown as IDataObject, profile(this, i));
						returnData.push({ json: record as unknown as IDataObject, pairedItem: { item: i } });
					} else {
						const results = await writeEvent(
							this,
							i,
							calUrlNormalised,
							serverUrl,
							username,
							operation,
						);
						for (const json of results) returnData.push({ json, pairedItem: { item: i } });
					}
				} else if (resource === 'icsFeed') {
					if (!['getAll', 'getNext', 'search'].includes(operation)) {
						throw new NodeOperationError(
							this.getNode(),
							`Unknown ICS feed operation: ${operation}`,
							{
								itemIndex: i,
								description:
									'A subscribed feed is read-only: only Get Many, Get Next and Search are available. Use the Event resource to write to a calendar.',
							},
						);
					}
					const currentFeedCreds = feedCreds!;
					const feedName = (currentFeedCreds.feedName ?? '').trim() || undefined;
					// Checked here, separately from the fetch, so a bad address is
					// reported against the credential rather than as a failed request —
					// and so no request is made at all.
					let feedUrl: string;
					try {
						feedUrl = assertSafeFeedUrl(String(currentFeedCreds.feedUrl ?? ''));
					} catch (err) {
						throw new NodeOperationError(this.getNode(), (err as Error).message, {
							itemIndex: i,
							description:
								'Open the ICS Feed credential and check the Feed URL. Only public HTTPS or webcal feeds on port 443 can be read.',
						});
					}

					const returnAll = this.getNodeParameter('returnAll', i) as boolean;
					const limit = returnAll ? Infinity : (this.getNodeParameter('limit', i) as number);
					const mode = profile(this, i);
					const zone = this.getTimezone();
					const { rangeStart, rangeEnd, accept } = readWindow.call(this, i, operation, zone);

					// One unauthenticated GET, memoised for the whole execution. Every
					// failure it can produce is already curated: no feed URL, no host,
					// no response body.
					let body: string;
					try {
						body = await fetchIcsFeed.call(this, feedUrl);
					} catch (err) {
						throw new NodeOperationError(this.getNode(), (err as Error).message, {
							itemIndex: i,
						});
					}

					// A feed is one static file, so the window is applied here rather
					// than by a server-side query.
					const events = expandIcsFeed(body, rangeStart, rangeEnd, zone)
						.filter((event) => !accept || accept(event))
						.sort((a, b) => String(a.start ?? '').localeCompare(String(b.start ?? '')));
					for (const event of events.slice(0, limit)) {
						returnData.push({
							json: present(toFeedEvent(event, feedName, mode !== 'full'), mode),
							pairedItem: { item: i },
						});
					}
				} else {
					throw new NodeOperationError(this.getNode(), `Unknown resource: ${resource}`);
				}
			} catch (error) {
				if (this.continueOnFail()) {
					returnData.push({
						// All that the next node or an AI Agent gets to see.
						json: { error: messageWithAdvice(error) },
						pairedItem: { item: i },
					});
					continue;
				}
				throw nodeError(this.getNode(), error, i);
			}
		}

		return [returnData];
	}
}
