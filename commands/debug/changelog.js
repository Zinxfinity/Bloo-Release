// ============================================================
//  commands/debug/changelog.js
//  Category : Debug  |  Access: Bot Owner
//
//  Writes and publishes Bloo's changelog. Same records and rules as the
//  dashboard's Developer → Changelog, both use handlers/changelog.js.
//
//  b!changelog                                  drafts waiting to publish
//  b!changelog add [tag,tag] <title> | <body>    new draft entry
//  b!changelog edit <id> <title> | <body>        rewrite a draft
//  b!changelog tags <id> <tag,tag>               set a draft's tags
//  b!changelog remove <id>                       delete a draft
//  b!changelog mention <id> <@user|id|Name#1234> [bug|idea] [for ...]
//                                                🏅 line on the draft, and a
//                                                Contributor credit when the
//                                                person is a user, not a name
//  b!changelog mention <id> off                  take the 🏅 line off
//  b!changelog credit <@user|id> [Name#1234] [all|1,3]  list, then credit
//                                                credit on published entries
//                                                that named them without an ID
//  b!changelog publish <2.1.0|patch|minor|major> publish drafts and post them
//  b!changelog repost <version>                  post a release to Fluxer again
//  b!changelog latest                            show the last release
// ============================================================

import { Embed } from '../../config/embeds.js';
import {
  TAGS, listDrafts, addDraft, editDraft, deleteDraft, publish, postRelease,
  listReleases, latestRelease, suggestVersion, webhookSummary,
  addMention, removeMention, MENTION_REASONS, creditRelease, creditPastEntries, resolveCreditName,
} from '../../handlers/changelog.js';
import { creditContributor, hasChangelogCredit, ROLE_NOTES, ContributorError } from '../../handlers/contributors.js';
import { fitLines } from '../../utils/format.js';

const splitTitle = text => {
  const [title, ...body] = text.split('|');
  return { title: title.trim(), body: body.join('|').trim().replace(/\\n/g, '\n') };
};
const looksLikeTags = s => /^[a-z,]+$/.test(s ?? '') && s.split(',').every(t => TAGS.includes(t));

export default {
  name: 'changelog',
  aliases: ['release', 'releases'],
  description: 'Write and publish Bloo\'s changelog.',
  usage: '{prefix}changelog [add|edit|tags|remove|mention|credit|publish|repost|latest]',
  requiredPermission: 'BOT_OWNER',
  cooldown: 0,

  async execute({ message, args, prefix, client }) {
    const P = prefix ?? 'b!';
    const by = message.author.id;
    const reply = embed => message.reply({ embeds: [embed.toJSON()] }).catch(() => {});
    const sub = (args[0] ?? 'list').toLowerCase();
    const help = `\`${P}changelog add [${TAGS.slice(0, 3).join(',')}…] <title> | <body>\` (use \\n for a new line, "- " for bullets)
\`${P}changelog edit <id> <title> | <body>\` · \`${P}changelog tags <id> <tags>\` · \`${P}changelog remove <id>\`
\`${P}changelog mention <id> <@user|id|Name#1234> [bug|idea] [for …]\` honourable mention, and a Contributor credit for a user
\`${P}changelog credit <@user|id|Name#1234> [all|1,3]\` lists published entries naming someone without an ID, then credits the ones you pick
\`${P}changelog publish <${suggestVersion('patch')}|patch|minor|major>\` · \`${P}changelog repost <version>\``;

    try {
      if (sub === 'list') {
        const drafts = listDrafts();
        const hook = webhookSummary();
        const lines = drafts.map(d => `**#${d.id} ${d.title}**${d.tags.length ? ` · ${d.tags.join(', ')}` : ''}${d.source === 'deploy' ? ' · from a deploy' : d.source?.startsWith('day:') ? ` · ${d.source.slice(4)}` : ''}`);
        const last = latestRelease();
        return reply(Embed.info(
          `${lines.length ? fitLines(lines) : 'No drafts waiting.'}\n\n${last ? `Last release: **v${last.version}** (build ${last.build})` : 'Nothing published yet.'}` +
          `\nWebhook: ${hook.configured ? `set (${hook.hint})` : 'not set, releases will only appear on the website'}\n\n${help}`,
          '📝 Changelog drafts'));
      }

      if (sub === 'add') {
        let rest = args.slice(1);
        const tags = looksLikeTags(rest[0]) ? rest.shift().split(',') : [];
        const { title, body } = splitTitle(rest.join(' '));
        const e = addDraft({ title, body, tags }, by);
        return reply(Embed.success(`Draft **#${e.id}** added.`, 'Changelog'));
      }

      if (sub === 'edit') {
        const { title, body } = splitTitle(args.slice(2).join(' '));
        const e = editDraft(args[1], { title, body });
        return reply(Embed.success(`Draft **#${e.id}** updated.`, 'Changelog'));
      }

      if (sub === 'tags') {
        const e = editDraft(args[1], { tags: args[2] ?? '' });
        return reply(Embed.success(`Draft **#${e.id}** tags: ${e.tags.join(', ') || 'none'}.`, 'Changelog'));
      }

      if (sub === 'remove' || sub === 'delete') {
        deleteDraft(args[1]);
        return reply(Embed.success(`Draft **#${args[1]}** removed.`, 'Changelog'));
      }

      // Honourable mention on a draft. With a user (mention or ID) it also
      // credits them as a Contributor (badge, role, Contributors page), once
      // per draft. A typed name like Aplyet#5424 only adds the line.
      if (sub === 'mention' || sub === 'thanks') {
        const draftId = args[1];
        const target = args[2];
        if (!draftId || !target) return reply(Embed.info(`\`${P}changelog mention <draft id> <@user|id|Name#1234> [bug|idea] [for …]\`\n\`${P}changelog mention <draft id> off\` takes the line off.`, 'Honourable mention'));
        if (['off', 'remove', 'none'].includes(target.toLowerCase())) {
          return reply(removeMention(draftId) ? Embed.success(`Honourable mention taken off draft **#${draftId}**. Any Contributor credit stays; \`${P}contributor list\` and \`remove\` manage those.`, 'Changelog') : Embed.info(`Draft **#${draftId}** has no honourable mention.`));
        }
        let rest = args.slice(3);
        const kind = ['bug', 'idea', 'other'].includes(rest[0]?.toLowerCase()) ? rest.shift().toLowerCase() : 'idea';
        const why = rest.join(' ') || MENTION_REASONS[kind];
        const userId = target.match(/^<@!?(\d{15,22})>$|^(\d{15,22})$/)?.slice(1).find(Boolean) ?? null;
        let name = target, credited = '';
        if (userId) {
          const u = await client.users.fetch(userId).catch(() => null);
          if (!u) return reply(Embed.warning('Couldn\'t find that user.'));
          name = u.discriminator && u.discriminator !== '0' ? `${u.username}#${u.discriminator}` : u.username;
        }
        const draft = addMention(draftId, name, why);
        if (userId) {
          const note = String(draft.title).slice(0, 200); // just what they helped with
          const already = hasChangelogCredit(userId, draft.title);
          if (!already) {
            const { role } = await creditContributor({ userId, name: name.replace(/#\d+$/, ''), kind, note }, message.author.id);
            credited = `\nCredited as a Contributor (${kind === 'bug' ? 'bug report' : kind}): 🏅 on their card and the Contributors page. ${ROLE_NOTES[role] ?? ''}`.trimEnd();
          } else credited = '\nAlready credited as a Contributor for this one.';
        } else {
          credited = `\n-# Use their @mention or ID instead of a name to also give them the Contributor badge.`;
        }
        return reply(Embed.success(`Draft **#${draft.id}** now ends with:\n${draft.body.split('\n').pop()}${credited}`, 'Honourable mention'));
      }

      // Published entries that named someone without an ID gave no badge.
      // Without numbers this only lists them, next to what the person is
      // already credited for, because a hand credit often covers the same
      // thing. "all" or "1,3" credits those entries. The name defaults to
      // their Fluxer name now; give the old one if they renamed.
      if (sub === 'credit') {
        // Name#1234 works too: it's looked up the way publish does.
        const tagged = /^.+#\d{4}$/.test(args[1] ?? '') && !/^<@/.test(args[1]) ? args[1] : null;
        const userId = (args[1] ?? '').match(/^<@!?(\d{15,22})>$|^(\d{15,22})$/)?.slice(1).find(Boolean)
          ?? (tagged ? await resolveCreditName(tagged) : null);
        if (tagged && !userId) return reply(Embed.warning(`Couldn't find **${tagged}** in the support server or on an earlier credit. Use their @mention or ID instead: \`${P}changelog credit <@user|id> ${tagged}\``, 'Changelog credit'));
        if (tagged) args.splice(2, 0, tagged); // the entries were written under that name
        if (!userId) return reply(Embed.info(`\`${P}changelog credit <@user|id|Name#1234> [Name#1234] [all|1,3]\`
Lists published entries that name them without a credit (a day-file credit with no ID, or a 🏅 line), next to what they're already credited for. Add \`all\` or the numbers to credit those. The name defaults to their Fluxer name; give the one the entries used if they've renamed.`, 'Changelog credit'));
        const rest = args.slice(2);
        const last = (rest[rest.length - 1] ?? '').toLowerCase();
        const pick = last === 'all' ? 'all' : /^\d+(,\d+)*$/.test(last) ? last.split(',').map(Number) : null;
        if (pick) rest.pop();
        const u = await client.users.fetch(userId).catch(() => null);
        if (!u) return reply(Embed.warning('Couldn\'t find that user.'));
        const name = rest.join(' ').trim() || (u.discriminator && u.discriminator !== '0' ? `${u.username}#${u.discriminator}` : u.username);
        const { entries, existing } = await creditPastEntries(name, userId, by, pick);
        if (!entries.length) return reply(Embed.info(`No published entry names **${name}** without a credit. If they were written under another name, add it: \`${P}changelog credit ${args[1]} OldName#1234\``, 'Changelog credit'));
        const lines = entries.map(e => `${e.credited ? '🏅' : `**${e.n}.**`} v${e.version}: ${e.title}`);
        const had = existing.length ? `\n\n**Already credited for:**\n${fitLines(existing.map(n => `· ${n}`))}` : '';
        if (!pick) {
          return reply(Embed.info(`Entries naming **${name}** without a credit:\n${fitLines(lines)}${had}\n\nSkip any that one of their existing credits already covers. \`${P}changelog credit ${args[1]}${rest.length ? ` ${rest.join(' ')}` : ''} 1,3\` credits those, \`all\` credits every one.`, 'Changelog credit'));
        }
        const done = entries.filter(e => e.credited).length;
        return reply(Embed.success(`Credited **${name}** on ${done} entr${done === 1 ? 'y' : 'ies'}.\n${fitLines(lines)}`, 'Changelog credit'));
      }

      if (sub === 'publish') {
        const want = (args[1] ?? '').toLowerCase();
        const version = ['patch', 'minor', 'major'].includes(want) ? suggestVersion(want) : want;
        const release = publish({ version }, by);
        const post = await postRelease(release.id);
        const thanks = await creditRelease(release, by).catch(() => ({ credited: [], nameOnly: [] }));
        const thanksLine = (thanks.credited.length ? `\n🏅 Credited as Contributors: ${thanks.credited.join(', ')}.` : '')
          + (thanks.nameOnly.length ? `\n-# Named without an ID, so no badge: ${thanks.nameOnly.join(', ')}. \`${P}changelog credit @user\` credits them on every entry that named them.` : '');
        const where = post.status === 'posted' ? 'Posted to the changelog channel.' : post.status === 'skipped' ? 'No webhook is set, so it is only on the website.' : `The Fluxer post failed (${post.error}). Retry with \`${P}changelog repost ${release.version}\`.`;
        return reply(Embed.success(`**v${release.version}** (build ${release.build}) is live with ${release.entries.length} entr${release.entries.length === 1 ? 'y' : 'ies'}.\n${where}\n${release.url}${thanksLine}`, 'Published'));
      }

      if (sub === 'repost') {
        const r = listReleases({ limit: 50 }).find(x => x.version === String(args[1] ?? '').replace(/^v/, ''));
        if (!r) return reply(Embed.warning(`No release called \`${args[1] ?? ''}\`.`));
        const post = await postRelease(r.id);
        return reply(post.ok ? Embed.success(`v${r.version} posted again.`, 'Changelog') : Embed.warning(`Not posted: ${post.error ?? 'no webhook is set'}.`));
      }

      if (sub === 'latest') {
        const r = latestRelease();
        if (!r) return reply(Embed.info('Nothing published yet.'));
        return reply(Embed.info(fitLines(r.entries.map(e => `**${e.title}**\n${e.body}`), { sep: '\n\n' }), `v${r.version} · build ${r.build}`));
      }

      return reply(Embed.info(help, 'Changelog'));
    } catch (e) {
      return reply(Embed.warning(e.status ? e.message : `Something went wrong: ${e.message}`));
    }
  },
};
