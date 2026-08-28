/**
 * Patch the prebuilt admin UI in public/.
 *
 * public/ is downloaded verbatim by scripts/fetch-public.sh, so any hand edit to
 * a minified bundle is lost the moment those files are re-fetched. Every local
 * customisation lives here instead: run `node scripts/patch-public.mjs` after a
 * fetch and the same edits reapply.
 *
 * Each patch is idempotent — it checks for the already-patched text first — so
 * running this twice is harmless, and it fails loudly if an anchor string is
 * missing (which means upstream changed the bundle and the patch needs review).
 *
 * Set SITE_NAME / HERO_HEADLINE / HERO_SUBTITLE below to rebrand a deployment.
 * The header and document.title also come from the SystemName option at runtime;
 * these are the pre-hydration values shown on first paint.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const SITE_NAME = process.env.SITE_NAME || 'New API';
const HERO_HEADLINE = process.env.HERO_HEADLINE || '通过统一接口，接入海量模型。';
const HERO_SUBTITLE =
  process.env.HERO_SUBTITLE ||
  '通过统一、标准的接口协议接入海量模型。承载 AI 应用，高效管理数字资产，连接未来。';

let applied = 0;
let skipped = 0;

/**
 * Replace `from` with `to` in `file`, or no-op if the patch is already applied.
 *
 * A removal passes `to: ''`. Presence of `to` can't be the "already done" test
 * in that case (every string contains the empty string), so absence of `from` is
 * what counts: if the anchor is gone the edit has already happened.
 */
function patch(file, label, from, to) {
  const path = join(root, file);
  const src = readFileSync(path, 'utf8');
  const done = to === '' ? !src.includes(from) : src.includes(to);
  if (done) {
    console.log(`  --  ${label} (already patched)`);
    skipped++;
    return;
  }
  if (!src.includes(from)) {
    throw new Error(`anchor not found for "${label}" in ${file} — upstream bundle changed`);
  }
  writeFileSync(path, src.split(from).join(to));
  console.log(`  ok  ${label}`);
  applied++;
}

const HTML = 'public/index.html';

// --- Stop Chrome offering to translate the page -----------------------------
// The dashboard ships English i18n keys as fallbacks, so Chrome sees an
// `lang="en"` document full of Chinese and machine-translates the leftovers,
// mangling the UI. `<meta name="google" content="notranslate">` plus
// translate="no" on the app root is exactly what upstream deployments use: it
// also removes the translate button from the address bar.
patch(
  HTML,
  'meta google=notranslate',
  '    <meta name="viewport" content="width=device-width, initial-scale=1.0" />\n',
  '    <meta name="viewport" content="width=device-width, initial-scale=1.0" />\n' +
    '    <meta name="google" content="notranslate" />\n'
);
patch(HTML, 'root translate=no', '<div id="root"></div>', '<div id="root" translate="no" class="notranslate"></div>');

// --- Site name -------------------------------------------------------------
// The header and document.title come from /api/status system_name at runtime;
// these two are the pre-hydration values shown on first paint.
patch(HTML, 'document title', '<title>TanStudio</title>', `<title>${SITE_NAME}</title>`);
patch(HTML, 'meta title', '<meta name="title" content="TanStudio" />', `<meta name="title" content="${SITE_NAME}" />`);

const LANDING = 'public/static/js/async/6357.1e7c28168f.js';

// Footer credit line: the "New API" link text.
patch(LANDING, 'footer site name', 't("New API")', `"${SITE_NAME}"`);

// --- Homepage hero ---------------------------------------------------------
// Headline. Hardcoded rather than routed through i18n so it reads the same
// whatever locale the browser asks for.
patch(
  LANDING,
  'hero headline',
  't("Are you afraid of being left behind")," ",(0,s.jsx)("span",{className:"bg-gradient-to-r from-blue-400 via-violet-400 to-purple-500 bg-clip-text text-transparent",children:t("by the era")}),"？",t("AI era is right here!")',
  JSON.stringify(HERO_HEADLINE)
);

// Subtitle: drop the orange/red "simplest relay" pitch for the neutral
// upstream copy, in plain muted body text (no bold, no inline colour).
patch(
  LANDING,
  'hero subtitle',
  '(0,s.jsxs)("p",{className:"landing-animate-fade-up mt-5 max-w-xl text-xl leading-relaxed opacity-0 font-bold md:text-2xl",style:{animationDelay:"120ms",color:"#f97316"},children:[t("We have adaptive interface, the")," ",(0,s.jsx)("span",{className:"text-3xl md:text-4xl font-extrabold text-red-500",children:t("simplest")})," ",t("configuration relay on the market")]})',
  '(0,s.jsx)("p",{className:"landing-animate-fade-up text-muted-foreground mt-5 max-w-xl text-lg leading-relaxed opacity-0",style:{animationDelay:"120ms"},children:' +
    JSON.stringify(HERO_SUBTITLE) +
    '})'
);

// --- Wallet: drop the third-party "Quick Recharge" block --------------------
// The bundled wallet page hardcodes an amount-button grid whose empty state is a
// link to the upstream author's own store (https://9.plus/shop/tanstudio). This
// deployment sells nothing and takes no payments, so that block only pointed the
// operator at a stranger's shop. The redemption-code input, order history and
// balance summary below it are untouched — a self-issued redemption code is
// still the way to top up.
const WALLET = 'public/static/js/async/5741.8bf160bb98.js';
patch(WALLET, 'wallet quick-recharge block', "(0,t.jsxs)(\"div\",{className:\"space-y-2.5 sm:space-y-3\",children:[(0,t.jsx)(k.J,{className:\"text-muted-foreground text-xs font-medium tracking-wider uppercase\",children:j(\"Quick Recharge\")}),N?(0,t.jsx)(\"div\",{className:\"grid grid-cols-2 gap-1.5 sm:gap-3 md:grid-cols-4\",children:Array.from({length:7}).map((e,a)=>(0,t.jsx)(x.E,{className:\"h-[72px] rounded-lg\"},a))}):b.length>0?(0,t.jsx)(\"div\",{className:\"grid grid-cols-2 gap-1.5 sm:gap-3 md:grid-cols-4\",children:b.map(e=>(0,t.jsxs)(u.$,{variant:\"outline\",className:\"flex min-h-16 flex-col items-center justify-center rounded-lg px-3 py-2.5 whitespace-normal sm:min-h-[72px] sm:p-4\",onClick:()=>{e.link?window.open(e.link,\"_blank\"):$.oR.error(j(\"Recharge link not configured\"))},disabled:!e.link,children:[(0,t.jsx)(\"div\",{className:\"text-base font-semibold sm:text-lg\",children:e.amount_label}),(0,t.jsx)(\"div\",{className:\"text-muted-foreground mt-1 text-xs\",children:j(\"Click to recharge\")})]},e.id))}):(0,t.jsxs)(\"div\",{className:\"text-muted-foreground text-sm\",children:[j(\"Click here to purchase redemption code\"),\" \",(0,t.jsx)(\"a\",{href:\"https://9.plus/shop/tanstudio\",target:\"_blank\",rel:\"noopener noreferrer\",className:\"text-primary font-medium underline underline-offset-4 hover:text-primary/80\",children:\"https://9.plus/shop/tanstudio\"}),\" \",j(\"Different codes correspond to different quotas. After purchase, enter the code below.\")]})]})" + ',', '');

console.log(`\npatch-public: ${applied} applied, ${skipped} already present`);
