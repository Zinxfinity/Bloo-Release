// Saves partner servers' icons for the website's Partners section.
//
//   node scripts/fetch-partner-icons.mjs afterlife=afterlife fluxerlist=fluxlist
//
// Each argument is <file name>=<invite code>. Fluxer's invite lookup is
// public, so this needs no login or bot token: it reads the server's icon
// hash from GET /invites/<code>, then downloads the icon from Fluxer's CDN
// to website/assets/partners/<file name>.webp.
//
// The site uses these saved copies rather than linking to Fluxer's CDN, so
// visitors' browsers never contact Fluxer, and a partner changing their icon
// can't break the page. Re-run this when a partner changes their picture.
// Use a vanity invite (fluxer.gg/<name>) where the server has one, since
// other invites can expire.
import { mkdirSync, writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'website', 'assets', 'partners');
const API = 'https://api.fluxer.app';
const CDN = 'https://fluxerusercontent.com';
const SIZE = 128; // shown at 48px, so this covers 2x screens

const pairs = process.argv.slice(2).map(a => a.split('='));
if (!pairs.length || pairs.some(p => p.length !== 2 || !/^[a-z0-9-]+$/.test(p[0]) || !/^[A-Za-z0-9_-]+$/.test(p[1]))) {
  console.log('Usage: node scripts/fetch-partner-icons.mjs <file-name>=<invite-code> [...]');
  process.exit(1);
}

mkdirSync(OUT, { recursive: true });
let failed = 0;
for (const [file, code] of pairs) {
  try {
    const inv = await fetch(`${API}/invites/${code}`).then(r => (r.ok ? r.json() : Promise.reject(new Error(`invite ${code}: HTTP ${r.status}`))));
    const g = inv.guild;
    if (!g?.icon) throw new Error(`${g?.name ?? code} has no icon`);
    // Animated icons have an "a_" hash; the .webp is still a still frame.
    const res = await fetch(`${CDN}/icons/${g.id}/${g.icon}.webp?size=${SIZE}`);
    if (!res.ok) throw new Error(`icon: HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    writeFileSync(join(OUT, `${file}.webp`), buf);
    console.log(`${file}.webp  ${g.name} (${g.id}), ${buf.length} bytes`);
  } catch (e) {
    failed++;
    console.error(`${file}: ${e.message}`);
  }
}
process.exit(failed ? 1 : 0);
