/**
 * Run wrangler against wrangler.local.jsonc when it exists.
 *
 * The committed wrangler.jsonc carries placeholder resource ids so a fork can
 * fill in its own. A working deployment keeps its real ids in
 * wrangler.local.jsonc, which is gitignored — this wrapper picks that up so
 * `npm run deploy` and friends behave the same either way.
 *
 * Usage: node scripts/wrangler.mjs <any wrangler args>
 */
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const local = join(root, 'wrangler.local.jsonc');
const args = process.argv.slice(2);

// Respect an explicit --config the caller passed.
if (existsSync(local) && !args.some((a) => a === '--config' || a === '-c' || a.startsWith('--config='))) {
  args.push('--config', local);
}

const child = spawn(process.execPath, [join(root, 'node_modules/wrangler/bin/wrangler.js'), ...args], {
  cwd: root,
  stdio: 'inherit',
});
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 0);
});
