// v0.40.0 — caller-set fields ride on panel rows in both views, unchanged,
// and change nothing the panel draws. Pure: no vscode mock.
const { buildRows } = require('../panel');
const { buildHosts } = require('../hosts');

const STATUS_MAP = { 'working': { codicon: 'loading~spin', color: 'terminal.ansiCyan' } };
const displayStatusKey = m => m.status ?? null;
const NOW = Date.parse('2026-10-16T12:00:00.000Z');
const opts = { statusMap: STATUS_MAP, displayStatusKey, now: NOW };

let fails = 0;
const check = (label, cond, got) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `  → ${JSON.stringify(got)}`}`);
  if (!cond) fails++;
};

const base = { status: 'working', createdAt: '2026-10-16T11:00:00.000Z' };
const fields = { done: '45', total: '120' };
const [withFields] = buildRows({ imp: { ...base, fields, fieldsChangedAt: '2026-10-16T11:59:00.000Z' } }, opts);
const [without] = buildRows({ imp: { ...base } }, opts);

check('a Terminals row carries the fields as given', JSON.stringify(withFields.fields) === JSON.stringify(fields), withFields);
check('a row that never set fields carries null', without.fields === null, without);
const { fields: _a, ...drawnWith } = withFields;
const { fields: _b, ...drawnWithout } = without;
check('fields change nothing the panel draws', JSON.stringify(drawnWith) === JSON.stringify(drawnWithout), [drawnWith, drawnWithout]);

const [host] = buildHosts({ hosts: [{ name: 'box', ok: true, terminals: [
  { name: 'imp', live: true, ...base, fields },
  { name: 'plain', live: true, ...base, fields: null },
] }] }, opts);
const byName = Object.fromEntries(host.rows.map(r => [r.name, r]));
check('an All hosts row carries its /list fields', JSON.stringify(byName.imp.fields) === JSON.stringify(fields), byName.imp);
check('…and null when the /list row has none', byName.plain.fields === null, byName.plain);

console.log(fails ? `\n${fails} FAILURE(S)` : '\nall green');
process.exit(fails ? 1 : 0);
