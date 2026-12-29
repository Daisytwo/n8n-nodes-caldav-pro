import type { IDataObject, IExecuteFunctions } from 'n8n-workflow';
import {
	davRequest,
	etagValue,
	ifMatchHeader,
	seriesRecurrenceRule,
	type DavResponse,
} from '../GenericFunctions';
import { eventRecord } from './calendarObject';
import { httpStatus, nodeError } from './errors';
import { rethrowWriteError } from './write';

const CONTENT = { 'Content-Type': 'text/calendar; charset=utf-8' };

/** The requests and results that all write operations share for one input item. */
export class EventSession {
	readonly zone: string;
	readonly preview: boolean;
	readonly full: boolean;
	readonly user: string;

	constructor(
		readonly ctx: IExecuteFunctions,
		readonly item: number,
		readonly calendar: string,
		readonly server: string,
		user: string,
		readonly operation: string,
	) {
		this.zone = ctx.getTimezone();
		this.preview = this.param('dryRun', false) === true;
		this.full = this.param('returnFullEvent', false) === true;
		this.user = user;
	}

	param(name: string, fallback: unknown = ''): unknown {
		return this.ctx.getNodeParameter(name, this.item, fallback);
	}

	text(name: string): string {
		return String(this.param(name) ?? '').trim();
	}

	get version(): number {
		return this.ctx.getNode().typeVersion;
	}

	async read(url: string): Promise<DavResponse> {
		return davRequest
			.call(this.ctx, 'GET', url, undefined, { Accept: 'text/calendar' })
			.catch((error) => {
				if (httpStatus(error) === '404') throw new Error('Event was not found in this calendar.');
				throw nodeError(this.ctx.getNode(), error, this.item);
			});
	}

	/** Without a strong ETag, the server cannot notice a change made at the same time. */
	requireEtag(stored: DavResponse) {
		if (this.param('requireEtag', false) === true && !ifMatchHeader(stored.headers.etag))
			throw new Error(
				'The server gave no strong ETag for this event, so a change made at the same time could be lost. Nothing was written.',
			);
	}

	/** Create a file if `previous` is missing, or replace exactly the version that was read. */
	async put(
		url: string,
		raw: string,
		previous?: DavResponse,
		extra: Record<string, string> = {},
	): Promise<DavResponse> {
		const match = ifMatchHeader(previous?.headers.etag);
		const condition: Record<string, string> = !previous
			? { 'If-None-Match': '*' }
			: match
				? { 'If-Match': match }
				: {};
		return davRequest.call(this.ctx, 'PUT', url, raw, { ...CONTENT, ...condition, ...extra });
	}

	/** The same, with errors that say what to do about them. */
	async save(
		url: string,
		raw: string,
		previous?: DavResponse,
		extra?: Record<string, string>,
	): Promise<DavResponse> {
		return this.put(url, raw, previous, extra).catch((error) => {
			if (httpStatus(error) === '412')
				throw new Error(
					previous
						? 'Event was modified by someone else. Read it again before retrying.'
						: 'The destination already exists. No event was overwritten.',
				);
			return rethrowWriteError.call(this.ctx, error, this.item, new URL('.', url).href);
		});
	}

	async remove(url: string, stored: DavResponse, extra: Record<string, string> = {}) {
		const match = ifMatchHeader(stored.headers.etag);
		return davRequest.call(this.ctx, 'DELETE', url, undefined, {
			...(match ? { 'If-Match': match } : {}),
			...extra,
		});
	}

	/** What a write returns, with the saved event if that was asked for. */
	async result(
		url: string,
		response: DavResponse,
		info: IDataObject,
		occurrence = '',
	): Promise<IDataObject> {
		const etag = etagValue(response.headers.etag);
		if (!this.full) return { ...info, etag };
		try {
			const saved = await this.read(url);
			return {
				...info,
				...eventRecord(
					saved.body,
					url,
					etagValue(saved.headers.etag) ?? etag,
					this.zone,
					occurrence,
				),
				operation: this.operation,
				success: true,
				calendarUrl: new URL('.', url).href,
			} as IDataObject;
		} catch {
			// The write has committed. A failed readback must not invite a second create.
			return {
				...info,
				etag,
				success: true,
				operation: this.operation,
				warning: 'WRITE_SUCCEEDED_READBACK_FAILED',
			};
		}
	}

	/** Describe a change without making it. `occurrence` selects one date of `raw`. */
	describe(
		raw: string,
		url: string,
		action: string,
		{ occurrence = '', slot = occurrence }: { occurrence?: string; slot?: string } = {},
	): IDataObject {
		return {
			dryRun: true,
			changesApplied: false,
			operation: this.operation,
			action,
			url,
			wouldAffect: slot ? 'occurrence' : seriesRecurrenceRule(raw) ? 'entireSeries' : 'event',
			event: eventRecord(raw, url, undefined, this.zone, occurrence) as unknown as IDataObject,
			...(slot ? { recurrenceId: slot } : {}),
		};
	}
}
