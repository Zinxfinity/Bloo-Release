// ============================================================
//  commands/utility/config.js
//  Category : Utility  |  Requires Manage Server
//
//  b!config export [area area ...]   this server's setup as a file
//  b!config import                   with a settings file attached: shows
//                                    what would change
//  b!config import confirm           applies the import just previewed
//  b!config areas                    the areas a file can hold
//
//  Same files as the dashboard's Copy Settings page
//  (handlers/configTransfer.js). Channels and roles are matched by name.
//  Importing needs the dashboard Co-Owner tier or the server owner, the same
//  as on the dashboard, because it replaces whole areas at once. Each
//  imported area can be undone with b!changes undo.
// ============================================================

import { Embed } from '../../config/embeds.js';
import { Permissions } from '../../config/guildPermissions.js';
import db from '../../db.js';
import { hasDashTier } from '../../config/dashAccess.js';
import { exportConfig, planImport, applyImport, summarizePlan, exportableAreas, ImportError, MAX_IMPORT_BYTES, listTemplates, getTemplate } from '../../handlers/configTransfer.js';

const PENDING_MS = 10 * 60_000;
const pending = new Map(); // `${guildId}:${userId}` -> { payload, at }

const attachmentsOf = message => Array.isArray(message.attachments)
  ? message.attachments
  : [...(message.attachments?.values?.() ?? [])];

async function metaOf(client, guildId) {
  const [roles, channels] = await Promise.all([
    client.rest.get(`/guilds/${guildId}/roles`),
    client.rest.get(`/guilds/${guildId}/channels`),
  ]);
  return {
    roles: (roles ?? []).map(r => ({ id: String(r.id), name: r.name })),
    channels: (channels ?? []).map(c => ({ id: String(c.id), name: c.name, type: c.type })),
  };
}

export default {
  name: 'config',
  aliases: ['setup-file', 'settingsfile'],
  description: 'Save this server\'s setup as a file, import one from another server, or start from a template.',
  example: '{prefix}config export\n{prefix}config export automod welcome\n{prefix}config import\n{prefix}config template gaming\n{prefix}config import confirm',
  usage: '{prefix}config export [area ...]\n{prefix}config import  (attach the file)\n{prefix}config template [name]\n{prefix}config import confirm\n{prefix}config areas',
  requiredPermission: Permissions.MANAGE_GUILD,
  cooldown: 10,

  async execute({ client, message, args, prefix }) {
    const guildId = message.guildId;
    const userId = message.author.id;
    const sub = (args[0] ?? '').toLowerCase();
    const areas = exportableAreas();

    if (sub === 'areas' || !sub) {
      return message.reply({ embeds: [Embed.info(
        `\`${prefix}config export\` saves every area below as a file. Name areas to save only those, like \`${prefix}config export automod welcome\`.\n` +
        `\`${prefix}config import\` with the file attached shows what would change, then \`${prefix}config import confirm\` applies it.\n\n` +
        areas.map(a => `\`${a.id}\` ${a.label}`).join('\n'), 'Settings files').toJSON()] });
    }

    if (sub === 'export') {
      const want = args.slice(1).map(a => a.toLowerCase());
      const unknown = want.filter(w => !areas.some(a => a.id === w));
      if (unknown.length) return message.reply({ embeds: [Embed.warning(`Not an area: ${unknown.map(u => `\`${u.slice(0, 30)}\``).join(', ')}. \`${prefix}config areas\` lists them.`).toJSON()] });
      let meta;
      try { meta = await metaOf(client, guildId); }
      catch { return message.reply({ embeds: [Embed.warning('Fluxer didn\'t answer, so channel and role names can\'t be read. Try again in a minute.').toJSON()] }); }
      const file = exportConfig(db, guildId, meta, { areaIds: want.length ? want : null, sourceName: message.guild?.name ?? null });
      const n = Object.keys(file.areas).length;
      if (!n) return message.reply({ embeds: [Embed.info('Nothing is set up in those areas yet, so there\'s nothing to save.').toJSON()] });
      return message.reply({
        content: `This server's setup: ${n} ${n === 1 ? 'area' : 'areas'}. Settings only, no members, cases or messages. Import it elsewhere with \`${prefix}config import\`.`,
        files: [{ name: `bloo-settings-${guildId}.json`, data: Buffer.from(JSON.stringify(file, null, 2)) }],
      });
    }

    // Shows what an import would change and keeps it for "import confirm".
    const previewImport = (payload, meta, key) => {
      const plan = planImport(db, guildId, meta, payload).filter(p => p.diff);
      if (!plan.length) return message.reply({ embeds: [Embed.info('This server already matches that, so there\'s nothing to import.').toJSON()] });
      pending.set(key, { payload, areas: plan.map(p => p.id), at: Date.now() });
      const lines = plan.map(p => `• **${p.label}**: ${summarizePlan(p)}${p.unmatched.length ? `\n  No match here for ${p.unmatched.slice(0, 5).join(', ')}${p.dropped ? `; ${p.dropped} ${p.dropped === 1 ? 'entry' : 'entries'} left out` : ''}` : ''}`);
      const from = payload.source?.name ? ` from ${payload.source.name}` : '';
      return message.reply({
        embeds: [Embed.info(`${lines.join('\n').slice(0, 3500)}\n\nEach area listed replaces this server's settings for it. Run \`${prefix}config import confirm\` within 10 minutes to go ahead. To bring in only some areas, use the dashboard's Copy Settings page.`, `Import${from}`).toJSON()],
        allowedMentions: { parse: [] },
      });
    };

    if (sub === 'template' || sub === 'templates') {
      const name = args.slice(1).join(' ').trim();
      if (!name) {
        return message.reply({ embeds: [Embed.info(
          listTemplates().map(t => `**${t.name}** (\`${prefix}config template ${t.id}\`)\n${t.description}`).join('\n\n') +
          `\n\nA template shows what it would change first. Channels like #mod-log and #welcome are matched by name, so create them before or after, and anything missing is listed.`,
          'Starter templates').toJSON()] });
      }
      if (!await hasDashTier(db, guildId, userId, 'co_owner')) {
        return message.reply({ embeds: [Embed.warning('Applying a template replaces whole areas at once, so it needs the dashboard Co-Owner tier or the server owner.').toJSON()] });
      }
      const t = getTemplate(name);
      if (!t) return message.reply({ embeds: [Embed.warning(`There's no template called \`${name.slice(0, 30)}\`. \`${prefix}config template\` lists them.`).toJSON()] });
      let meta;
      try { meta = await metaOf(client, guildId); }
      catch { return message.reply({ embeds: [Embed.warning('Fluxer didn\'t answer, so channels and roles can\'t be matched. Try again in a minute.').toJSON()] }); }
      return previewImport({ ...t, source: { name: `the ${t.template.name} template` } }, meta, `${guildId}:${userId}`);
    }

    if (sub === 'import') {
      if (!await hasDashTier(db, guildId, userId, 'co_owner')) {
        return message.reply({ embeds: [Embed.warning('Importing settings replaces whole areas at once, so it needs the dashboard Co-Owner tier or the server owner.').toJSON()] });
      }
      const key = `${guildId}:${userId}`;
      let meta;
      try { meta = await metaOf(client, guildId); }
      catch { return message.reply({ embeds: [Embed.warning('Fluxer didn\'t answer, so channels and roles can\'t be matched. Try again in a minute.').toJSON()] }); }

      if ((args[1] ?? '').toLowerCase() === 'confirm') {
        const p = pending.get(key);
        if (!p || Date.now() - p.at > PENDING_MS) {
          pending.delete(key);
          return message.reply({ embeds: [Embed.warning(`There's no import waiting. Send \`${prefix}config import\` with the file attached first.`).toJSON()] });
        }
        pending.delete(key);
        const applied = applyImport(db, guildId, meta, p.payload, p.areas, { actorId: userId, prefix });
        if (!applied.length) return message.reply({ embeds: [Embed.info('Everything already matched, so nothing changed.').toJSON()] });
        return message.reply({ embeds: [Embed.success(
          applied.map(a => `• ${a.label}: ${summarizePlan(a)}${a.changeId ? ` (undo: \`${prefix}changes undo ${a.changeId}\`)` : ''}`).join('\n'),
          'Settings imported').toJSON()] });
      }

      const file = attachmentsOf(message).find(a => /\.json$/i.test(a.filename ?? a.name ?? a.url ?? '') || a.contentType?.includes('json'));
      if (!file) return message.reply({ embeds: [Embed.warning(`Attach a settings file (made with \`${prefix}config export\` or the dashboard) to this message.`).toJSON()] });
      if ((file.size ?? 0) > MAX_IMPORT_BYTES) return message.reply({ embeds: [Embed.warning('That file is bigger than a Bloo settings file can be (1 MB).').toJSON()] });
      let payload;
      try {
        const res = await fetch(file.url, { signal: AbortSignal.timeout(15_000) });
        const text = await res.text();
        if (text.length > MAX_IMPORT_BYTES) throw new ImportError('That file is bigger than a Bloo settings file can be (1 MB).');
        try { payload = JSON.parse(text); } catch { throw new ImportError('That file isn\'t a Bloo settings file (it isn\'t valid JSON).'); }
        return previewImport(payload, meta, key);
      } catch (err) {
        if (err instanceof ImportError) return message.reply({ embeds: [Embed.warning(err.message).toJSON()] });
        return message.reply({ embeds: [Embed.warning('The file couldn\'t be read. Try attaching it again.').toJSON()] });
      }
    }

    return message.reply({ embeds: [Embed.warning(`Use \`${prefix}config export\`, \`${prefix}config import\`, \`${prefix}config template\` or \`${prefix}config areas\`.`).toJSON()] });
  },
};
