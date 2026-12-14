import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { transform } from 'esbuild';

const source = await readFile(new URL('../src/admin-page.ts', import.meta.url), 'utf8');
const { code } = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' });
const { platformReport } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));

test('registration report is newest first, includes delivery state and escapes member data', async () => {
 let query, offset;
 const db = { prepare(sql) {
  query = sql;
  return { bind(n) { offset = n; return { raw: async () => [
   ['2026-12-14 10:00:00', 'member@example.com', '<unsafe>', 'member-1', 'pending', 2, null, 'PROVIDER_HTTP_503', null]
  ] }; } };
 }};
 const html = await platformReport(db, 'registrations', 2);
 assert.match(query, /ORDER BY u\.created_at DESC,u\.id LIMIT 26 OFFSET \?/);
 assert.match(query, /o\.event_type='account\.signup\.alert\.v1'/);
 assert.equal(offset, 25);
 assert.match(html, /&lt;unsafe&gt;/);
 assert.doesNotMatch(html, /<unsafe>/);
 assert.match(html, /PROVIDER_HTTP_503/);
 assert.match(html, /not permanent login history/);
 assert.match(html, /not confirmed inbox receipt/);
 assert.doesNotMatch(html, /class="owner-action"/);
});
