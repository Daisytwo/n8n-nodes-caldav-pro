// Installs the published version in a real n8n, updates it to this build and runs the same saved
// workflows before and after. Usage, with n8n in any folder and port 5232 free:
//   N8N_BIN=<folder>/node_modules/.bin/n8n bash scripts/radicale.sh scripts/n8n.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const serverUrl = 'http://127.0.0.1:5232/';
const [username, password] = ['fixture', 'local-fixture'];
const root = mkdtempSync(join(tmpdir(), 'caldav-n8n-'));
const packages = join(root, '.n8n', 'nodes');
mkdirSync(packages, { recursive: true });
// n8n creates this file as well. Without it, npm would install into a folder above.
writeFileSync(join(packages, 'package.json'), '{ "name": "installed-nodes", "private": true }');
const run = (command, args, cwd = root) =>
	execFileSync(command, args, {
		cwd,
		encoding: 'utf8',
		maxBuffer: 1e9,
		stdio: ['ignore', 'pipe', 'inherit'],
		env: {
			...process.env,
			N8N_USER_FOLDER: root,
			N8N_ENCRYPTION_KEY: 'local-fixture',
			N8N_DIAGNOSTICS_ENABLED: 'false',
			N8N_LOG_LEVEL: 'info',
			TZ: 'UTC',
		},
	});
const n8n = (...args) => run(process.env.N8N_BIN, args);
const install = (what) => {
	run(
		'npm',
		['install', '--no-audit', '--no-fund', '--omit=dev', '--legacy-peer-deps', what],
		packages,
	);
	return JSON.parse(run('npm', ['ls', '--json'], packages)).dependencies['n8n-nodes-caldav-pro']
		.version;
};
const load = (command, data) => {
	const file = join(root, 'import.json');
	writeFileSync(file, JSON.stringify(data));
	n8n(command, `--input=${file}`);
};

const calendar = `${serverUrl}${username}/n8n-${process.pid}/`;
const created = await fetch(calendar, {
	method: 'MKCALENDAR',
	headers: { Authorization: 'Basic ' + btoa(`${username}:${password}`) },
});
assert.equal(created.status, 201);

/** A workflow that stores one series, reads its dates and cancels one of them in a preview. */
function workflow(typeVersion) {
	const step = (name, parameters) => ({
		id: name,
		name,
		type: 'n8n-nodes-caldav-pro.calDav',
		typeVersion,
		position: [0, 0],
		parameters: { resource: 'event', calendar, ...parameters },
		credentials: { calDavApi: { id: 'dav', name: 'Radicale' } },
	});
	const nodes = [
		{
			id: 'Start',
			name: 'Start',
			type: 'n8n-nodes-base.manualTrigger',
			typeVersion: 1,
			position: [0, 0],
			parameters: {},
		},
		step('Save', {
			operation: 'upsert',
			externalId: `v${typeVersion}`,
			summary: 'Saved by n8n',
			start: '2027-03-24T10:00:00',
			end: '2027-03-24T11:00:00',
			entireSeries: true,
			additionalFields: { rrule: 'FREQ=WEEKLY;COUNT=2', location: 'Berlin' },
		}),
		step('Read', {
			operation: 'getAll',
			timeRange: 'custom',
			timeMin: '2027-03-01',
			timeMax: '2027-05-01',
			returnAll: true,
		}),
		step('Cancel', {
			operation: 'delete',
			eventUrl: '={{ $json.url }}',
			recurrenceId: '={{ $json.recurrenceId }}',
			dryRun: true,
		}),
	];
	const names = nodes.map(({ name }) => name);
	return {
		id: `caldav${typeVersion}`,
		name: `Node version ${typeVersion}`,
		active: false,
		settings: { timezone: 'Europe/Berlin' },
		nodes,
		connections: Object.fromEntries(
			names
				.slice(0, -1)
				.map((name, i) => [name, { main: [[{ node: names[i + 1], type: 'main', index: 0 }]] }]),
		),
	};
}
/** Execute a saved workflow and return what its steps put out. */
function execute(typeVersion) {
	const output = n8n('execute', `--id=caldav${typeVersion}`, '--rawOutput');
	const { runData } = JSON.parse(output.slice(output.search(/^\{$/m))).data.resultData;
	const items = (name) => runData[name][0].data.main[0].map(({ json }) => json);
	const own = items('Read').filter(({ uid }) => uid === `v${typeVersion}`);
	return {
		dates: own.map(({ summary, location, startLocal }) => [summary, location, startLocal]),
		previews: items('Cancel').map(({ dryRun, wouldAffect }) => [dryRun, wouldAffect]),
	};
}
const expected = [
	['Saved by n8n', 'Berlin', '2027-03-24T10:00:00+01:00'],
	['Saved by n8n', 'Berlin', '2027-03-31T10:00:00+02:00'],
];
try {
	const before = install('n8n-nodes-caldav-pro@latest');
	load('import:credentials', [
		{ id: 'dav', name: 'Radicale', type: 'calDavApi', data: { serverUrl, username, password } },
	]);
	load('import:workflow', [workflow(1), workflow(2)]);
	for (const version of [1, 2]) assert.deepEqual(execute(version).dates, expected);
	console.log(`OK  Saved workflows run with ${before}`);

	const [{ filename }] = JSON.parse(
		run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', root], process.cwd()),
	);
	install(join(root, filename));
	for (const version of [1, 2]) assert.deepEqual(execute(version).dates, expected);
	console.log('OK  The same workflows run after the update');

	load('import:workflow', [workflow(3)]);
	const { dates, previews } = execute(3);
	assert.deepEqual(dates, expected);
	assert.ok(
		previews.length >= 2 && previews.every(([dry, scope]) => dry && scope === 'occurrence'),
	);
	console.log('OK  A new workflow runs with node version 3');
} finally {
	rmSync(root, { recursive: true, force: true });
}
