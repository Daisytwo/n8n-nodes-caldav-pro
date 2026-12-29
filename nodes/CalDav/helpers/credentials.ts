import {
	NodeOperationError,
	type IDataObject,
	type IExecuteFunctions,
	type ILoadOptionsFunctions,
	type INodePropertyOptions,
	type IPollFunctions,
} from 'n8n-workflow';
import { calendarDiagnostic } from '../CalendarDiagnostics';
import { discoverCalendars } from '../transport/discovery';
import type { CalDavCalendar } from '../types';

type CredentialName = 'calDavApi' | 'icsFeedApi';

function credentialRequiredMessage(name: CredentialName): string {
	const label = name === 'calDavApi' ? 'CalDAV API' : 'ICS Feed API';
	return `${label} credential is required. Select and configure it for this resource.`;
}

/** Optional editor credentials still have to be configured for the active resource. */
export async function requireResourceCredentials(
	this: IExecuteFunctions | ILoadOptionsFunctions | IPollFunctions,
	name: CredentialName,
): Promise<IDataObject> {
	const credentials = await this.getCredentials(name);
	const fields = name === 'calDavApi' ? ['serverUrl', 'username', 'password'] : ['feedUrl'];
	if (fields.some((field) => typeof credentials?.[field] !== 'string' || !credentials[field])) {
		throw new NodeOperationError(this.getNode(), credentialRequiredMessage(name));
	}
	return credentials;
}

/**
 * Load the calendars for a dropdown.
 *
 * The editor renders whatever error it is handed. A decrypt or lookup failure
 * can name internal state, and a failed request carries the server URL, the
 * username and the response body. Only the actionable part is kept.
 */
async function loadCalendars(ctx: ILoadOptionsFunctions): Promise<CalDavCalendar[]> {
	let credentials: IDataObject;
	try {
		credentials = await requireResourceCredentials.call(ctx, 'calDavApi');
	} catch {
		throw new NodeOperationError(ctx.getNode(), credentialRequiredMessage('calDavApi'));
	}
	try {
		return await discoverCalendars.call(
			ctx,
			credentials.serverUrl as string,
			credentials.username as string,
		);
	} catch (error) {
		const diagnostic = calendarDiagnostic(error);
		throw Object.assign(
			new NodeOperationError(ctx.getNode(), new Error(diagnostic.cause), {
				description: diagnostic.description,
			}),
			// n8n otherwise replaces connection codes with its generic message.
			{ message: diagnostic.message },
		);
	}
}

export async function calendarOptions(ctx: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
	const calendars = await loadCalendars(ctx);
	if (!calendars.length)
		return [
			{
				name: 'No Calendars Found — Check Server URL, Calendar Permissions and Allow/Block Lists',
				value: '',
			},
		];
	// Writable calendars first, and read-only ones marked: a shared calendar or a
	// subscribed feed looks identical otherwise, and writing to one fails with a
	// bare 403.
	return [...calendars]
		.sort((a, b) => Number(a.readOnly ?? false) - Number(b.readOnly ?? false))
		.map((c) => ({
			name: c.readOnly ? `🔒 ${c.displayName} (Read-Only)` : c.displayName,
			value: c.url,
		}));
}
