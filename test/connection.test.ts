import { NodeApiError } from 'n8n-workflow';
import { describe, expect, it, vi } from 'vitest';
import { CalDavApi } from '../credentials/CalDavApi.credentials';
import { IcsFeedApi } from '../credentials/IcsFeedApi.credentials';
import { CalDav } from '../nodes/CalDav/CalDav.node';
import { calDavServer, event, in2027, oneHour, work } from './server';

describe('the CalDAV credential', () => {
	const login = { serverUrl: 'https://dav.example.org/', username: 'me', password: 'secret' };
	const send = (settings: Record<string, unknown>, request = {}) =>
		new CalDavApi().authenticate({ ...login, ...settings } as any, {
			url: login.serverUrl,
			...request,
		});
	it.each([
		['nothing was set, as in older credentials', {}, {}, 60000],
		['a longer time was set', { timeout: 120 }, {}, 120000],
		['a trigger has less time', { timeout: 120 }, { timeout: 35000 }, 35000],
		['the user wants to wait even less', { timeout: 5 }, { timeout: 35000 }, 5000],
		['the setting makes no sense', { timeout: 0 }, {}, 60000],
	])('limits the wait if %s', async (_name, settings, request, expected) => {
		expect((await send(settings, request)).timeout).toBe(expected);
	});
	it('checks certificates unless that was turned off', async () => {
		expect((await send({})).skipSslCertificateValidation).toBeUndefined();
		expect((await send({ ignoreSSLIssues: false })).skipSslCertificateValidation).toBeUndefined();
		expect((await send({ ignoreSSLIssues: true })).skipSslCertificateValidation).toBe(true);
		expect(new CalDavApi().test.request.skipSslCertificateValidation).toContain('ignoreSSLIssues');
	});
	it('still sends user name and password', async () => {
		const { headers } = await send({}, { headers: { Depth: '1' } });
		expect(headers).toEqual({ Depth: '1', Authorization: 'Basic bWU6c2VjcmV0' });
	});
});

describe('a server that does not answer', () => {
	const connect = (code: string, wrap = (error: Error): Error => error) => {
		const dav = calDavServer();
		dav.context.helpers.httpRequestWithAuthentication = async () => {
			throw wrap(Object.assign(new Error('connect to 10.0.0.1 failed'), { code }));
		};
		return dav.run('getAll', in2027);
	};
	it.each(['ECONNABORTED', 'ETIMEDOUT'])('is explained after %s', async (code) => {
		await expect(connect(code)).rejects.toMatchObject({
			message: `CalDAV connection failed (${code}).`,
			description: expect.stringContaining('raise Timeout in the CalDAV credential'),
		});
	});
	it('is explained in the same way if n8n has wrapped the error', async () => {
		const { getNode } = calDavServer().context;
		const wrap = (error: Error) => new NodeApiError(getNode() as any, error as any);
		await expect(connect('ECONNABORTED', wrap)).rejects.toMatchObject({
			message: 'CalDAV connection failed (ECONNABORTED).',
			description: expect.stringContaining('raise Timeout'),
		});
	});
	it.each([
		'DEPTH_ZERO_SELF_SIGNED_CERT',
		'SELF_SIGNED_CERT_IN_CHAIN',
		'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
	])('is explained after %s', async (code) => {
		await expect(connect(code)).rejects.toMatchObject({
			message: `CalDAV connection failed (${code}).`,
			description: expect.stringContaining('Ignore SSL Issues'),
		});
	});
	it('keeps the message for everything else', async () => {
		await expect(connect('ECONNREFUSED')).rejects.toThrow(/connection|refused|failed/i);
	});
});

it('says which input item failed', async () => {
	const dav = calDavServer({ files: { [work + 'a.ics']: event('a', ...oneHour) } });
	const uids = ['a', 'missing'];
	const execute = new CalDav().execute.call({
		...dav.context,
		getInputData: () => uids.map(() => ({ json: {} })),
		getNodeParameter: (name: string, item: number, fallback: unknown) =>
			({ resource: 'event', operation: 'export', calendar: work, uid: uids[item] })[name] ??
			fallback,
	} as any);
	await expect(execute).rejects.toMatchObject({
		message: 'Event was not found in this calendar.',
		context: { itemIndex: 1 },
	});
});

describe('the test of an ICS feed credential', () => {
	const secret = 'https://feeds.example.org/s3cr3t/basic.ics';
	const feed = event('a', ...oneHour) + event('b', ...oneHour);
	const check = async (feedUrl: string, ...answers: unknown[]) => {
		const request = vi.fn();
		for (const answer of answers) request.mockResolvedValueOnce(answer);
		const { icsFeedApiTest } = new CalDav().methods.credentialTest;
		const result = await icsFeedApiTest.call({ helpers: { request } } as any, {
			data: { feedUrl },
		});
		return { ...result, request };
	};
	it('is linked to the credential', () => {
		const entry = new CalDav().description.credentials!.find(({ name }) => name === 'icsFeedApi');
		expect(entry?.testedBy).toBe('icsFeedApiTest');
		expect(new IcsFeedApi()).not.toHaveProperty('test');
	});
	it('reads the feed once and counts its events', async () => {
		const { status, message, request } = await check(secret, {
			statusCode: 200,
			headers: {},
			body: feed,
		});
		expect([status, message]).toEqual(['OK', 'The feed can be read. Events and series in it: 2.']);
		expect(request).toHaveBeenCalledTimes(1);
		expect(request.mock.calls[0][0]).toMatchObject({
			uri: secret,
			followRedirect: false,
			simple: false,
		});
	});
	it.each([
		'http://feeds.example.org/a.ics',
		'https://127.0.0.1/a.ics',
		'https://nas.local/a.ics',
		'',
	])('sends nothing to %o', async (feedUrl) => {
		const { status, request } = await check(feedUrl);
		expect(status).toBe('Error');
		expect(request).not.toHaveBeenCalled();
	});
	it.each([
		['a redirect to an internal address', 302, { location: 'https://169.254.169.254/' }, ''],
		['a missing feed', 404, {}, 'secret page'],
		['a web page', 200, {}, '<html>login</html>'],
	])('explains %s without the address', async (_name, statusCode, headers, body) => {
		const { status, message, request } = await check(secret, { statusCode, headers, body });
		expect(status).toBe('Error');
		expect(message).not.toMatch(/s3cr3t|example|169|secret page|login</);
		expect(request).toHaveBeenCalledTimes(1);
	});
});
