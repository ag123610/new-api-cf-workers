/**
 * Build the fake upstream as a Cloudflare Pages project.
 *
 * Why Pages and not a second Worker: a Worker's subrequest to another Worker on
 * the same workers.dev zone is refused by Cloudflare with error 1042, so the
 * deployed gateway cannot call a fake upstream that lives on the same
 * subdomain. pages.dev is a different zone, so it works. (Real upstreams like
 * api.openai.com are unaffected — this only ever bit the test harness.)
 *
 * Emits .fake-pages/ in Pages "advanced mode": a _worker.js directory whose
 * index.js may import sibling ES modules.
 *
 * Usage:
 *   node scripts/build-fake-pages.mjs
 *   npx wrangler pages deploy .fake-pages --project-name new-api-fake-upstream
 */
import { mkdirSync, copyFileSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, '.fake-pages', '_worker.js');

rmSync(join(root, '.fake-pages'), { recursive: true, force: true });
mkdirSync(out, { recursive: true });

copyFileSync(join(root, 'scripts/lib/fake-protocol.mjs'), join(out, 'fake-protocol.mjs'));

// The Worker entry imports from ./lib/ ; in the Pages bundle the module sits
// next to it instead.
const entry = readFileSync(join(root, 'scripts/fake-upstream.worker.mjs'), 'utf8').replace(
  "from './lib/fake-protocol.mjs'",
  "from './fake-protocol.mjs'"
);
writeFileSync(join(out, 'index.js'), entry);

console.log('built .fake-pages/_worker.js (index.js + fake-protocol.mjs)');
