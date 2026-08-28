/**
 * Summarise `wrangler tail --format json` output: CPU time, wall time and
 * outcome per request. The Workers Free plan allows 10 ms of CPU per request,
 * so this is how you check a change actually fits the budget in production
 * rather than guessing from wall-clock latency (which is dominated by network
 * and D1 round-trips and tells you nothing about CPU).
 *
 * Usage:
 *   npx wrangler tail --format json > .tmp/tail.json    # in one shell
 *   node scripts/tail-stats.mjs .tmp/tail.json [pathFilter]
 */
import { readFileSync } from 'node:fs';

const file = process.argv[2] || '.tmp/tail.json';
const filter = process.argv[3] || '';

/**
 * wrangler tail emits pretty-printed JSON objects back to back, which is not
 * valid JSON as a whole. Split on brace depth, ignoring braces inside strings.
 */
function splitObjects(text) {
  const out = [];
  let depth = 0;
  let start = -1;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
      continue;
    }
    if (c === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (c === '}') {
      depth--;
      if (depth === 0 && start >= 0) {
        try {
          out.push(JSON.parse(text.slice(start, i + 1)));
        } catch {
          /* partial frame at the tail of the file */
        }
        start = -1;
      }
    }
  }
  return out;
}

const events = splitObjects(readFileSync(file, 'utf8')).filter((o) => o.event?.request);

const rows = [];
for (const o of events) {
  const path = new URL(o.event.request.url).pathname;
  if (filter && !path.includes(filter)) continue;
  rows.push({ path, cpu: o.cpuTime ?? 0, wall: o.wallTime ?? 0, outcome: o.outcome, status: o.event.response?.status });
}

if (!rows.length) {
  console.log(`no request events in ${file}${filter ? ` matching "${filter}"` : ''}`);
  process.exit(0);
}

for (const r of rows) {
  console.log(
    `cpu=${String(r.cpu).padStart(3)}ms wall=${String(r.wall).padStart(4)}ms ${r.outcome} ${r.status ?? '-'} ${r.path}`
  );
}

// Per-path CPU summary: the Free plan budget is per request, so the max matters
// more than the mean.
const byPath = new Map();
for (const r of rows) {
  if (!byPath.has(r.path)) byPath.set(r.path, []);
  byPath.get(r.path).push(r.cpu);
}
console.log('\npath                                  n   med   max   budget');
for (const [path, cpus] of [...byPath].sort()) {
  cpus.sort((a, b) => a - b);
  const med = cpus[Math.floor(cpus.length / 2)];
  const max = cpus.at(-1);
  const verdict = max <= 10 ? 'ok (<=10ms)' : 'OVER 10ms';
  console.log(
    `${path.padEnd(36)} ${String(cpus.length).padStart(2)}  ${String(med).padStart(4)}  ${String(max).padStart(4)}   ${verdict}`
  );
}

const bad = rows.filter((r) => r.outcome !== 'ok');
console.log(`\nnon-ok outcomes: ${bad.length}${bad.length ? ' -> ' + bad.map((b) => b.outcome).join(', ') : ''}`);
