// ─── Team role emblems ────────────────────────────────────────────────────────
// Emblems for team badges, drawn here as SVG. Chosen 2026-11-12:
//
//   active  a laurel wreath in the role's colours, tied with a ribbon, around
//           a medallion with a white symbol
//   former  the same medallion in silver with one laurel branch: half the
//           honour, now past
//
// The symbols are game-icons.net icons by Lorc (CC BY 3.0) in
// assets/team-symbols, picked 2026-11-16. Anything showing an emblem carries
// TEAM_ICON_CREDIT. The laurel and medallion are Bloo's own.
//
// `compact` drops the laurel and fills the space with the medallion, for the
// small pills on rank cards, where a laurel would shrink the symbol too far.
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const W = '#ffffff';
export const TEAM_ICON_CREDIT = 'Icons: game-icons.net (CC BY 3.0)';
export const TEAM_PALETTES = {
  developer: { A: '#c4b5fd', B: '#6d28d9', C: '#8b5cf6' },
  admin: { A: '#fca5a5', B: '#b91c1c', C: '#ef4444' },
  staff: { A: '#7dd3fc', B: '#0369a1', C: '#0ea5e9' },
  eco_admin: { A: '#fde68a', B: '#b45309', C: '#f59e0b' },
  beta: { A: '#5eead4', B: '#0f766e', C: '#14b8a6' },
};
const SILVER = { A: '#e2e8f0', B: '#64748b', C: '#94a3b8' };

// White symbols on the medallion, centred on (32, 31): a game-icons.net
// icon (512 units) fitted into a 21-unit square.
const SYMBOL_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'team-symbols');
const SYMBOL_FILES = { developer: 'gear-hammer', admin: 'crown', staff: 'checked-shield', eco_admin: 'scales', beta: 'fizzing-flask' };
function loadSymbol(file, s = 21) {
  try {
    const inner = readFileSync(join(SYMBOL_DIR, `${file}.svg`), 'utf8')
      .replace(/^.*?<svg[^>]*>/s, '').replace(/<\/svg>\s*$/, '')
      .replace('<path d="M0 0h512v512H0z"/>', '')
      .replace(/fill="#fff(fff)?"/g, `fill="${W}"`);
    return `<svg x="${32 - s / 2}" y="${31 - s / 2}" width="${s}" height="${s}" viewBox="0 0 512 512">${inner}</svg>`;
  } catch {
    return `<circle cx="32" cy="31" r="5" fill="${W}"/>`; // file missing: a plain dot, never a broken emblem
  }
}
const SYMBOLS = Object.fromEntries(Object.entries(SYMBOL_FILES).map(([role, file]) => [role, loadSymbol(file)]));

// Laurel branches up the sides (side -1 = left, 1 = right), open at the top.
function laurel(p, sides) {
  let out = '';
  for (const side of sides) {
    const pts = [];
    for (let a = 18; a <= 150; a += 6) { const r = a * Math.PI / 180; pts.push(`${(32 + side * 24 * Math.sin(r)).toFixed(1)} ${(33 + 24 * Math.cos(r)).toFixed(1)}`); }
    out += `<path d="M ${pts.join(' L ')}" fill="none" stroke="${p.B}" stroke-width="1.8" stroke-linecap="round"/>`;
    for (let i = 0; i < 6; i++) {
      const phi = 30 + i * 22;
      for (const [off, col] of [[4.5, p.A], [-4.5, p.C]]) {
        const r = phi * Math.PI / 180, rad = 24 + off;
        const cx = (32 + side * rad * Math.sin(r)).toFixed(1), cy = (33 + rad * Math.cos(r)).toFixed(1);
        const rot = (side * (90 - phi) - side * (off > 0 ? 28 : -28)).toFixed(0);
        out += `<ellipse cx="${cx}" cy="${cy}" rx="2.6" ry="5.4" fill="${col}" transform="rotate(${rot} ${cx} ${cy})"/>`;
      }
    }
    const tr = 156 * Math.PI / 180, tx = (32 + side * 24 * Math.sin(tr)).toFixed(1), ty = (33 + 24 * Math.cos(tr)).toFixed(1);
    out += `<ellipse cx="${tx}" cy="${ty}" rx="2.6" ry="5.4" fill="${p.A}" transform="rotate(${side * -66} ${tx} ${ty})"/>`;
  }
  if (sides.length === 2) out += `<path d="M25.5 61 L32 56.5 L38.5 61 L36 63.5 L32 60 L28 63.5 Z" fill="${p.B}"/><circle cx="32" cy="57" r="2.2" fill="${p.A}"/>`;
  return out;
}

function medallion(p, symbol) {
  return `<defs><linearGradient id="m" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${p.A}"/><stop offset="1" stop-color="${p.B}"/></linearGradient></defs>`
    + `<circle cx="32" cy="31" r="17" fill="url(#m)"/>`
    + `<circle cx="32" cy="31" r="14.6" fill="none" stroke="${W}" stroke-opacity="0.4" stroke-width="1.2"/>`
    + symbol.replace(/__B__/g, p.B);
}

// The emblem for a role as an SVG Buffer, ready for canvas loadImage().
export function teamIconSvg(role, { former = false, compact = false, size = 128 } = {}) {
  const p = former ? SILVER : (TEAM_PALETTES[role] ?? SILVER);
  const symbol = SYMBOLS[role] ?? SYMBOLS.developer;
  const body = (compact ? '' : laurel(p, former ? [-1] : [-1, 1])) + medallion(p, symbol);
  // Compact: crop to the medallion so it fills the whole icon.
  const viewBox = compact ? '14 13 36 36' : '0 0 64 64';
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" width="${size}" height="${size}">${body}</svg>`);
}
