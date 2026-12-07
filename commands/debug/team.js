// ============================================================
//  commands/debug/team.js
//
//  !team                          , who's on the Bloo team, and who was
//  !team add <@user|id> <role>    , give someone a team role
//  !team remove <@user|id> <role> , they've left: shows as Former <role>
//  !team forget <@user|id> <role> , delete a role added by mistake
//  !team sync                     , re-check the automatic roles now
//
//  Roles: developer, admin, staff, ecoadmin, beta. Developer, Economy Admin
//  and Beta Tester are also kept up to date automatically (handlers/teamRoles.js).
// ============================================================

import { Embed } from '../../config/embeds.js';
import { TEAM_ROLES, ROLE_ALIASES, addTeamRole, endTeamRole, forgetTeamRole, listTeam, syncAutoRoles, FORMER_EMOJI } from '../../handlers/teamRoles.js';

const idOf = arg => String(arg ?? '').match(/\d{15,22}/)?.[0] ?? null;
const roleNames = Object.entries(TEAM_ROLES).map(([k, v]) => `${v.emoji} \`${k === 'eco_admin' ? 'ecoadmin' : k}\` ${v.label}${v.auto ? ' (also automatic)' : ''}`).join('\n');
const year = s => new Date(s * 1000).toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' });

export default {
  name: 'team',
  aliases: ['teamroles'],
  description: 'Manage Bloo team badges: developer, admin, staff and the rest.',
  usage: '{prefix}team [add | remove | forget <@user|id> <role> | sync]',
  requiredPermission: 'BOT_OWNER',
  cooldown: 0,

  async execute({ message, args, prefix }) {
    const P = prefix ?? 'b!';
    const reply = e => message.reply({ embeds: [e.toJSON()], allowedMentions: { parse: [] } });
    const sub = args[0]?.toLowerCase();

    if (sub === 'sync') {
      const n = await syncAutoRoles();
      return reply(Embed.success(`Checked the automatic roles.${n ? ` ${n} became former.` : ' Nothing changed.'}`, 'Team'));
    }

    if (['add', 'remove', 'forget'].includes(sub)) {
      const userId = idOf(args[1]);
      const role = ROLE_ALIASES[String(args[2] ?? '').toLowerCase().replace(/[^a-z_]/g, '')];
      if (!userId || !role) return reply(Embed.info(`\`${P}team ${sub} <@user|id> <role>\`\n\n${roleNames}`, 'Team'));
      const def = TEAM_ROLES[role];
      if (sub === 'add') {
        addTeamRole(userId, role, message.author.id);
        return reply(Embed.success(`<@${userId}> now has ${def.emoji} **${def.label}**. It shows on their rank card, badge wall and character sheet, and they can pick the title *${def.title}*.`, 'Team'));
      }
      if (sub === 'remove') {
        return reply(endTeamRole(userId, role)
          ? Embed.success(`<@${userId}> is now ${FORMER_EMOJI} **Former ${def.label}**.${def.auto ? ` If they're still listed in the automatic source, the next sync gives the role back.` : ''}`, 'Team')
          : Embed.warning(`<@${userId}> isn't a current ${def.label}.`));
      }
      return reply(forgetTeamRole(userId, role)
        ? Embed.success(`Removed ${def.label} from <@${userId}> completely. No former badge is left.`, 'Team')
        : Embed.warning(`<@${userId}> has no ${def.label} record.`));
    }

    const rows = listTeam();
    if (!rows.length) return reply(Embed.info(`Nobody is on the team list yet. \`${P}team add <@user|id> <role>\`\n\n${roleNames}`, 'Team'));
    const lines = rows.map(r => {
      const def = TEAM_ROLES[r.role];
      return r.until == null
        ? `${def.emoji} <@${r.user_id}> · ${def.label} since ${year(r.since)}${r.source === 'auto' ? ' · auto' : ''}`
        : `${FORMER_EMOJI} <@${r.user_id}> · Former ${def.label} (${year(r.since)} to ${year(r.until)})`;
    });
    return reply(Embed.info(lines.slice(0, 40).join('\n'), 'Bloo Team')
      .setFooter({ text: `${P}team add | remove | forget <@user|id> <role> · ${P}team sync` }));
  },
};
