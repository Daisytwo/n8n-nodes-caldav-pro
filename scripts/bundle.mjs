// Replace the compiled vendor module with a bundle of all third-party libraries and write their licenses.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { build } from 'esbuild';

// From the source rather than from the compiled file, so that the libraries' module builds are
// used. Those are smaller and do without the "globalThis" that n8n's package check refuses.
const file = 'dist/nodes/CalDav/vendor.js';
const { metafile, warnings } = await build({
	entryPoints: ['nodes/CalDav/vendor.ts'],
	outfile: file,
	allowOverwrite: true,
	bundle: true,
	platform: 'node',
	format: 'cjs',
	target: 'node20',
	legalComments: 'inline',
	metafile: true,
	logLevel: 'warning',
});
assert.equal(warnings.length, 0, 'The bundle must build without warnings');
rmSync(file + '.map', { force: true });

const [{ imports }] = Object.values(metafile.outputs);
for (const { path, external } of imports)
	assert.ok(
		external && builtinModules.includes(path.replace(/^node:/, '')),
		'Not bundled: ' + path,
	);

const packages = new Map();
function add(folder) {
	const { name, version, license, repository, author, dependencies } = JSON.parse(
		readFileSync(folder + '/package.json', 'utf8'),
	);
	if (packages.has(name + ' ' + version)) return;
	packages.set(name + ' ' + version, { name, version, license, repository, author, folder });
	// fast-xml-parser ships one file that already contains its own dependencies.
	for (const dependency of Object.keys(dependencies ?? {})) {
		const nested = `${folder}/node_modules/${dependency}`;
		add(existsSync(nested) ? nested : 'node_modules/' + dependency);
	}
}
for (const input of Object.keys(metafile.inputs)) {
	const folder = input.match(/^.*node_modules\/(?:@[^/]+\/)?[^/]+/)?.[0];
	if (folder) add(folder);
}
assert.ok(packages.size, 'The bundle must contain the libraries');
// Every license we accept, with a sentence that only its text contains.
const allowed = {
	MIT: /Permission is hereby granted, free of charge/,
	'MIT-0': /Permission is hereby granted, free of charge/,
	ISC: /Permission to use, copy, modify, and\/or distribute this software/,
	'BSD-2-Clause': /Redistribution and use in source and binary forms/,
	'BSD-3-Clause': /Redistribution and use in source and binary forms.* endorse or promote/,
	'MPL-2.0': /Mozilla Public License Version 2\.0/,
};
/** Some packages ship one file per license, such as LICENSE.MIT and LICENSE.EUPL-1.2. */
function licenseText(folder, chosen) {
	const files = readdirSync(folder).filter((f) => /^licen[sc]e/i.test(f));
	const own = files.find((f) => f.toLowerCase().endsWith('.' + chosen.toLowerCase())) ?? files[0];
	return own && readFileSync(folder + '/' + own, 'utf8').trim();
}
const mit = `Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;
const sections = [...packages.values()]
	.sort((a, b) => (a.name + a.version < b.name + b.version ? -1 : 1))
	.map(({ name, version, license, repository, author, folder }) => {
		// Of a choice of licenses, the first one applies.
		const chosen = license.replace(/^\((.+?) OR .*\)$/, '$1');
		assert.ok(allowed[chosen], name + ' has an unexpected license: ' + license);
		let text = licenseText(folder, chosen);
		if (!text) {
			assert.ok(chosen === 'MIT' && author, name + ' has no license text and no author');
			text = `The release declares the MIT License but contains no license text.\nAuthor: ${author.name ?? author}\n\n${mit}`;
		}
		assert.match(text.replace(/\s+/g, ' '), allowed[chosen], `${name}: not the text of ${chosen}`);
		const url = typeof repository === 'string' ? repository : repository?.url;
		return [
			`${name} ${version}`,
			`License: ${chosen}`,
			`Source: https://www.npmjs.com/package/${name}/v/${version}${url ? ' and ' + url : ''}`,
			'',
			text,
		].join('\n');
	});
writeFileSync(
	'THIRD_PARTY_LICENSES.txt',
	[
		'dist/nodes/CalDav/vendor.js contains the following libraries. It is built from their unmodified releases.',
		...sections,
	].join('\n\n' + '='.repeat(80) + '\n\n') + '\n',
);
console.log(`Bundled ${packages.size} libraries into ${file}`);
