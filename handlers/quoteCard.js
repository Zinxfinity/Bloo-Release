// ============================================================
//  handlers/quoteCard.js
//
//  Quote cards: b!quote draws a message as an image, the author's picture on
//  one side and their words on the other, styled per server (b!quotecard,
//  or the dashboard's Quote Cards page, both with a preview).
//
//  Settings: which side the picture is on, how it's shown (a large picture
//  fading into the background, a circle, a rounded square, or none), a
//  template (colours and font together), custom colours on top of it, the
//  font, the corner label, and whether the date shows. Servers can also
//  keep the old embed instead.
// ============================================================
import db from '../db.js';
import { getCardCanvas, textParts, partsWidth, drawParts, roundRectPath, cardFont, stillImageUrl } from './profileCard.js';

export const QC_W = 1200, QC_H = 600;

// Templates: a starting point. Custom colours and the font override them.
export const QUOTE_TEMPLATES = {
  light:    { label: 'Light',    bg: 0xFAFAFB, text: 0x111114, muted: 0x76767E, accent: 0xB4B4BA, font: 'noto' },
  dark:     { label: 'Dark',     bg: 0x48474C, text: 0xFFFFFF, muted: 0xC9C8CE, accent: 0x6C6B71, font: 'noto' },
  midnight: { label: 'Midnight', bg: 0x14151F, text: 0xE9EAF5, muted: 0x8D90AD, accent: 0x34375A, font: 'poppins' },
  rose:     { label: 'Rose',     bg: 0xFBEFF2, text: 0x3B1F29, muted: 0x9C6B7B, accent: 0xEBB7C6, font: 'poppins' },
  mint:     { label: 'Mint',     bg: 0xEAF6F0, text: 0x14352A, muted: 0x5F8B7A, accent: 0xA7D7C2, font: 'noto' },
  bloo:     { label: 'Bloo',     bg: 0x0F1F18, text: 0xEAFBF1, muted: 0x86C6A3, accent: 0x2F7A55, font: 'poppins' },
  parchment:{ label: 'Parchment',bg: 0xF3E9D2, text: 0x3A2C17, muted: 0x8A7350, accent: 0xC9B07E, font: 'almendra' },
};
export const QUOTE_FONTS = {
  noto:     { label: 'Noto Sans',         body: ['Noto Sans', 'normal'], name: ['Noto Sans', 'normal'] },
  poppins:  { label: 'Poppins',           body: ['Poppins', '600'],      name: ['Poppins', 'normal'] },
  cinzel:   { label: 'Cinzel Decorative', body: ['Cinzel Decorative', 'normal'], name: ['Cinzel Decorative', 'normal'] },
  almendra: { label: 'Almendra',          body: ['Almendra', 'normal'],  name: ['Almendra', 'normal'] },
};
export const QUOTE_LAYOUTS = ['left', 'right'];
export const QUOTE_AVATARS = { fade: 'Large, fading into the background', round: 'Circle', rounded: 'Rounded square', none: 'No picture' };
export const QUOTE_LABELS = { bot: "Bloo's name", server: "The server's name", none: 'Nothing' };
export const QUOTE_FORMATS = { card: 'Quote card image', embed: 'Embed (the old style)' };
export class QuoteCardError extends Error {}

db.exec(`CREATE TABLE IF NOT EXISTS quote_card_config (
  guild_id   TEXT PRIMARY KEY,
  format     TEXT NOT NULL DEFAULT 'card',
  layout     TEXT NOT NULL DEFAULT 'left',
  avatar     TEXT NOT NULL DEFAULT 'fade',
  template   TEXT NOT NULL DEFAULT 'light',
  font       TEXT,
  bg_color   INTEGER,
  text_color INTEGER,
  accent_color INTEGER,
  corner     TEXT NOT NULL DEFAULT 'bot',
  show_date  INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
)`);

const DEFAULTS = { format: 'card', layout: 'left', avatar: 'fade', template: 'light', font: null, bg_color: null, text_color: null, accent_color: null, corner: 'bot', show_date: 0 };
const COLS = Object.keys(DEFAULTS);

export function getQuoteCardConfig(guildId) {
  const row = db.prepare(`SELECT ${COLS.join(', ')} FROM quote_card_config WHERE guild_id = ?`).get(guildId);
  return { ...DEFAULTS, ...(row ?? {}) };
}

// Checks a set of changes (from b!quotecard or the dashboard) and returns
// them ready to save. null clears a colour or the font back to the template's.
export function cleanQuoteCardChanges(patch = {}) {
  const out = {};
  const pick = (k, allowed, what) => {
    if (patch[k] === undefined) return;
    const v = String(patch[k]).toLowerCase();
    if (!allowed.includes(v)) throw new QuoteCardError(`${what} is one of: ${allowed.join(', ')}.`);
    out[k] = v;
  };
  pick('format', Object.keys(QUOTE_FORMATS), 'The format');
  pick('layout', QUOTE_LAYOUTS, 'The picture side');
  pick('avatar', Object.keys(QUOTE_AVATARS), 'The picture style');
  pick('template', Object.keys(QUOTE_TEMPLATES), 'The template');
  pick('corner', Object.keys(QUOTE_LABELS), 'The corner label');
  if (patch.font !== undefined) {
    if (patch.font === null || patch.font === '' || patch.font === 'default') out.font = null;
    else { const v = String(patch.font).toLowerCase(); if (!QUOTE_FONTS[v]) throw new QuoteCardError(`The font is one of: ${Object.keys(QUOTE_FONTS).join(', ')}, or default.`); out.font = v; }
  }
  for (const k of ['bg_color', 'text_color', 'accent_color']) {
    if (patch[k] === undefined) continue;
    if (patch[k] === null || patch[k] === '' || patch[k] === 'default') { out[k] = null; continue; }
    const n = typeof patch[k] === 'number' ? patch[k] : parseInt(String(patch[k]).replace(/^#/, ''), 16);
    if (!/^#?[0-9a-f]{6}$/i.test(String(patch[k])) && typeof patch[k] !== 'number') throw new QuoteCardError('Colours are hex codes like #ff8800.');
    if (!Number.isInteger(n) || n < 0 || n > 0xFFFFFF) throw new QuoteCardError('Colours are hex codes like #ff8800.');
    out[k] = n;
  }
  if (patch.show_date !== undefined) out.show_date = patch.show_date ? 1 : 0;
  return out;
}

export function setQuoteCardConfig(guildId, patch) {
  const changes = cleanQuoteCardChanges(patch);
  if (!Object.keys(changes).length) return getQuoteCardConfig(guildId);
  db.prepare('INSERT OR IGNORE INTO quote_card_config (guild_id) VALUES (?)').run(guildId);
  const keys = Object.keys(changes);
  db.prepare(`UPDATE quote_card_config SET ${keys.map(k => `${k} = ?`).join(', ')}, updated_at = unixepoch() WHERE guild_id = ?`).run(...keys.map(k => changes[k]), guildId);
  return getQuoteCardConfig(guildId);
}

export function resetQuoteCardConfig(guildId) {
  db.prepare('DELETE FROM quote_card_config WHERE guild_id = ?').run(guildId);
  return getQuoteCardConfig(guildId);
}

// The colours and font a config ends up with.
export function resolveQuoteStyle(cfg) {
  const t = QUOTE_TEMPLATES[cfg.template] ?? QUOTE_TEMPLATES.light;
  const f = QUOTE_FONTS[cfg.font ?? t.font] ?? QUOTE_FONTS.noto;
  return {
    bg: cfg.bg_color ?? t.bg, text: cfg.text_color ?? t.text, accent: cfg.accent_color ?? t.accent,
    // Muted text follows the custom text colour when there is one.
    muted: cfg.text_color != null ? null : t.muted, font: f,
  };
}

const hex = n => `#${Number(n).toString(16).padStart(6, '0')}`;
const initialOf = name => ([...String(name ?? '').replace(/[^\p{L}\p{N}]/gu, '')][0] ?? '?').toUpperCase();
const rgba =(n, a) => `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;

// Plain text for the card: custom emoji become their name, mentions and
// links stay readable, markdown symbols go.
export function cardText(content, resolveMention = null) {
  let s = String(content ?? '');
  s = s.replace(/<a?:(\w+):\d+>/g, ':$1:');
  if (resolveMention) s = s.replace(/<(@!?|@&|#)(\d+)>/g, (m, kind, id) => resolveMention(kind, id) ?? m);
  s = s.replace(/<t:(\d+)(?::\w)?>/g, (m, t) => new Date(Number(t) * 1000).toISOString().slice(0, 10));
  s = s.replace(/```[\s\S]*?```/g, m => m.replace(/```\w*\n?|```/g, ''));
  s = s.replace(/(\*\*|__|\*|_|~~|\|\||`)/g, '');
  s = s.replace(/^>\s?/gm, '').replace(/^#{1,3}\s+/gm, '').replace(/^-#\s+/gm, '');
  return s.replace(/\s+/g, ' ').trim();
}

// One quote mark: a round blob with a tail, like a "9" (closing) or, turned
// round, a "6" (opening). Drawn as a shape so every font gets the same marks.
function drawQuoteMark(ctx, cx, cy, r, opening) {
  ctx.save();
  ctx.translate(cx, cy);
  if (opening) ctx.rotate(Math.PI);
  ctx.beginPath();
  ctx.arc(0, 0, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(r, -r * 0.05);
  ctx.quadraticCurveTo(r * 1.08, r * 1.55, -r * 0.6, r * 2.25);
  ctx.quadraticCurveTo(r * 0.3, r * 1.35, r * 0.05, r * 0.98);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}
// A pair of marks; (x, y) is the top-left of the pair.
function drawQuoteMarks(ctx, x, y, r, opening) {
  const gap = r * 2.2;
  const cy = opening ? y + r * 1.6 : y + r;
  drawQuoteMark(ctx, x + r, cy, r, opening);
  drawQuoteMark(ctx, x + r + gap, cy, r, opening);
}

// Breaks words into lines no wider than maxW at this size.
async function layoutLines(ctx, loadImage, words, size, maxW) {
  const space = ctx.measureText(' ').width;
  const lines = [];
  let line = [], width = 0;
  for (const w of words) {
    let ww = partsWidth(ctx, w.parts, size);
    // A single word wider than the line (a long link) is cut to fit.
    if (ww > maxW) {
      const text = w.raw;
      let cut = text;
      while (cut.length > 1 && ctx.measureText(cut + '…').width > maxW) cut = cut.slice(0, -1);
      w.parts = [{ text: cut + '…' }]; ww = ctx.measureText(cut + '…').width;
    }
    const add = line.length ? space + ww : ww;
    if (line.length && width + add > maxW) { lines.push({ parts: line, width }); line = [w]; width = ww; }
    else { line.push(w); width += add; }
  }
  if (line.length) lines.push({ parts: line, width });
  return lines;
}

/**
 * data: { text, name, avatarUrl, at (ms), cornerText, config }
 * Returns a PNG buffer, or null if images can't be drawn here.
 */
export async function renderQuoteCard(data) {
  const cv = await getCardCanvas();
  if (!cv) return null;
  const { createCanvas, loadImage } = cv;
  const cfg = { ...DEFAULTS, ...(data.config ?? {}) };
  const st = resolveQuoteStyle(cfg);
  const canvas = createCanvas(QC_W, QC_H);
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = hex(st.bg);
  ctx.fillRect(0, 0, QC_W, QC_H);

  const hasPic = cfg.avatar !== 'none';
  const picLeft = cfg.layout !== 'right';
  // The picture's half and the text's half.
  const PIC_W = cfg.avatar === 'fade' ? 560 : 520;
  const picX = picLeft ? 0 : QC_W - PIC_W;
  const textX0 = hasPic ? (picLeft ? PIC_W : 60) : 90;
  const textX1 = hasPic ? (picLeft ? QC_W - 60 : QC_W - PIC_W) : QC_W - 90;

  // ── Picture ──
  let img = null;
  if (hasPic && data.avatarUrl) {
    const still = stillImageUrl(data.avatarUrl);
    img = await loadImage(still).catch(() => loadImage(data.avatarUrl).catch(() => null));
  }
  if (hasPic) {
    if (cfg.avatar === 'fade') {
      if (img) {
        const s = Math.max(PIC_W / img.width, QC_H / img.height);
        const w = img.width * s, h = img.height * s;
        ctx.save();
        ctx.beginPath(); ctx.rect(picX, 0, PIC_W, QC_H); ctx.clip();
        ctx.drawImage(img, picX + (PIC_W - w) / 2, (QC_H - h) / 2, w, h);
        ctx.restore();
      } else {
        ctx.fillStyle = rgba(st.accent, 0.35);
        ctx.fillRect(picX, 0, PIC_W, QC_H);
        ctx.fillStyle = rgba(st.text, 0.6);
        ctx.font = cardFont(['Poppins', 'bold'], 230);
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(initialOf(data.name), picX + PIC_W * (picLeft ? 0.4 : 0.6), QC_H / 2 + 10);
        ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
      }
      // Fade into the background toward the text.
      const g = picLeft
        ? ctx.createLinearGradient(picX + PIC_W * 0.35, 0, picX + PIC_W, 0)
        : ctx.createLinearGradient(picX + PIC_W * 0.65, 0, picX, 0);
      g.addColorStop(0, rgba(st.bg, 0));
      g.addColorStop(0.6, rgba(st.bg, 0.75));
      g.addColorStop(1, rgba(st.bg, 1));
      ctx.fillStyle = g;
      ctx.fillRect(picX, 0, PIC_W, QC_H);
    } else {
      const size = cfg.avatar === 'round' ? 340 : 330;
      const cx = picX + PIC_W / 2 + (picLeft ? 20 : -20), cy = QC_H / 2;
      const x = cx - size / 2, y = cy - size / 2;
      const shape = () => {
        if (cfg.avatar === 'round') { ctx.beginPath(); ctx.arc(cx, cy, size / 2, 0, Math.PI * 2); }
        else roundRectPath(ctx, x, y, size, size, 44);
      };
      ctx.save();
      ctx.shadowColor = 'rgba(0,0,0,0.28)'; ctx.shadowBlur = 28; ctx.shadowOffsetY = 10;
      shape(); ctx.fillStyle = rgba(st.accent, 0.6); ctx.fill();
      ctx.restore();
      ctx.save();
      shape(); ctx.clip();
      if (img) {
        const s = Math.max(size / img.width, size / img.height);
        ctx.drawImage(img, cx - (img.width * s) / 2, cy - (img.height * s) / 2, img.width * s, img.height * s);
      } else {
        // No picture on the account: their initial instead of an empty shape.
        ctx.fillStyle = rgba(st.text, 0.75);
        ctx.font = cardFont(['Poppins', 'bold'], Math.round(size * 0.42));
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(initialOf(data.name), cx, cy + size * 0.03);
        ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
      }
      ctx.restore();
      ctx.save();
      shape(); ctx.lineWidth = 6; ctx.strokeStyle = rgba(st.accent, 0.9); ctx.stroke();
      ctx.restore();
    }
  }

  // ── Quote marks: a round "66" at the top of the text, a "99" at the bottom ──
  ctx.fillStyle = hex(st.accent);
  ctx.textBaseline = 'alphabetic';
  const MARK = 24; // radius of each mark's round part; a pair is about 106 x 80
  drawQuoteMarks(ctx, textX0, 46, MARK, true);
  drawQuoteMarks(ctx, textX1 - MARK * 4.6, QC_H - 46 - MARK * 3.3, MARK, false);

  // ── Corner label: the top corner away from the picture, above the marks ──
  if (data.cornerText) {
    ctx.font = cardFont(['Noto Sans', 'normal'], 22);
    ctx.fillStyle = rgba(st.muted ?? st.text, st.muted ? 0.55 : 0.4);
    const right = picLeft || !hasPic;
    ctx.textAlign = right ? 'right' : 'left';
    ctx.fillText(String(data.cornerText).slice(0, 60), right ? QC_W - 22 : 22, 34);
    ctx.textAlign = 'left';
  }

  // ── Quote text: as large as fits ──
  const text = String(data.text ?? '').trim() || '…';
  // Between the marks: they take the top and bottom 130px of the text side.
  const maxW = textX1 - textX0, maxTextH = 290;
  const rawWords = text.split(/\s+/).slice(0, 400);
  const wordParts = [];
  for (const raw of rawWords) wordParts.push({ raw, parts: await textParts(loadImage, raw) });
  let size = 60, lines;
  for (; size >= 22; size -= 2) {
    ctx.font = cardFont(st.font.body, size);
    lines = await layoutLines(ctx, loadImage, wordParts.map(w => ({ ...w, parts: w.parts })), size, maxW);
    if (lines.length * size * 1.3 <= maxTextH) break;
  }
  ctx.font = cardFont(st.font.body, size);
  const lineH = size * 1.3;
  const maxLines = Math.floor(maxTextH / lineH);
  if (lines.length > maxLines) {
    lines = lines.slice(0, maxLines);
    const last = lines[lines.length - 1];
    last.parts.push({ raw: '…', parts: [{ text: '…' }] });
  }

  const nameSize = Math.max(24, Math.min(40, Math.round(size * 0.7)));
  const dateText = cfg.show_date && data.at ? new Date(data.at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
  const blockH = lines.length * lineH + 26 + nameSize * 1.3 + (dateText ? nameSize : 0);
  const cx = (textX0 + textX1) / 2;
  let y = Math.max(136, (QC_H - blockH) / 2) + size;
  ctx.fillStyle = hex(st.text);
  const space = ctx.measureText(' ').width;
  for (const line of lines) {
    const parts = line.parts.flatMap((w, i) => (i ? [{ text: ' ' }, ...w.parts] : w.parts));
    const w = Math.min(maxW, line.parts.reduce((n, wd, i) => n + partsWidth(ctx, wd.parts, size) + (i ? space : 0), 0));
    drawParts(ctx, parts, cx - w / 2, y, size, maxW);
    y += lineH;
  }

  // ── Who said it ──
  y += 26 - lineH + nameSize * 1.3;
  ctx.font = cardFont(st.font.name, nameSize);
  ctx.fillStyle = st.muted ? hex(st.muted) : rgba(st.text, 0.65);
  const nameParts = await textParts(loadImage, `- ${String(data.name ?? 'Someone').slice(0, 64)}`);
  const nw = Math.min(maxW, partsWidth(ctx, nameParts, nameSize));
  drawParts(ctx, nameParts, cx - nw / 2, y, nameSize, maxW);
  if (dateText) {
    ctx.font = cardFont(['Noto Sans', 'normal'], Math.round(nameSize * 0.62));
    ctx.textAlign = 'center';
    ctx.fillText(dateText, cx, y + nameSize);
    ctx.textAlign = 'left';
  }

  return canvas.toBuffer('image/png');
}

// The sample a preview uses when there's no real message to draw.
export const SAMPLE_QUOTE = "I don't always test my code, but when I do, I do it in production.";
