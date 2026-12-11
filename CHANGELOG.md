# Changelog

This is what changed in each version of the self-hosted release, newest first. I write it for people running their own copy, so it leaves out anything that only affects the Bloo I host: the dashboard, the website, the status page and the economy. The changelog for the hosted Bloo is at [bloo-bot.xyz/docs/changelog](https://bloo-bot.xyz/docs/changelog/).

Each heading is the day I published that version here. If you're a few versions behind, read every section down to the one you're on, and do whatever its "Before you update" part asks. How to update is in `docs/README.md`.

## 11 December 2026

This brings the release up to date with the Bloo I host, as it runs in production on 11 December.

### Before you update

- `INVITE_GUILD_ID` is now called `BOTINVITE_LOCK_SERVER_ID`. It still only locks the `b!botinvite` links to one server, and it was easy to mistake for your support server's ID. The old name keeps working, so nothing breaks if you leave it, but rename the line in your `.env` when you next edit it.
- Fluxer is retiring its fluxer.app addresses on 1 November 2027, so your bot now talks to `https://fluxer.com/api`. If your `.env` sets `FLUXER_API=https://api.fluxer.app`, change it to `https://fluxer.com/api` or delete the line. Webhook URLs in your `.env` (`STARTUP_WEBHOOK_URL`, `ERROR_WEBHOOK_URL` and the rest) work at either address until then, but it's worth changing `https://api.fluxer.app/webhooks/` to `https://fluxer.com/api/webhooks/` now. If you run on your own Fluxer with `FLUXER_INSTANCE`, none of this applies.
- Two new optional settings, both left out by default: `GATEWAY_IGNORED_EVENTS` (which Fluxer events your bot doesn't receive) and `STATUS_PUBLISH=off` (stops your bot publishing its outage posts to servers that follow the status channel). See `.env.example`.

### New

- `b!ticket open @member [type] <reason>` lets staff open a ticket for a member, for example to follow up on a report. The ticket is the member's, the same as one they opened from the panel. Its first message pings them and shows who opened it and why, and both also show in `b!ticket case` and the transcript. It works for blacklisted members and switched-off ticket types. It needs Kick Members by default; change that with `b!permissions role ticketopen @Role`.
- Locking a stage channel now also stops members raising a hand to ask to speak, as well as speaking. Unlocking puts it back as it was. This covers `b!lockdown`, scheduled locks and the safeword's channel locks.

### Fixed

- Automod, the word filter and link enforcement now check forwarded messages, which used to slip past all three.
- Picture-only messages count towards automod's message spam and show up in the message log.
- Threads and forum posts follow their channel: a thread in a channel exempt from the word filter or links, ignored by the message log, or set as a bot channel is treated the same way.
- An edit to a message your bot hadn't seen before could skip the checks, or punish without deleting the message. Both are fixed.
- Messages removed by the filters no longer earn XP.
- Name scanning now also runs when a member changes their nickname, not only when they join. Staff, bots and exempt roles are skipped.
- Link enforcement now respects `b!links allow` domains and exempt channels, and its notices (and the word filter's) are sent at most once every 10 seconds per member.
- The message log no longer says the author deleted messages that your bot removed itself.
- Role Persist no longer gives back staff roles on rejoin unless a rule or a manual pin covers them.
- `b!warn` can no longer warn yourself or the bot.
- A `b!ban hard` that waited for approval was logged as an ordinary ban, so it skipped the Hardban case layout. It's logged as a hardban now, and still counts towards the ban limit.

### If you've changed the code

- `setAntiRaidField` in `handlers/antiRaid/` works on older databases now (they lacked its `updated_at` column, which is added on startup), and its `mode` field writes `verify_mode`, the column the verification panel reads.
- `config/instance.js` has `isApiUrl()`, and the request guard paces by host and path, because fluxer.com also serves Fluxer's web app. `restBase()` returns `https://fluxer.com/api` on Fluxer itself.
- `utils/messageScope.js` answers whether a message's channel, or its parent for a thread, is exempt or ignored. Use it in new message checks so threads behave like their channel.

## 7 December 2026

### Before you update

- **You need Node.js 22.19 or newer.** Bloo now runs on version 3.4 of the Fluxer library, whose request library needs it. On anything older, the bot exits as soon as it starts. Check with `node -v`, update Node if needed, then run `pnpm install` and `pnpm rebuild`.
- **Your copy now deletes data for servers it has left.** Once a server has been missing from your bot's server list for 7 days, its settings, XP, moderation history and the rest are erased. The check runs 10 minutes after startup, then daily. Adding the bot back within those 7 days keeps everything, and suggestions, feedback and bug reports are never touched. If you removed your bot from a server and want its data kept, back up `data/` before you update. `pnpm run cleanup:guilds` shows which servers are marked.
- Change `WS_LOGIN_TIMEOUT` in your `.env` from 10000 to 90000, or delete the line. Fluxer can take up to 15 seconds to answer the login request, so a 10 second limit failed every time it was slow. Bloo now raises anything under 60000 to 60000, so an old value won't break anything, but 90000 is the new default.
- If you set `GATEWAY_IGNORED_EVENTS` in your `.env` yourself, take `VOICE_STATE_UPDATE` out of it, or voice logging (see New) will never post. Without the line, the default already allows it.
- New optional setting, `FLUXER_INSTANCE`: leave it blank unless you run your own Fluxer (see New, below).
- New optional setting, `FLUXER_MAX_RPS` (default 20): the most requests a second the bot sends to Fluxer. A bot's global limit is 50 a second unless Fluxer has raised it for you. Route limits are separate: when a route is limited for 30 seconds or more, the bot pauses just that route, or every route if Fluxer says the limit was global. The log line names the limit's scope and bucket, which Fluxer asks for if you report a rate limit.

### Fewer requests to Fluxer

Fluxer cut the hosted Bloo off for an hour at a time when it sent too many requests, so this update is mostly about sending fewer and recovering better.

- Every request to Fluxer is paced, and when Fluxer asks for a long wait on one kind of request, Bloo pauses that kind only.
- If Fluxer is rate limiting your token when the bot starts, it now waits and logs until when, instead of exiting. Exiting meant your process manager restarted it, it asked again, and the wait never ended.
- Giveaway messages are only edited when something on them changes, at most once every 5 seconds each. A busy poll updates at most every 5 seconds.
- Reaction role, role menu and auto-role changes that Fluxer refuses during a slowdown are queued and applied once it allows them again. If someone clicks twice in that time, their last click wins.
- A slowdown or a Fluxer error no longer counts toward pausing a feed, and posts that couldn't go out are sent a few minutes later instead of being skipped.
- A daily digest whose channel was deleted turns itself off. One that hits a slowdown is sent an hour later.
- Lost connections are no longer sent to `ERROR_WEBHOOK_URL`, since the report would go over the connection that just failed. They're logged, and the watchdog alerts on them. If the error webhook itself can't be reached, reports are held for a minute.

### New

- Bloo can run on a self-hosted Fluxer instance. Set `FLUXER_INSTANCE` to your instance's address and use a bot token from that instance. Bloo reads the instance's `/.well-known/fluxer` page for everything else. Left blank, it runs on Fluxer itself as before. See "Running on a self-hosted Fluxer" in `docs/README.md`.
- `b!botinvite` links your own bot now, using `FLUXER_CLIENT_ID` (or the bot's ID), `INVITE_PERMISSIONS` and `INVITE_GUILD_ID`. It used to link the official Bloo with Administrator whatever you'd set. It now gives two links: Administrator, and a limited link with only the 17 permissions the bot's features use. New optional setting `INVITE_LIMITED_PERMISSIONS` changes the limited link (default `1100518649046`); set it to `0` to hide it.
- `b!confess` works in the server as well as in DMs. Bloo deletes the message first, then posts the confession anonymously. It needs Manage Messages, and staff can make confessions DM only with `b!confess inserver off`. Confessions with a word-filtered word aren't sent, and only the member is told. With approval on, the server owner can let reviewers see who sent each one with `b!confess showauthor on`.
- `b!botprofile` lets a server's Administrators change your bot's nickname, avatar, banner, bio and accent colour in that server only. `b!botprofile reset` puts it back.
- `b!ticket limit one` lets members have one open ticket at a time. The default is still one of each type (`b!ticket limit type`).
- Each part of `b!ban` (softban, hardban, banpending, banconfig, banoverride, banunlock) has its own permission now, for example `b!permissions role banconfig @SeniorStaff`.
- Voice logging. `b!modlog enable voice` posts to the message log when a member joins, leaves or moves between voice channels. Mutes and screen sharing aren't logged, bots are left out unless bot messages are logged, ignored channels are skipped, and each server gets at most 30 voice entries a minute.
- Banned members can appeal without the server's ID. They DM your bot `appeal` to see the servers they're banned from that take appeals, then send `appeal <number> <reason>`. The bot checks the bans with Fluxer when asked and stores nothing new. `appeal <server id> <reason>` still works.
- `b!rr keep on` leaves members' reactions on reaction role and role menu messages instead of clearing them after each pick. Taking a reaction off then removes its role. `b!rr keep off` goes back to clearing them.
- The giveaway Entries count updates within a few seconds of someone entering, instead of up to a minute later.
- `b!giveaway reactions remove` has your bot take each member's 🎉 off once their entry is accepted. `keep` (the default) leaves them.
- Feeds can post to forum and media channels. Each new item becomes its own post, titled after the item. Pick the forum with `b!webhook add` or `b!webhook edit <id> channel` like any other channel. `b!webhook tags <id> News, Patch Notes` tags every post (up to 5), and `b!webhook tags <id> match on` also adds tags matching each item's own categories. A forum that requires a tag pauses the feed, with instructions, until one is set; tags deleted from the forum are dropped from the feed.
- A feed's ping role only pings that role now. A saved ping value that wasn't a real role ID, or was the server's own ID (@everyone), is ignored.
- FluxerList now allows 3,000 API requests per 30 days per key. Your bot checks its voter list every 30 minutes instead of every 10 (the old rate alone was 4,320 a month), and posts its server count at most once an hour. New votes can take up to 30 minutes to give Supporter perks; `b!vote` still checks one person straight away.
- The case log can be set up per type of case with `b!modlog action <type> ...`: its own channel (`channel #channel`), not posted but still recorded (`off`), a colour (`color #hex`), your own title, text and footer with placeholders such as `{target}` and `{reason}` (`title`, `text`, `footer`; `b!modlog placeholders` lists them), hidden standard fields (`fields off`), a card or plain text (`style`), and a ping (`ping @role`, `here` or `everyone`). Nobody is pinged unless a ping is set, mentions in a layout or reason never notify anyone, and setting `here` or `everyone` needs Mention Everyone. `b!modlog actions` lists every type and `preview` shows one.
- Confessions can go in a forum channel. Each confession gets its own post and its anonymous replies go inside it. `b!confess tag <name>` sets the tag for forums that require one. `b!confess setup` and `modchannel` now check the channel type.
- `b!embed field <id> add Name ;; Value` can leave either side empty, for a field with just a name or just a value.
- `b!quote` draws quote cards: the author's picture on one side and their words on the other. `b!quotecard` sets the look per server (templates, picture style and side, colours, font, corner label, date) with a preview, and `b!quotecard format embed` keeps the old embed. Cards need the `canvas` package, like rank cards; without it the embed is used. `b!quote` now only quotes from channels the person can see.
- `b!welcome afterrole @role` holds the welcome message, card and DM until a new member gets that role, for servers that verify members first. Members who leave first, or don't get it within 7 days, aren't welcomed.
- Feed posts in forum channels attach the item's picture, so the forum gallery shows a thumbnail. Pictures on private or local network addresses aren't fetched.
- Two new owner tools for you. `b!blacklist add <serverId> <reason>` turns your bot off in a server and for its owner, and anyone there who uses a command is shown the reason. `b!servernotice send <serverId> <title> ;; <message>` DMs a server's owner about a problem.
- `b!health` checks your bot's setup in a server: settings pointing at deleted channels or roles, roles it hands out that sit above its own role, permissions it's missing for features that are on, log channels it can't post in, and paused feeds. `b!health all` also lists features not set up yet. It needs Manage Server and sends three requests to Fluxer each time.
- `b!config export` saves a server's settings as a file (no members, cases or messages), with channels and roles stored by name. `b!config import` with the file attached shows what would change in another server, matching names there, and `b!config import confirm` applies it. Importing needs the server owner or the dashboard Co-Owner tier.
- `b!recap` posts a weekly summary for members in a channel you pick: new members, messages and the three most active (these need `b!analytics on`), who levelled up, giveaways and tickets. Members hidden from the XP leaderboard or with private stats are never named, and `b!recap names off` shows counts only. Level-ups from chatting are now recorded for it and deleted after 30 days.
- `b!staffstats [7|30|90]` shows cases, warnings, tickets closed and settings changes per staff member. Server owners and dashboard Admins see everyone, other staff only themselves.
- `b!health` also shows setup progress. When every core step is done, the server owner gets a 🏛️ Server Architect badge on their rank card.
- `b!config template` lists three starter templates (gaming, support, friends), and `b!config template <name>` previews one for `b!config import confirm`. They live in `config/templates/` if you want to write your own.
- `b!changes` lists settings changes and `b!changes undo <number>` reverts one. On a self-hosted copy without the dashboard the list only holds imports and undos, since the dashboard is what records ordinary saves. Entries are kept 30 days.
- Many more log types, in six groups: messages (now also pins and cleared reactions), members (now also avatar changes), voice (now also moderators moving or disconnecting people), channels and roles, server (settings, emoji and stickers, webhooks, bots added), and invites and threads. `b!modlog enable <type | group | all>` turns them on; existing settings carry over and the new types start off. Give your bot View Audit Log so entries say who did it; pins, voice moderation, emoji, webhooks and bots added need it to work at all.
- Logs can go to a forum, with one post per group, and each group can have its own channel: `b!modlog logchannel <group | all> <#channel | off>`.
- Log entries link to the message and show the person's server nickname. Deleted messages show when they were sent and deleted, and who deleted them. A purge is one entry. A new embed style: `b!modlog style logs embed`.
- Ticket close tags. `b!close re Sorted` closes a ticket as Resolved; `dup`, `nr` and `inv` come ready-made too, and `b!ticket closetag` adds, renames and removes them. The tag shows on the close message, the transcript and `b!ticket case`.
- `b!safeword` sets a phrase members can say when something is wrong and no moderator is around. Your bot then does what the server chose, for a set time (1 minute to 24 hours): slowmode in that channel, lock that channel or a list of them, turn Raid Mode on, and post an alert that can ping a role. Afterwards it puts back what it changed, and `b!safeword end` stops it early. The phrase only counts as a whole message. Servers choose who can use it, who skips the limits, how often each member and channel can use it per day, and whether going past the limit gets a warning or a timeout. Off until a server switches it on.

### Fixed

- Economy commands and their aliases no longer reply when the economy isn't available, isn't turned on in the server, or has no channel set. With a prefix like `b`, chat such as "bah nice" matched the alias `ah` and got an economy message.
- When Fluxer refuses a role change for permissions (the bot's role is below that role, or it lacks Manage Roles), the role is now locked in that server: the owner is told once, one line is logged, and reaction roles, role menus, auto-role and level rewards stop trying that role. Every 10 minutes the next use tries again, and the role unlocks once it works. Before, every click logged a warning.
- Giveaways now check the minimum level and account age when someone enters. Both could be set with `b!giveaway edit` but were never checked, so anyone could enter. A reaction that doesn't count is removed.
- `b!giveaway edit <id> level off` failed with a database error. It now clears the minimum level.
- Editing a giveaway's prize, description, winners or rules didn't change its posted message until someone else entered. It now updates within 15 seconds.
- A feed set to a voice channel or category, or whose channel was deleted, tried and failed to post every item on every check for 6 hours before pausing. `b!webhook add` and `edit` now only take channels a feed can post in, and a feed whose channel stops taking messages pauses straight away, keeping its unposted items for when it's fixed.
- A ticket type pointing at a deleted category or support role used to fail, or open outside any category. It now falls back to the panel's settings, the server owner gets one DM saying what to fix, and `b!ticket status` lists it.
- Moving a ticket with `b!ticket type`, or by renaming its channel, into a type the member already had open failed with an error. Bloo now says which ticket is in the way.
- XP reward roles saved by name instead of by role are repaired, if a role with that name exists.
- `b!giverole`, `b!takerole`, `b!addrole` and `b!removerole` give and take the role instead of only showing usage. `b!goodbye channel` sets the goodbye channel, not the welcome one. Server aliases for `unmute`, `unlock`, `warns` and `note` run the right command.
- `b!confess` in a DM did nothing, anonymous replies skipped approval, and `b!confess reveal` worked on other servers' confessions. All fixed.
- `b!help` lists subcommands it was missing, like `b!tag rename` and `b!rr relink`.
- Ticket transcripts no longer load a font from Google, so opening one doesn't send the reader's IP address to Google.
- `b!blacklist` used to open the word filter. It's the owner tool now, so the word filter's shortcuts are `b!wordfilter`, `b!wf` and `b!wordblacklist`.

### If you've changed the code

- Commands now get `invokedName`, the name or alias they were run with.
- Background jobs that act on a server should skip blacklisted ones with `isGuildBlocked` from `handlers/guildBlacklist.js`, like the existing ones do.
- Bloo asks Fluxer not to send typing, presence, voice server and pin events, since nothing uses them. Voice state updates are received now, for voice logging. If your changes need the others, set `GATEWAY_IGNORED_EVENTS=` (empty) in `.env`.

## 2 November 2026

- `b!cmdsettings` keeps the messages commands are typed in, instead of deleting them. Members' and staff commands are set separately, and `b!cmdsettings ping off` stops Bloo's replies pinging anyone.
- `b!reset` clears one area's settings (XP, welcome, tickets, automod, logging and so on), showing what it would clear first. The server owner can reset everything with `b!reset all confirm`. Members keep their XP, warnings, cases and tickets.
- `b!ticket openerclose off` leaves closing tickets to the support role and staff.
- `b!xp config` lists every setting in plain words, grouped by what it does, with the command to change each one. `b!xp help` lists every XP command.
- Almost every command's description and usage was rewritten, so `b!help` is easier to follow.

## 25 October 2026

- The starboard shows up to four images from a post, and every spoilered image stays a spoiler.
- `b!webhook alert #channel @role` sends paused-feed notices to a channel you choose and pings a role, instead of posting in the feed's own channel.

## 23 October 2026

- Edited messages now go through automod and link enforcement, so a blocked link can't be edited into an old message.
- Ticket transcripts keep images and files again. They had been dropped since August, and those can't be recovered.
- Spoilered media stays blurred on the starboard and in `b!quote`.
- YouTube feeds are tried twice more before a check counts as failed, since YouTube often errors for a few hours overnight.
- Older dates in `b!history`, `b!lookup`, `b!watchlist` and `b!rolepersist` showed thousands of years in the future. Fixed, and `b!history` sorts correctly.

## 22 October 2026

Some settings could only be changed on the dashboard, which your copy doesn't have. They all have commands now.

- `b!xp config` covers XP decay, the level-up embed's colour and banner, and the levels, notify and rolerewards switches. There's also `b!xp multiplier`, `b!xp boost` and `b!xp level set`.
- `b!welcome embed`, `b!warn config decay` and `notice`, `b!ticket closeemoji` and `reopen`, `b!analytics` and `b!analytics digest`, `b!webhook edit`, `ping` and `check`, the full set of `b!giveaway` controls, and `b!links enforce`.
- Warnings from `b!warn` now expire with warning decay and post to both warning channels. Its `warnlog` setting used to change the public channel, so check `b!warn config` if you set it before.
- A feed that fails now and then is no longer paused. Only one that's down for 6 hours straight is.

## 21 October 2026

- Level-up messages are back. They stopped in late September, though levels and reward roles still worked.
- `b!advpoll` has a clearer layout, and multiple-choice percentages are worked out from the number of voters.
- Feed names can be more than one word.
- Logs name people as `username#0000 (id)`, so they can be found after a rename. `b!modlog style` switches between detailed and one-line entries.
- `b!webhook add` and `enable` check your bot can post in the channel and name any missing permission. Refused posts go out once it's fixed, and if a feed pauses, whoever added it gets a DM.

## 17 October 2026

- New setting, `CHANGELOG_PING_ROLE_ID`: a role `b!changelog publish` pings when it posts a release.
- `b!cooldown` sets the wait between uses of the same command, from 3 to 10 seconds. Anyone sending more than 5 commands in 10 seconds is warned, then paused for longer each time, up to an hour, with each strike in the mod log.
- The daily digest counts bans, kicks and timeouts made with Fluxer's own buttons, and lifted timeouts. They're also recorded in member history.

## 13 October 2026

### Before you update

- **You need Node.js 22.13 or newer.** Bloo now runs on version 3.3 of the Fluxer library, which requires it.
- Run `pnpm install`, since the dependencies changed.
- New script, `pnpm run env:check`: it compares your `.env` with `.env.example` and lists anything missing, without printing your values.
- New optional setting, `FLUXERLIST_BOT_URL`: your listing's short link for `b!vote`.

### New

- Welcome cards: an image with the member's avatar and two lines of text, in any rank card theme, with your own colours or your server's banner behind it. The server owner can upload a background. The same card can show when someone leaves. Start with `b!welcome card`.
- People who open a ticket can attach files, embed links and react by default. `b!ticket perms` changes that for new tickets, and `b!ticket allow` or `deny` changes one ticket.
- If a setting in `.env` has a comment after its value, Bloo ignores the comment and tells you at startup which settings had one.

### Fixed

- Animated avatars and banners were drawn as coloured stripes on cards. Cards use the still image now.
- A display name made only of invisible characters left a card saying "Welcome, !". Cards fall back to the username.
- On the Arcane Tome theme, "oo" was drawn as one ornate letter.

## 4 October 2026

### Before you update

- `b!echo` is gone, since Fluxer's own Announcements do the same job. Its setting, `ECHO_MAX_PER_MINUTE`, isn't used any more.
- New optional settings in the Community section of `.env`: `SUGGESTIONS_CHANNEL_ID`, `FEEDBACK_WEBHOOK_URL`, `BETA_GUILD_ID` and `BETA_ROLE_ID` for the commands below, and `VOTE_THANKS_WEBHOOK_URL`, `VOTE_SUPPORT_GUILD_ID` and `VOTE_SUPPORTER_ROLE_ID` for vote perks.

### New

- `b!suggest` posts ideas to your suggestions channel for voting, `b!feedback` sends you private notes, and `b!beta` shows what's in testing to your beta role.
- `b!vote` and Supporter perks, with your own FluxerList listing and API key.
- The owner of each new server your bot joins gets one short DM with where to start.
- Rank card themes, picked per member with `b!card`. Rank cards also show the next level.
- `b!xp give`, `take` and `set` change a member's XP by hand. `b!xp syncroles` gives every member the level roles their XP has earned.

### Fixed

- Once the bot was in more servers than it kept track of at once, new members in some servers were never noticed, so captcha, welcomes, auto-role and role persist did nothing there.
- Members with the ticket support role can close tickets.
- `b!flip` flips a coin instead of reversing text (`b!reverse` does that). `b!sb` is always the starboard and `b!h` is always help.

## 27 September 2026

The first public release.
