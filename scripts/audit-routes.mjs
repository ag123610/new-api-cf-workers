/**
 * Diff every API call the bundled dashboard makes against the routes the Worker
 * registers, and report calls with no matching route.
 *
 * This exists because the frontend in public/ is a prebuilt bundle for the Go
 * backend: nothing in the build fails when a route is missing here, the request
 * just 404s at runtime and the UI shows a generic "unexpected error". That is how
 * "Not Found: /api/user/3/" (a trailing slash Hono treats as a distinct path)
 * shipped unnoticed. Run this after re-fetching public/ or touching the routers.
 *
 * Usage: node scripts/audit-routes.mjs
 * Exits 1 if anything is unmatched, so it can gate a deploy.
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');

// ---------------------------------------------------------------- frontend
const calls = new Map(); // "METHOD /path" -> bundle it came from

function addCall(method, rawPath, file) {
  let p = rawPath.split('?')[0];
  if (!p.startsWith('/api/') && !p.startsWith('/v1') && !p.startsWith('/pg/')) return;
  // `${id}` → a single-segment placeholder
  p = p.replace(/\$\{[^}]*\}/g, ':p');
  const key = `${method.toUpperCase()} ${p}`;
  if (!calls.has(key)) calls.set(key, file);
}

const jsDirs = ['public/static/js', 'public/static/js/async'].filter((d) =>
  existsSync(join(root, d))
);
for (const d of jsDirs) {
  for (const f of readdirSync(join(root, d)).filter((x) => x.endsWith('.js'))) {
    const src = readFileSync(join(root, d, f), 'utf8');
    // The bundle's axios wrapper: FH.get("/api/..."), FH.post(`/api/...${x}`)
    for (const m of src.matchAll(/FH\.(get|put|post|delete|patch)\(\s*[`"']([^`"']+)/g)) {
      addCall(m[1], m[2], f);
    }
    // Bare fetch("/api/...", { method: "POST" })
    for (const m of src.matchAll(/fetch\(\s*[`"'](\/(?:api|v1|pg)\/[^`"']+)[`"']\s*(?:,\s*\{([^}]*))?/g)) {
      const method = /method\s*:\s*["'](\w+)["']/.exec(m[2] || '')?.[1] || 'GET';
      addCall(method, m[1], f);
    }
  }
}

// ---------------------------------------------------------------- backend
const routes = [];
for (const [file, varName, prefix] of [
  ['src/router/api.ts', 'apiRouter', '/api'],
  ['src/router/relay.ts', 'relayRouter', ''],
]) {
  const src = readFileSync(join(root, file), 'utf8');
  const re = new RegExp(`${varName}\\.(get|put|post|delete|patch|all)\\(\\s*['"]([^'"]+)['"]`, 'g');
  for (const m of src.matchAll(re)) {
    routes.push({ method: m[1].toUpperCase(), path: prefix + m[2] });
  }
}

/**
 * Does a registered route pattern match a concrete call path?
 * Trailing slash is significant: Hono treats /a/b and /a/b/ as different paths.
 */
function matches(routePath, callPath) {
  if (routePath.endsWith('/') !== callPath.endsWith('/')) return false;
  const r = routePath.split('/').filter(Boolean);
  const c = callPath.split('/').filter(Boolean);
  const star = r.indexOf('*');
  if (star >= 0) return c.length >= star && r.slice(0, star).every((s, i) => seg(s, c[i]));
  if (r.length !== c.length) return false;
  return r.every((s, i) => seg(s, c[i]));
}
function seg(routeSeg, callSeg) {
  if (routeSeg === undefined || callSeg === undefined) return false;
  if (routeSeg === '*') return true;
  if (routeSeg.startsWith(':')) return true;
  // The caller had a variable here, so only a param route can match.
  if (callSeg === ':p') return false;
  return routeSeg === callSeg;
}

// ---------------------------------------------------------------- report
const missing = [];
for (const [call, file] of [...calls].sort()) {
  const [method, path] = call.split(' ');
  if (!routes.some((r) => r.method === method && matches(r.path, path))) {
    missing.push([call, file]);
  }
}

console.log(`frontend calls: ${calls.size}`);
console.log(`backend routes: ${routes.length}`);
if (!missing.length) {
  console.log('\nall dashboard calls have a matching route');
  process.exit(0);
}
console.log(`\nNO MATCHING ROUTE (${missing.length}):`);
for (const [call, file] of missing) console.log(`  ${call}\n      (${file})`);
process.exit(1);
