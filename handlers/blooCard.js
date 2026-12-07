// ─── Bloo's own rank card ─────────────────────────────────────────────────────
// What b!rank shows when someone looks up Bloo itself: a looping GIF on the
// Bloo theme. "The Primordial Creator", level ∞ (pulsing through colours),
// rank ??? (flickering), and an XP bar that has broken under the load: shards
// jittering out of line, cracks, sparks, and a glitch that slips it sideways.
// It never changes, so it's drawn once per process and kept.
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCardCanvas, paintCardBackground, roundRectPath, cardFont, cardGlow } from './profileCard.js';
import { GIFEncoder, quantize, applyPalette } from '../utils/vendor/gifenc.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const AVATAR = join(ROOT, 'website', 'assets', 'bloo-pfp.png');
export const OFFICIAL_BLOO_ID = '1472435781846110256';
const W = 760, H = 200, PAD = 28, FRAMES = 20, DELAY = 70;

// Same rand every run, so the shards keep their shapes from frame to frame.
function rng(seed) { let s = seed >>> 0; return () => ((s = Math.imul(s ^ (s >>> 15), 2246822507) ^ Math.imul(s ^ (s >>> 13), 3266489909)) >>> 0) / 4294967296; }
const TAU = Math.PI * 2;
const glitchAt = p => (p > 0.28 && p < 0.34) || (p > 0.72 && p < 0.77);

async function frame(cv, avatar, p) {
  const { createCanvas } = cv;
  const c = createCanvas(W, H), ctx = c.getContext('2d');
  const t = paintCardBackground(ctx, 'bloo', W, H);
  const green = '#4ade80';

  // A slow primordial glow drifting behind everything, and motes rising.
  ctx.save(); roundRectPath(ctx, 0, 0, W, H, 18); ctx.clip();
  for (const [r0, col, sp] of [[0, 'rgba(74, 222, 128, ALPHA)', 1], [Math.PI, 'rgba(45, 212, 191, ALPHA)', -1]]) {
    const a = r0 + sp * p * TAU, gx = 420 + Math.cos(a) * 220, gy = 100 + Math.sin(a) * 60;
    const g = ctx.createRadialGradient(gx, gy, 0, gx, gy, 230);
    g.addColorStop(0, col.replace('ALPHA', 0.16)); g.addColorStop(1, col.replace('ALPHA', 0));
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
  }
  const motes = rng(7);
  for (let i = 0; i < 26; i++) {
    const x = motes() * W, y0 = motes() * H, sp = 0.5 + motes(), size = 1 + motes() * 2;
    const y = ((y0 - p * H * sp) % H + H) % H;
    ctx.globalAlpha = 0.25 + 0.5 * Math.abs(Math.sin((p + i * 0.13) * TAU));
    ctx.fillStyle = i % 3 ? green : '#fde68a';
    ctx.fillRect(x, y, size, size);
  }
  ctx.globalAlpha = 1; ctx.restore();

  // Avatar in a ring that breathes.
  const AV = 128, CX = PAD + 2 + AV / 2, CY = H / 2, R = AV / 2;
  const pulse = 0.5 + 0.5 * Math.sin(p * TAU);
  cardGlow(ctx, green, 12 + 18 * pulse, () => { ctx.beginPath(); ctx.arc(CX, CY, R + 1, 0, TAU); ctx.fillStyle = green; ctx.fill(); });
  ctx.save(); ctx.beginPath(); ctx.arc(CX, CY, R - 4, 0, TAU); ctx.clip();
  if (avatar) ctx.drawImage(avatar, CX - R + 4, CY - R + 4, (R - 4) * 2, (R - 4) * 2);
  else { ctx.fillStyle = '#0f1611'; ctx.fillRect(CX - R, CY - R, AV, AV); }
  ctx.restore();

  const TX = PAD + AV + 30, RIGHT = W - PAD - 4, TOP = PAD - 2;

  // Level ∞: the symbol swells and runs through Bloo's colours.
  const hue = (140 + 60 * Math.sin(p * TAU)) | 0;
  const box = (x, label, draw) => {
    ctx.font = cardFont(t.fonts.badge, 13); const lw = ctx.measureText(label).width;
    const w = lw + 70, h = 36, bx = x - w;
    roundRectPath(ctx, bx, TOP, w, h, h / 2); ctx.fillStyle = 'rgba(74, 222, 128, 0.12)'; ctx.fill();
    ctx.fillStyle = '#8fae98'; ctx.fillText(label, bx + 14, TOP + 23);
    draw(bx + 22 + lw, TOP + 26);
    return bx;
  };
  const levelX = box(RIGHT, 'LEVEL', (x, y) => {
    const s = 26 + 6 * pulse;
    ctx.save(); ctx.font = cardFont(t.fonts.name, s); ctx.fillStyle = `hsl(${hue}, 85%, 62%)`;
    cardGlow(ctx, `hsl(${hue}, 90%, 60%)`, 14, () => ctx.fillText('∞', x, y + (s - 26) * 0.35));
    ctx.restore();
  });
  // Rank ???: now and then a mark slips into something else.
  const flick = rng(11 + Math.floor(p * FRAMES));
  const marks = ['?', '?', '?'].map(m => (flick() < 0.18 ? ['¿', '#', '░', '▓', '!'][Math.floor(flick() * 5)] : m)).join('');
  box(levelX - 10, 'RANK', (x, y) => { ctx.font = cardFont(t.fonts.name, 22); ctx.fillStyle = green; ctx.fillText(marks, x, y); });

  // A gold PRIMORDIAL pill under them.
  ctx.font = cardFont(t.fonts.badge, 13);
  const pw = ctx.measureText('✦ PRIMORDIAL').width + 22, px = RIGHT - pw, py = TOP + 44;
  roundRectPath(ctx, px, py, pw, 24, 12); ctx.fillStyle = 'rgba(251, 191, 36, 0.16)'; ctx.fill();
  ctx.strokeStyle = 'rgba(251, 191, 36, 0.6)'; ctx.lineWidth = 1; ctx.stroke();
  ctx.fillStyle = '#fbbf24'; ctx.fillText('✦ PRIMORDIAL', px + 11, py + 17);

  // Name, with a colour-split glitch on a few frames.
  ctx.font = cardFont(t.fonts.name, 32);
  if (glitchAt(p)) {
    ctx.fillStyle = 'rgba(244, 63, 94, 0.8)'; ctx.fillText('Bloo', TX - 3, PAD + 32);
    ctx.fillStyle = 'rgba(34, 211, 238, 0.8)'; ctx.fillText('Bloo', TX + 3, PAD + 32);
  }
  ctx.fillStyle = '#e7fbef'; ctx.fillText('Bloo', TX, PAD + 32);
  // Title in gold.
  ctx.font = cardFont(t.fonts.level, 19);
  const tg = ctx.createLinearGradient(TX, 0, TX + 260, 0);
  tg.addColorStop(0, '#fde68a'); tg.addColorStop((p * 1.4) % 1, '#fff7d6'); tg.addColorStop(1, '#f59e0b');
  ctx.fillStyle = tg; cardGlow(ctx, 'rgba(251, 191, 36, 0.7)', 10, () => ctx.fillText('The Primordial Creator', TX, PAD + 68));

  // XP figures, past any sense.
  const BAR_H = 22, BAR_Y = H - PAD - BAR_H - 2, BAR_W = RIGHT - TX, TEXT_Y = BAR_Y - 11;
  ctx.font = cardFont(t.fonts.small, 15); ctx.fillStyle = '#8fae98';
  ctx.fillText(glitchAt(p) ? '∞ / ▓▓▓▓ XP' : '∞ / ∞ XP', TX, TEXT_Y);
  ctx.textAlign = 'right'; ctx.font = cardFont([t.fonts.small[0], 'bold'], 15); ctx.fillStyle = '#f43f5e';
  ctx.fillText(glitchAt(p) ? 'ERR' : 'OVERFLOW', RIGHT, TEXT_Y); ctx.textAlign = 'left';

  // The broken bar: a cracked track, then shards of fill that jitter out of
  // line and spill past the end, with sparks at the breaks.
  roundRectPath(ctx, TX, BAR_Y, BAR_W, BAR_H, BAR_H / 2); ctx.fillStyle = '#223328'; ctx.fill();
  const geo = rng(42);
  const cuts = [0];
  while (cuts.at(-1) < BAR_W + 40) cuts.push(cuts.at(-1) + 34 + geo() * 52);
  for (let i = 0; i < cuts.length - 1; i++) {
    const x0 = TX + cuts[i] + 3, x1 = TX + cuts[i + 1] - 3;
    const sl0 = (geo() - 0.5) * 12, sl1 = (geo() - 0.5) * 12;
    const jy = Math.sin((p + i * 0.17) * TAU * (i % 3 + 1)) * (2 + (i % 4));
    const jx = (i > cuts.length - 4 ? 6 + (i - cuts.length + 4) * 5 : 0) * Math.sin((p + i * 0.3) * TAU);
    const fade = x1 > TX + BAR_W ? Math.max(0, 1 - (x1 - TX - BAR_W) / 60) : 1;
    const g = ctx.createLinearGradient(x0, 0, x1, 0);
    const h1 = (140 + i * 23 + p * 360) % 360;
    g.addColorStop(0, `hsla(${h1}, 85%, 58%, ${fade})`); g.addColorStop(1, `hsla(${(h1 + 40) % 360}, 85%, 60%, ${fade})`);
    ctx.beginPath();
    ctx.moveTo(x0 + sl0 + jx, BAR_Y + jy); ctx.lineTo(x1 + sl1 + jx, BAR_Y + jy);
    ctx.lineTo(x1 - sl1 + jx, BAR_Y + BAR_H + jy); ctx.lineTo(x0 - sl0 + jx, BAR_Y + BAR_H + jy); ctx.closePath();
    cardGlow(ctx, `hsla(${h1}, 90%, 60%, ${0.8 * fade})`, 10, () => { ctx.fillStyle = g; ctx.fill(); });
    // Sparks at the break.
    if (i && Math.sin((p * 3 + i * 0.41) * TAU) > 0.55) {
      ctx.fillStyle = i % 2 ? '#fde68a' : '#ffffff';
      for (let s = 0; s < 3; s++) ctx.fillRect(x0 - 4 + s * 3, BAR_Y - 4 + ((p * 40 + s * 7 + i * 5) % (BAR_H + 8)), 2, 2);
    }
  }
  // White cracks across the track.
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.55)'; ctx.lineWidth = 1.2;
  for (const cx of [0.22, 0.51, 0.8]) {
    const x = TX + BAR_W * cx; ctx.beginPath(); ctx.moveTo(x, BAR_Y - 3);
    ctx.lineTo(x + 5, BAR_Y + 6); ctx.lineTo(x - 3, BAR_Y + 12); ctx.lineTo(x + 4, BAR_Y + BAR_H + 3); ctx.stroke();
  }
  // Glitch: a slice of the bar slips sideways.
  if (glitchAt(p)) {
    const sy = BAR_Y + 4, sh = 8, shift = p < 0.5 ? 14 : -18;
    ctx.drawImage(c, TX, sy, BAR_W, sh, TX + shift, sy, BAR_W, sh);
  }
  return c;
}

const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map(v => (v / 16 - 0.5) * 12);
let cached = null;
// The finished GIF (Buffer), or null if canvas isn't available.
export async function renderBlooCard() {
  if (cached) return cached;
  const cv = await getCardCanvas();
  if (!cv) return null;
  const avatar = await cv.loadImage(AVATAR).catch(() => null);
  const mid = await frame(cv, avatar, 0.5);
  const palette = quantize(mid.getContext('2d').getImageData(0, 0, W, H).data, 256);
  const enc = GIFEncoder();
  for (let i = 0; i < FRAMES; i++) {
    const data = (await frame(cv, avatar, i / FRAMES)).getContext('2d').getImageData(0, 0, W, H).data;
    for (let k = 0, px = 0; k < data.length; k += 4, px++) { const d = BAYER[((px % W) & 3) + (((px / W) | 0) & 3) * 4]; data[k] += d; data[k + 1] += d; data[k + 2] += d; }
    enc.writeFrame(applyPalette(data, palette), W, H, { palette: i === 0 ? palette : undefined, delay: DELAY });
  }
  enc.finish();
  cached = Buffer.from(enc.bytes());
  return cached;
}

// Is this id Bloo? The running bot (dev or live) or the official Bloo.
export const isBloo = (id, client) => !!id && (String(id) === String(client?.user?.id ?? '') || String(id) === OFFICIAL_BLOO_ID);
