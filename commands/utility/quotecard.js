// ============================================================
//  commands/utility/quotecard.js
//
//  How b!quote draws quote cards in this server. Same settings as the
//  dashboard's Quote Cards page.
//
//  b!quotecard                         settings and a preview
//  b!quotecard preview [text]          a preview, with your picture
//  b!quotecard template <name>         light, dark, midnight, rose, mint, bloo, parchment
//  b!quotecard side <left|right>       which side the picture is on
//  b!quotecard picture <fade|round|rounded|none>
//  b!quotecard font <noto|poppins|cinzel|almendra|default>
//  b!quotecard color <background|text|marks> <#hex|default>
//  b!quotecard corner <bot|server|none>
//  b!quotecard date <on|off>
//  b!quotecard format <card|embed>     what b!quote makes
//  b!quotecard reset
// ============================================================
import { Embed } from '../../config/embeds.js';
import { Permissions } from '../../config/guildPermissions.js';
import { avatarUrl } from '../../config/instance.js';
import {
  getQuoteCardConfig, setQuoteCardConfig, resetQuoteCardConfig, renderQuoteCard, resolveQuoteStyle,
  QUOTE_TEMPLATES, QUOTE_FONTS, QUOTE_AVATARS, QUOTE_LABELS, QUOTE_FORMATS, QuoteCardError, SAMPLE_QUOTE,
} from '../../handlers/quoteCard.js';

const hex = n => `#${Number(n).toString(16).padStart(6, '0')}`;
const COLOR_KEYS = { background: 'bg_color', bg: 'bg_color', text: 'text_color', marks: 'accent_color', accent: 'accent_color' };

export default {
  name: 'quotecard',
  aliases: ['quotecards', 'qcard'],
  description: 'Choose how b!quote draws quote cards here: template, picture side and style, colours, font and more, with a preview.',
  usage: '{prefix}quotecard\n{prefix}quotecard preview [text]\n{prefix}quotecard template <light|dark|midnight|rose|mint|bloo|parchment>\n{prefix}quotecard side <left|right>\n{prefix}quotecard picture <fade|round|rounded|none>\n{prefix}quotecard font <noto|poppins|cinzel|almendra|default>\n{prefix}quotecard color <background|text|marks> <#hex|default>\n{prefix}quotecard corner <bot|server|none>\n{prefix}quotecard date <on|off>\n{prefix}quotecard format <card|embed>\n{prefix}quotecard reset',
  example: '{prefix}quotecard template dark\n{prefix}quotecard side right\n{prefix}quotecard picture round\n{prefix}quotecard color marks #ff8800',
  category: 'utility',
  requiredPermission: Permissions.MANAGE_GUILD,
  cooldown: 4,

  async execute({ message, args, client, prefix }) {
    const P = prefix ?? process.env.PREFIX ?? 'b!';
    const guildId = message.guildId;
    if (!guildId) return;
    const sub = args[0]?.toLowerCase();
    const reply = (e, extra = {}) => message.reply({ embeds: [e.toJSON()], allowedMentions: { parse: [] }, ...extra }).catch(() => {});

    // A preview with the person's own picture and name.
    const preview = async (text, note) => {
      const cfg = getQuoteCardConfig(guildId);
      const guild = client.guilds?.get?.(guildId) ?? client.guilds?.cache?.get?.(guildId);
      const corner = cfg.corner === 'server' ? (guild?.name ?? '') : cfg.corner === 'bot' ? (client.user?.username ?? 'Bloo') : '';
      const buf = await renderQuoteCard({
        text: text || SAMPLE_QUOTE,
        name: message.member?.nick || message.author.globalName || message.author.username,
        avatarUrl: avatarUrl(message.author.id, message.author.avatar, 'png', 512),
        at: Date.now(), cornerText: corner, config: cfg,
      }).catch(() => null);
      const st = resolveQuoteStyle(cfg);
      const summary =
        `**Template:** ${QUOTE_TEMPLATES[cfg.template]?.label} · **Picture:** ${QUOTE_AVATARS[cfg.avatar]}, on the ${cfg.layout}\n` +
        `**Font:** ${st.font.label} · **Colours:** background ${hex(st.bg)}, text ${hex(st.text)}, marks ${hex(st.accent)}\n` +
        `**Corner:** ${QUOTE_LABELS[cfg.corner]} · **Date:** ${cfg.show_date ? 'shown' : 'hidden'} · **b!quote makes:** ${QUOTE_FORMATS[cfg.format].toLowerCase()}\n\n` +
        `Change it with \`${P}quotecard <setting> <value>\`, see \`${P}help quotecard\`, or use the dashboard's Quote Cards page.`;
      if (!buf) return reply(Embed.info(`${note ? note + '\n\n' : ''}${summary}\n\n-# Previews can't be drawn on this host.`, '💬  Quote cards'));
      return message.reply({ content: note ? `${note}\n-# Preview with your picture:` : '-# Preview with your picture:', embeds: [Embed.info(summary, '💬  Quote cards').toJSON()], files: [{ name: 'quote-preview.png', data: buf }], allowedMentions: { parse: [] } }).catch(() => {});
    };

    if (!sub || sub === 'status') return preview(null);
    if (sub === 'preview') return preview(args.slice(1).join(' ').slice(0, 500));
    if (sub === 'reset') { resetQuoteCardConfig(guildId); return preview(null, '✅ Quote cards are back to the defaults.'); }

    const v = args[1]?.toLowerCase();
    const patch = {};
    try {
      if (sub === 'template') patch.template = v;
      else if (sub === 'side' || sub === 'layout') patch.layout = v;
      else if (sub === 'picture' || sub === 'avatar') patch.avatar = v;
      else if (sub === 'font') patch.font = v === 'default' ? null : v;
      else if (sub === 'corner') patch.corner = v;
      else if (sub === 'format') patch.format = v;
      else if (sub === 'date') { if (!['on', 'off'].includes(v)) throw new QuoteCardError('Use on or off.'); patch.show_date = v === 'on'; }
      else if (sub === 'color' || sub === 'colour') {
        const key = COLOR_KEYS[v];
        if (!key) throw new QuoteCardError(`Say which colour: \`${P}quotecard color <background|text|marks> <#hex|default>\``);
        const val = args[2]?.toLowerCase();
        if (!val) throw new QuoteCardError('Give a hex colour like #ff8800, or default.');
        patch[key] = val === 'default' ? null : val;
      } else {
        return reply(Embed.info(
          `\`${P}quotecard template <${Object.keys(QUOTE_TEMPLATES).join('|')}>\`\n` +
          `\`${P}quotecard side <left|right>\` · which side the picture is on\n` +
          `\`${P}quotecard picture <${Object.keys(QUOTE_AVATARS).join('|')}>\`\n` +
          `\`${P}quotecard font <${Object.keys(QUOTE_FONTS).join('|')}|default>\`\n` +
          `\`${P}quotecard color <background|text|marks> <#hex|default>\`\n` +
          `\`${P}quotecard corner <bot|server|none>\` · the small label in the corner\n` +
          `\`${P}quotecard date <on|off>\`\n` +
          `\`${P}quotecard format <card|embed>\` · what \`${P}quote\` makes\n` +
          `\`${P}quotecard preview [text]\` · \`${P}quotecard reset\``, '💬  Quote card settings'));
      }
      if (Object.values(patch).some(x => x === undefined)) throw new QuoteCardError(`Give a value, like \`${P}quotecard ${sub} ...\`. \`${P}quotecard help\` lists them.`);
      setQuoteCardConfig(guildId, patch);
      return preview(null, '✅ Saved.');
    } catch (err) {
      if (err instanceof QuoteCardError) return reply(Embed.warning(err.message));
      throw err;
    }
  },
};
