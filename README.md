# Soul Runner NBA 2k27 PC Leagues

The league site, rebuilt on a real database. Same look, same words, same rules as the original
single-file site, but every score, box score, roster and registration is stored once on the server
and shown to everyone.

## Run it locally

Needs Node.js 22.13 or newer.

1. `npm install`
2. Copy `.env.example` to `.env` and set `ADMIN_PASSWORD` and `SESSION_SECRET`.
3. `npm start`, then open http://localhost:8787.

With no `DATABASE_URL`, it runs on an embedded Postgres in `data/pglite` (no database server
needed). The first start loads both schedules (Premier: 22 weekends, 132 matchups; G-League: 20
weekends, 60 matchups), all 18 teams and the playoff bracket. Set `DATABASE_URL` to work against a
real Postgres database instead.

`npm test` runs the checks: best-of-3 rules, box score validation, registrations, votes, rate limits,
the setup script, and the screenshot pipeline against a fake model server. `npm run test:fast` runs
the same checks without the one slow test that reads real screenshots with Tesseract (about 40 seconds).

## Put it online

See [DEPLOY.md](DEPLOY.md): GitHub repo → Neon Postgres database → Vercel.

## Commissioner workflow

Log in from the footer link ("Commissioner login") or the Upload Results tab.

- **Upload Results**: pick weekend → matchup → game. Then either
  - drop or paste (Ctrl+V) a 2K box score screenshot, or
  - paste stat lines from a spreadsheet or chat, or
  - type them in.

  Check the rows and save. Standings, schedules, stats, box scores and award candidates update
  instantly. Recorded games can be edited or deleted from the same screen. Anyone in the box score
  who isn't on a roster yet goes into the first empty slot (PG → 7th Man) of the team they played
  for; nobody already on a roster is moved or replaced.
- **Team cards** (Premier/G-League Teams → pick a team → Update Roster): owner, stream link,
  affiliates and the 7 roster slots. The same dialog uploads the **team logo / mascot** (PNG, JPG or
  WebP, shrunk to 1200 px in the browser, stored in the `team_logos` table). It shows on team cards
  and as the team page banner (a blurred wash plus the logo, fading out on a curve as the page scrolls
  over it; the scroll effect is off for visitors who turn on "reduce motion"). Teams without one get
  initials. Commissioners can also use the banner's "Change logo" button to open the dialog.
- **Sponsors page**: the list lives in `SPONSORS` at the top of the Sponsors section in
  `public/js/views.js`. Add an entry (name, role, logo in `public/`, blurb, link) to list a sponsor.
- **Commissioner's Desk**: the registrations inbox (approving a player adds them to the league),
  posts to Tyreek's Desk, **League Rules** (paste the rules from Discord; Discord formatting is kept
  and shown on the Rules page), **Fill empty roster slots** (the roster autofill, run over every saved
  game), playoff matchups ("Fill quarterfinals from standings"), All-Star details, and
  **Download data backup**.

## Screenshot reading

This is a port of the 2K-app ingest pipeline (`C:\_2K-app\backend\ingest_service.py` and
`openai_client.py`). The prompts and JSON schemas are copied word for word into
`src/ingest-prompts.js`. It works like this:

1. A validation call checks the image is a 5v5 2K box score.
2. An extraction call reads 10 players × 13 stats plus team totals.
3. The parser re-asks once with feedback if player points don't add up.
4. It back-fills missing 3PM.
5. It flags duplicates: the exact same image (SHA-256), or the same players with the same score.

What's different for the league:

- **Nothing saves automatically.** The reading fills the Upload Results form, and the
  commissioner confirms it, because a league game belongs to a specific matchup and game number.
- **Sides are matched by roster.** A screenshot doesn't name teams, so its AWAY/HOME sides are
  matched onto the matchup's teams by roster overlap, then flipped if needed.
- **Names are matched to league players.** The site checks Discord and Steam tags: an exact match
  anywhere in the league first, then a 75% match on the two teams' rosters, then an 88% match
  anywhere (the 2K-app threshold). Two rows never get the same player. Unknown names are flagged,
  and AI players are left out. Nothing is created until you save.
- **Saving matches tags exactly, ignoring case.** A box score name that is a player's Discord tag
  or Steam tag goes to that player; any other name becomes a new player.
- **The same image is never read twice.** Re-uploading it reuses the stored reading, so there's
  no second model charge.
- **Big screenshots are shrunk in the browser** to about 2.4 MB of high-quality JPEG before upload
  (Vercel caps requests at 4.5 MB). Normal 1080p and 1440p box scores upload unchanged.
- **Saved screenshots are public.** Once a game is saved, its screenshot shows as "View the
  original screenshot" on the box score.
- **Quarter checks are softer.** Quarter scores are only checked when all four were read, and a
  short sum is treated as possible overtime instead of triggering a retry.

To turn it on, set `OPENAI_API_KEY` (in `.env` locally, or in the Vercel project settings). Optional settings:

- `OPENAI_MODEL`: defaults to `gpt-5`. `gpt-4o` is faster and cheaper but misreads names and stat rows on crew screenshots.
- `OPENAI_REASONING_EFFORT`: `low` by default (gpt-5 only). `medium` reads a little more carefully but can take 2 to 4 minutes.
- `INGEST_VALIDATE=0`: skips the validation call. Use this if league games get rejected by the
  "Rec box score" check.

Without a key, manual and paste entry still work.

## Discord bot

The bot reads box score screenshots from Discord with the same pipeline as Upload Results. It is
its own process (`npm run bot`) and has to run on an always-on machine: Vercel can't host it.

Set it up once:

1. https://discord.com/developers/applications → **New Application** → **Bot** → **Reset Token**.
   Put the token in `.env` as `DISCORD_TOKEN`. No privileged intents are needed.
2. Set `DISCORD_GUILD_ID` (right-click the server → Copy Server ID) and `SITE_URL` in `.env`.
   Use the same `DATABASE_URL` and `OPENAI_API_KEY` as the site.
3. `npm run bot`. It prints an invite link: open it and add the bot to the server.

Then, in Discord:

- `/boxscore screenshot:<image>` reads an uploaded screenshot.
- Right-click a message with a screenshot → **Apps** → **Read box score**.

The bot replies with both teams' lines and anything to check.

- **It finds the teams and the matchup itself.** The screenshot doesn't name the teams, so the bot
  takes them from the rosters: of every pair of teams with a scheduled matchup, the one whose
  rosters fit the two sides best (someone on each side, at least three players in all). It then
  picks the earliest matchup between those two teams that is still being played, names the teams
  and flips the sides if needed.
- **Game 1 / 2 / 3 buttons.** With a matchup found, the reply has one button per game of the
  series: games already recorded show their score, the next one is **Save as Game N**, and a later
  game waits for the one before it. Only commissioners and moderators (see below) can press Save. If the box score has names the league doesn't know (marked `*`),
  the first press turns the button into "Add N new players and save", because saving creates
  those players; fix a misread name in Upload Results instead.
- **No button** when the bot can't tell the matchup, the series is already decided, or the same
  players and score are already recorded. Save those from Upload Results: the reading is stored,
  so dropping the same image file there reuses it with no second model call (unless the site had
  to shrink it first).

Both commands start limited to members with **Manage Server**; change who can see them in Server
Settings → Integrations. Whoever you let in there must also be staff, or the bot refuses.

**Who is staff.** A **commissioner** has Manage Server or holds the commissioner role
(`COMMISSIONER_ROLE_ID`, or the one `/roster autoroles` found); that is the same check for every
commissioner command. A **moderator** holds the optional `MODERATOR_ROLE_ID` role and can read and
save box scores, manage scrim teams (`/team`), confirm a scrim result and call off a solo match
(`/solo cancel`), but not change rosters, the schedule, the draft or sign-up settings. Leave
`MODERATOR_ROLE_ID` blank for no moderators. `/boxscore` and `/team` stay hidden from members
without Manage Server until you add the role to those commands in Server Settings → Integrations.

**Startup check.** When the bot starts it prints one block in its log: which optional features are
on, and for each channel it posts in whether it is `ok`, `not set` or `cannot see or send: fix
permissions`, plus warnings for settings that quietly weaken something (no `SITE_URL`, no
`DISCORD_GUILD_ID`, nobody to ping for a disputed scrim, both queues in one channel, roles the bot
cannot ping). A problem that repeats, such as a channel the bot cannot see, is logged once with what
to fix, not on every tick.

**Pinging roles.** The bot pings team roles (tip-off reminders, game time requests, the draft
clock) and the commissioner or scrim admin role (disputes). A role that is not mentionable only
notifies people when the bot has **Mention @everyone, @here, and All Roles**. The invite link asks
for it; for a bot added before that, give its role the permission in Server Settings → Roles, or
turn on "Allow anyone to @mention this role" for those roles.

**Game recaps.** With `GAME_NEWS_CHANNEL_ID` set to a news channel, the bot posts a short recap of
every game saved, whether with the Save button or in Upload Results on the site (picked up within
20 seconds): the result, where the series stands, the top performers with season context (season
highs, double-doubles, league scoring rank) and both teams' place in the standings. With
`OPENAI_API_KEY` set the headline and recap are written by the model from those facts (player names
are not sent to it); without it the bot writes a plain one. A game is posted once, so later
corrections to it are not posted again, and games from before this was set up are never posted.
The bot needs **View Channel**, **Send Messages** and **Embed Links** in that channel.

**Keeping it running.** On the league server the bot runs under pm2 as `soulrunner-bot` and comes
back after a reboot with the rest of the pm2 list. After changing bot code: `pm2 restart soulrunner-bot`.
Logs: `pm2 logs soulrunner-bot`. Don't also start `npm run bot` in a terminal: two copies would
both answer.

**A second bot for testing.** `npm run bot:test` runs the same code from `.env.test` instead of
`.env`, so new commands can be tried in a test server without touching the league's data:

1. Developer portal → **New Application** (a separate one, for example "Soul Runner Test") → **Bot**
   → **Reset Token**. Turn on **Server Members Intent** there too.
2. In `.env.test`, set `DISCORD_TOKEN` to that token and `DISCORD_GUILD_ID` to the test server's id.
   Leave `DATABASE_URL` blank: the test bot then keeps its own database in `data/pglite-test`
   (`LOCAL_DB_DIR`), seeded with sample teams. Channel and role ids are the test server's, not the
   league's.
3. `npm run bot:test`, open the invite link it prints, add the test bot to the test server.

**The test site and the test bot together.** `npm run dev:test` starts both in one process on
`.env.test`, sharing the test database, so the site-to-Discord roster sync can be tried end to
end: the site is at `http://localhost:8790` (set `PORT`, `ADMIN_PASSWORD` and `SESSION_SECRET` in
`.env.test`). Use it instead of `npm run bot:test`, not next to it.

The two bots are separate Discord applications, so both can run at once. Never put the live token
or the live `DATABASE_URL` in `.env.test`.

New bot features go in `bot/` as a file exporting `{ commands, names, handle }`, added to
`FEATURES` in `bot/index.js`. A feature with buttons or forms also exports `prefix` (the start of
its component ids), and one that needs a timer exports `start(client, ctx)`.

## Scrim queue

Teams mark themselves ready, the queue pairs them, and the bot opens a private thread where they
swap gamertags and set the game up themselves. Nothing touches NBA 2K. The bot and the site share
one queue: both call `src/scrim.js`, and all of it lives in the database.

Set it up once:

1. In `.env`, set `SCRIM_QUEUE_CHANNEL_ID` (the `#scrim-queue` channel) and `SCRIM_ADMIN_ROLE_ID`
   (pinged on disputes; make the role mentionable).
2. Restart the bot and re-invite it with the link it prints. It now asks for: View Channel, Send
   Messages, Embed Links, Pin Messages, Create Private Threads, Send Messages in Threads, Manage Threads.
3. For browser login, set `DISCORD_CLIENT_ID` and `DISCORD_CLIENT_SECRET`, and add the redirect
   `SITE_URL/api/auth/discord/callback` in the developer portal under OAuth2.
4. Name the captains: `/team captain team:<team> user:<member>`. Only captains can queue, accept,
   host, report, confirm or dispute. A person is on one team; a team can have several captains.

The bot posts one pinned message in the queue channel and edits it when the queue changes. Its
**Join Queue** button opens a form for mode, size and minutes.

| Command | Who | What it does |
| --- | --- | --- |
| `/queue join [mode] [size] [minutes_available] [skill_min] [skill_max]` | captain | Queues the team. Defaults: scrim, 5v5, 60 minutes. |
| `/queue leave` | captain | Cancels the waiting entry. |
| `/queue status` | team member | The team's entry or current match. |
| `/queue list` | anyone | Who is waiting: team, mode, size, how long. Never ratings. |
| `/match accept`, `/match decline` | captain | Answer a new match (also buttons on the match card). |
| `/match host team:<mine or theirs>` | captain | Records who hosts the lobby. |
| `/match report score_a score_b screenshot` | captain | Reports the score. `score_a` is the first team on the match card. |
| `/match confirm` | other captain | Confirms the reported result (also a button; a commissioner can press it too). |
| `/match dispute` | captain | Marks the match disputed and pings the admin role. |
| `/team captain`, `/team add`, `/team remove`, `/team disband` | commissioner or moderator | Who is on which team. |
| `/team testopponent [mode] [size]` | commissioner or moderator | Testing: queues a fake opponent that never answers. |

Once both teams accept, the thread message has **We host** / **They host** and **Report result**
buttons that do what `/match host` and `/match report` do; the report form asks for "Your score",
"Their score" and the screenshot. With `SCRIM_ADMIN_ROLE_ID` blank, a dispute pings the commissioner role.

Match lifecycle:

1. **Queue.** An entry waits until its window ends (`expired`) or the captain leaves (`cancelled`).
2. **Matcher** (`runMatcher` in `src/scrim.js`). Runs on every join and every 30 seconds in the bot.
   Oldest entry first, it takes the oldest other entry with the same mode and size whose skill
   window overlaps. Both entries become `matched`.
3. **`pending_accept`.** The bot opens a private thread for both teams' members and posts the match
   card. Both captains have 5 minutes.
   - Both accept → `accepted`.
   - One declines → `cancelled`. The decliner leaves the queue; the other team goes back in line.
   - Time runs out → `cancelled`. A team that accepted goes back in line; a team that never
     answered leaves the queue.
4. **`accepted` → `in_progress`** once a captain records the host. This step can be skipped.
5. **`awaiting_result`** after `/match report`. The screenshot is stored in the `screenshots` table.
   For 5v5, with `OPENAI_API_KEY` set, it is also read and a score that doesn't match is flagged.
6. **`completed`** when the other captain confirms. The thread is archived 24 hours later.
7. **`disputed`** at any point after both accepted. Both teams can queue again; a commissioner
   settles it in the thread.

A team can't queue while it has a match in steps 3 to 5. If a team loses its last captain or is
disbanded, its entry is cancelled, its match is cancelled, and the opponent goes back in line.

**Scrim stats.** When a 5v5 result is reported and the screenshot's score agrees with the reported
score, each human player's line is saved to `scrim_box_scores` (match, team, name, the 13 stats,
and the league player when the name matched one). This is a separate table from the league's
`box_scores`, so scrims never touch standings, league stats or awards, and no players are created.
A score that disagrees is flagged in the reply and saves no lines. 3v3 results, and servers
without `OPENAI_API_KEY`, save the score and screenshot only. Nothing on the site shows these
stats yet. Count a row only when its match is `completed`:

```sql
SELECT b.name, COUNT(*) AS games, SUM(b.pts) AS pts
FROM scrim_box_scores b JOIN matches m ON m.id = b.match_id
WHERE m.status = 'completed' GROUP BY b.name ORDER BY pts DESC;
```

**Testing alone.** One person can't captain two teams, so `/team testopponent [mode] [size]`
(Manage Server) queues a team that has no members under a made-up captain. Join the queue from
your own team with the same mode and size: the thread opens, the match card appears, and you can
accept. Nobody answers for the other side, so the match cancels after 5 minutes and your team goes
back in line. `/team disband` on the stand-in team cleans it up.

`teams.skill_rating` starts at 1000 and nothing changes it yet. The place to add a rating change
for ranked results is marked `RATING HOOK` in `confirmResult` in `src/scrim.js`.

Site API (JSON; writes need a Discord login cookie from `GET /api/auth/discord`):

| Route | What it does |
| --- | --- |
| `GET /api/me` | The logged-in Discord user, their team, entry and match. |
| `GET /api/queue` | The live queue. |
| `POST /api/queue` | Join. Body: `mode`, `team_size`, `minutes`, `skill_min`, `skill_max` (all optional). |
| `DELETE /api/queue` | Leave. |
| `GET /api/matches`, `GET /api/matches/:id` | Recent matches with status and result. |
| `POST /api/matches/accept`, `/decline`, `/confirm`, `/dispute` | Act on your team's current match. |
| `POST /api/matches/host` | Body: `team_id`. |
| `POST /api/matches/report` | Body: `score_a`, `score_b`, `image` (a data URL). |
| `POST /api/admin/matches/:id/confirm` | Commissioner login: confirm any reported result. |

A match made from the site gets its Discord thread on the bot's next 30 second tick. The 5 minute
accept timeout also runs in the bot, so the bot has to be running for the queue to work fully.

## Roster management

Rosters are managed from Discord with `/roster`. It writes the same `roster_slots` rows
the site shows, so a signing appears on the team page at once. Code: `src/roster.js` (rules),
`bot/roster.js` (commands and roles).

**The rule:** a player is on at most one team per league. One Premier team and one G-League team
is allowed; two teams in the same league is refused. The site's roster editor follows the same rule.

**The site and Discord stay in step.** Both write the same database, so a `/roster` change shows
on the team page at once. A change saved in the site's roster editor is picked up by the bot
within 15 seconds: it gives or takes the player's team and free agent roles (for players linked to
a Discord account) and updates the free agent pool. With `ROSTER_LOG_CHANNEL_ID` set to a
transactions channel, the bot also posts every signing, release and trade there, whether it was
made with a command or on the site. The bot has to be running for this; changes made while it is
off are handled when it starts.

On the site, a commissioner opens a team's **Update Roster** dialog to: fill or clear slots, press
**Send to free agency** next to a player (off the team at once, into the free agent pool), and
add or remove the team's **owners and captains** (players linked to a Discord account only). The
bot applies the matching Discord roles.

**Owners on the site.** With "Log in with Discord" set up (`DISCORD_CLIENT_ID`,
`DISCORD_CLIENT_SECRET`, `SITE_URL`; see `.env.example`), the footer shows a Discord login link.
With `DISCORD_GUILD_ID` set too, the login reads the member's roles in the server: the
Commissioner role gives commissioner access with no password, and the Owner role together with a
team's role makes them an owner of that team. Someone who is an owner of a team (by those roles,
by `/roster staff`, or the Update Roster dialog) gets a **Manage Roster** button on that team's
page. Captains do not, on the site or in Discord. Owners have the same limits as their
`/roster` commands: sign a player from the free agent pool, release a player, move a player to an
empty slot. Trades, staff changes and signing someone who is not a free agent stay with the
commissioner. The bot applies the Discord roles for these changes like any other site change.

**Profile claims.** Anyone logged in with Discord can open a player page and press **This is me:
claim this profile**. The request waits under **Profile claims** in the Commissioner's Desk.
Approving it links the player record to that Discord account, the same as `/roster link`: one
profile per account, one account per profile. The footer suggests the record that carries their
Discord name. They can cancel a request or remove their own claim; a commissioner can remove any
claim from the player page. The bot gives a claimed account the roles
that go with the record (team roles, free agent).

**Aliases.** On their own (claimed) profile page a player adds the other names they play under:
an old or new Steam name, an in-game name. The screenshot reader and the box score form match
aliases the same way as the Discord and Steam tags, so a renamed player keeps one profile. A name
can belong to one player only; up to 10 per profile. The commissioner can edit any profile's aliases.

`npm start` uses `.env`, which may point at the live database. For a local look on a throwaway
database, run `node server.js .env.preview` with a settings file that leaves `DATABASE_URL` blank.

**Setup**

1. Give the bot the **Manage Roles** permission, and drag its role above every team role and the
   free agent, owner and captain roles (Server Settings -> Roles). Discord refuses role changes otherwise.
2. Run `/roster autoroles` (needs Manage Server the first time). It reads every role in the
   server and fills in, by name:
   - each team's role: a role named like the team ("Bangladesh", "Team Bangladesh");
   - the commissioner, free agent, owner and captain roles: roles with those words in the name.

   It only sets a pairing when there is exactly one candidate, never changes a role that is
   already set, and lists everything it was unsure about. Run it again after creating or
   renaming roles.
3. For anything it could not match: `/roster setrole team role` for a team, or the matching line
   in `.env` (`COMMISSIONER_ROLE_ID`, `FREE_AGENT_ROLE_ID`, `OWNER_ROLE_ID`, `CAPTAIN_ROLE_ID`).
   A value in `.env` always wins over what the scan found.
4. Run `/roster sync`. It gives current rosters their roles and lists what to fix by hand:
   players typed on the site with no Discord account (`/roster link`), old double signings, and
   teams with no role.

**Who can do what**

| Level | Who | Can do |
| --- | --- | --- |
| Commissioner | Holds the commissioner role, or has Manage Server | Every command, any team. |
| Owner, captain | Set per team with `/roster staff` | For their own team only: sign a player from the free agent pool, release a player, change a player's slot. |
| Everyone | | `/roster view`, `/roster freeagents`. |

Owners and captains have the same powers; the two names only decide which Discord role they get.
They cannot sign someone who is not a free agent, trade a player to another team, or touch
another team.

**Who counts as a free agent:** anyone in the pool (`/roster freeagent`, or released with no team
left), and anyone holding the `FREE_AGENT_ROLE_ID` role in Discord. So giving a new member the
free agent role by hand is enough for a captain to sign them. `/roster freeagents` and
`/roster sync` first add everyone holding the role to the pool, so the list matches Discord.
Reading who holds a role needs **Server Members Intent** turned on for the bot (Discord Developer
Portal -> your app -> Bot -> Privileged Gateway Intents); without it the reply says so and shows
the pool only. The same pass drops free agents who have left the server.

**Who can run `/roster` at all** is also yours to set in Discord: Server Settings -> Integrations
-> the bot -> `/roster` lets you limit the command to certain roles or channels. That switch
covers the whole `/roster` command, not single subcommands, and the bot's own rules above still
apply on top of it.

| Command | Who | What |
| --- | --- | --- |
| `/roster view team` | Anyone | Owner, captain, and the nine slots. |
| `/roster freeagents` | Anyone | The free agent pool, grouped by position role (`PG`, `SG`, `SF`, `PF`, `C`: the solo queue's roles). A player with several position roles is listed under each; names are server profile names. |
| `/roster sign team user [slot]` | Commissioner; owner (free agents, own team) | Signs into the slot given, or the first empty one. Adds the team role, removes the free agent role. |
| `/roster release user [team]` | Commissioner; owner (own team) | Frees the slot and removes the team role. With no team left, the player becomes a free agent. |
| `/roster move user team [slot]` | Commissioner; owner (slot change only) | Changes teams inside a league in one step (roles swap), or changes slot on the same team. |
| `/roster staff team user position` | Commissioner | Makes a member an `owner` or `captain` of a team, or `remove`s them. Gives the team role and the Owner or Captain role. |
| `/roster freeagent user [action]` | Commissioner | Puts a member with no team in the pool and gives the free agent role. `action: remove` takes them out. |
| `/roster link user player` | Commissioner | Connects a member to a player record that already exists, so stats and roster spot stay with them. |
| `/roster autolink [apply]` | Commissioner | Links roster players with no Discord account to the server member with the same name (nickname, display name or username; capitals, spaces and symbols ignored), and gives them their team roles. Without `apply` it only lists what it would link. Names that fit more than one member, or none, are listed for `/roster link`. Needs Server Members Intent. |
| `/roster autoroles` | Commissioner | Scans the server's roles and sets team roles and the commissioner, free agent, owner and captain roles by name. |
| `/roster setrole team role` | Commissioner | The role a team's players get, set by hand. |
| `/roster sync` | Commissioner | Makes everyone's team, free agent, owner and captain roles match the database. Other roles are never touched. |

How it avoids mistakes:

- Signing works on the Discord member, not a typed name. The first signing links the member to a
  player record with the same name if one exists, and creates one otherwise.
- All changes run one at a time under a database lock, so two commissioners can't sign the same
  player at the same moment.
- Every signing, release and move is written to `roster_moves` with who did it and when.
- If Discord refuses a role change, the roster change still stands and the reply says which role
  failed. Fix the permission, then run `/roster sync`.

Rosters and scrim teams are separate: `/roster sign` and `/roster staff` do not make someone a
scrim captain or member (`/team captain`, `/team add`, still Manage Server only), because a scrim account is on one team and a player can
be on two.

## Solo queue

Players without a team queue alone and get placed by position. Separate from the scrim queue:
its own tables (`solo_queue_entries`, `solo_matches`), its own channel, its own `/solo` command.
Discord only; the site has no solo endpoints, because positions come from Discord roles.

**Setup**

1. Create five roles in the server named exactly `PG`, `SG`, `SF`, `PF` and `C` (case does
   not matter). A player's positions are the ones of these roles they hold; they can hold several.
2. Set `SOLO_QUEUE_CHANNEL_ID` in `.env` to the channel for the pinned live message and the private
   match threads. Use a different channel from `SCRIM_QUEUE_CHANNEL_ID`.
3. Restart the bot.

| Command | Who | What |
| --- | --- | --- |
| `/solo join [minutes_available]` | Anyone with a position role | Join the line. Also the **Join Solo Queue** button. |
| `/solo leave`, `/solo status` | Players | Leave, or see your place or your match. |
| `/solo accept`, `/solo decline` | Players in a match | Also buttons on the match card. |
| `/solo report winner screenshot` | Any of the ten | Ends the game; score and stats are read from the screenshot. Also the **Team A won** / **Team B won** buttons. No second confirmation. |
| `/solo cancel` | commissioner or moderator | Run in a match thread to call that match off. |
| `/solo testfill` | commissioner | Testing: adds 9 fake players that never accept. |

**How a game forms** (`seatGame` and `runMatcher` in `src/solo.js`)

1. The matcher runs on every join and every 30 seconds. It walks the line, longest wait first, and
   fills ten seats: two per position. A seated player can be moved to another position they play
   to make room for someone, but is never pushed out of the game.
2. When all ten seats fill, the first player found for a position is on Team A, the second on
   Team B. The ten get a private thread with the rosters and Accept / Decline buttons.
3. All ten accept within 5 minutes: the game is on. A decline cancels it and puts the other nine
   back in line. A timeout puts the players who accepted back in line and drops the rest.
4. The thread gets a result card with **Team A won** and **Team B won** buttons. Anyone in the game
   presses the right one and uploads the final box score screenshot; nobody types a score. A game
   with no report is closed after 3 hours, so the players can queue again. The thread is archived
   24 hours after the result.

**Solo results and stats.** The score and each human player's line are read from the screenshot by
the same reader as league games, so reporting needs `OPENAI_API_KEY`. A screenshot names no teams,
which is why the reporter says who won: the side with the higher score is that team. The score goes
on `solo_matches`, the lines into `solo_box_scores` with `side` A or B. A screenshot that can't be
read is refused and the game stays open for another upload. Nothing is written to `box_scores`,
`players` or `scrim_box_scores`, and nothing shows on the site yet. Rows hold the name as read from
the screenshot, not the Discord account, because nothing links gamertags to Discord users yet.

```sql
SELECT name, COUNT(*) AS games, SUM(pts) AS pts, SUM(reb) AS reb, SUM(ast) AS ast
FROM solo_box_scores GROUP BY name ORDER BY pts DESC;
```

Teams are not balanced by skill: there are no player ratings yet. The place to do it is marked
`BALANCE HOOK` in `runMatcher`.

**Testing alone:** give yourself a position role, run `/solo testfill`, then `/solo join`. The
thread and match card appear within 30 seconds; the match cancels 5 minutes later.

## The draft

A live pre-season draft on the site's **Draft** page: Premier League owners pick, in the same
order every round, from every player who is not on a roster and from G-League bench players.
A team's owners and its captain pick for it. Code:
`src/draft.js` (rules), `bot/draft.js` (Discord posts), `public/js/draft.js` (the page and the
Commissioner's Desk section), `migrations/0024_draft.sql`.

**It is off unless `DRAFT=1`**, on the site and in the bot. To turn it on for the league: add
`DRAFT=1` to `.env` and to the Vercel project, restart the bot, and run `/draft setup channel:#channel`
in the server (or set `DRAFT_CHANNEL_ID`). To look at it with sample data and no Discord:
`node ../.claude/draft-demo.mjs`, then http://localhost:8792/#draft (commissioner password
`draft-demo`).

**Running one (commissioner)**

1. Commissioner's Desk → **Draft**: name, start time, seconds per pick (default 180), rounds
   (default 2), and the draft order: drag a team by its handle, or press Remove to keep a team
   out of the draft (order changes save by themselves). Save, then **Announce** on the Draft page: the page appears for everyone with
   a countdown, and the bot posts the announcement.
2. Until the deadline (the start time unless you set an earlier one): every player with no team is in the pool, and
   can take their own name out on the Draft page; each G-League owner chooses up to 5 protected players (the five starting slots if
   they choose nothing; a commissioner can fill it in); unprotected G-League players are in the
   pool unless they opt out.
3. The draft goes live by itself at the start time. The commissioner bar has Pause / Resume,
   +30 seconds, Undo last pick and End draft, and a commissioner can pick for the team on the clock.

**Rules the code applies**

- Owners and captains pick (`/roster staff`, the Owner or Captain role with the team's role, or the
  captain an owner chooses under Manage Roster on the team page). Premier teams
  keep their rosters and draft into open spots; a full roster is skipped; an owner can pass, which
  ends that team's draft. The draft ends when every roster is full, the pool is empty, the rounds
  run out, or a whole round goes by without a pick.
- When the clock runs out the pick comes from the owner's wish list (the ★ on the Draft page),
  else the best available player (points per game; last season's counts a little less).
- A pick moves the player at once: a G-League player leaves that roster, and the move is logged
  in `roster_moves`, so the bot fixes roles and posts the transaction like any other move.
- The clock needs no timer on the server: every load of the page and the bot (every 5 seconds)
  settle whatever is overdue, so a late pick is made as soon as anyone looks.

**Discord**: the bot posts the announcement, a reminder an hour before, "the draft is live",
a card per pick, a ping for the owners on the clock, and a recap. `/draft status` shows where
the draft stands.

## 2K stat cards

Players' own 2K numbers on their profile, under **2K Stats · self-reported**, apart from the
league's box score stats, one block per mode: Rec, City, Theater, Proving Grounds, Pro-Am. The
numbers are read off screenshots of the game's **2K Card stats page** (one screenshot per mode):

With it or `SIGNUP` on, the site has a **Registered Players** page (`#registered`, `GET /api/registered`): everyone with an approved sign-up (with their team, if any), plus anyone without a team who is in the free agent pool or has stats read from a screenshot, with those stats per 2K mode, searchable and sortable. A sign-up registers the player at once, with no approval step (a commissioner can archive one in the Commissioner's Desk to take the player off the list). Players check there that they are registered; owners scout there before the draft. A logged-in player also sees "Registered ✓" or "Registration pending" next to their name, and an approved sign-up shows as a REGISTERED badge on the profile.

- the screenshots attached to a **sign-up** (they show on the profile);
- screenshots the profile's owner (or a commissioner) **uploads from the profile page** later.

The Discord bot is the reader: every 20 seconds it reads waiting screenshots on its own machine
(free, nothing is sent anywhere), about 7 seconds each. `src/ocr.js` enlarges and inverts the
picture (sharp) and reads it with Tesseract; `src/statcards.js` finds the twelve stat boxes, has
each number read five ways and keeps the reading most of them agree on (a number with no
agreement is left out rather than guessed), and tells the mode from the logo: the words for The
City and The Rec, the colours for The Theater and Proving Grounds. The overall, the build name
and the streak boxes are ignored. The profile also shows per-game figures worked out from the
totals and games played. Other layouts (label and number side by side, or in rows) are read
with a general parser.

Nobody checks a reading before it shows, so the owner and commissioners can change a card's mode
or remove the card. A picture with no stats on it is marked "could not be read". Also:
`bot/statcards.js`, `migrations/0030_stat_cards.sql`; `test/fixtures` has real screens the tests
run the real reader on. To support a new screen, add its picture there and a case to the test.

**It is off unless `STAT_CARDS=1`**: add it to the Vercel project (the profile section and the
upload button) and to `.env` (the bot reads), then restart the bot.

## Player sign-up

The Registration page's **Player Sign-up** form: Premier League or G-League (with a note on the
time each takes), Discord tag, preferred positions, a short blurb, who referred them, the hours
they can usually play (the Scheduling page's weekly grid, required), and up to six stats
screenshots. Code: `src/signup.js` (rules), `public/js/signup.js` (the form),
`migrations/0028_signup_images.sql`.

Team (owner) registration is closed unless `TEAM_SIGNUP=1` is set on the site: the team card and form are hidden and the server refuses the form. Players and sponsors are not affected.

**It is off unless `SIGNUP=1`**; without it the page keeps the old free agent form. To turn it
on for the league: add `SIGNUP=1` to the Vercel project and to `.env`, restart the bot, and run
`/signup setup channel:#channel` in Discord (or set `SIGNUP_CHANNEL_ID`). New profile claim
requests (a player asking to link their Discord account to a player record) are posted in the same
channel, once each, with a link to the Commissioner's Desk where they are approved.

- **After sending:** the player is shown a link to join the Discord server. Set it as
  `DISCORD_INVITE_URL` (`https://discord.gg/...`) in the Vercel project.
- **Discord:** the bot posts each new sign-up in that channel (`bot/signup.js`): the player's
  Discord account, positions and who referred them. The rest stays in the Commissioner's Desk.
  Approving a sign-up links the player record to the account the bot found for the typed tag.
- **Starting over:** `node scripts/clear-player-links.js` shows how many Discord links, saved
  weeks and profile claims players have; with `--yes` it saves them to `backups/` and removes
  them, so everyone comes back in through this form. Players, rosters, stats and team owners stay.

- A sign-up lands in the Commissioner's Desk under **Registrations** with its screenshots; only
  commissioners can open them. **Approve** adds the player to the league's players and copies
  their positions and weekly hours onto that record when it has none yet.
- An approved sign-up is also in the draft pool, as if the player had declared: in the draft being
  set up (until its deadline), and in the next draft created. A player on a team is never in the
  pool, and anyone can still be taken out of it.
- The page shrinks each screenshot to under 450 KB before sending, so six fit in one request
  (Vercel refuses anything over 4.5 MB). They are stored in the database (`registration_images`).
- The wording on the two league cards is in `public/js/signup.js`.

## Scheduling

Players say when they can play, a team's owners and captains see the times that suit both
rosters and ask the other team for one, and an accepted time becomes the matchup's game time on
the site and in Discord. One time covers the whole best-of-3. Code: `src/schedule.js` (rules),
`src/gameday.js` (game day previews), `src/tz.js` (time zones), `bot/schedule.js`,
`public/js/scheduling.js`.

**It is off unless `SCHEDULING=1`**, on the site and in the bot. Only `.env.test` has it, so it
runs on the test site and test bot (`npm run dev:test`) and not on the league's. To turn it on
for the league: add `SCHEDULING=1` to `.env` and to the Vercel project, restart the bot, and run
`/schedule setup` in the server.

**Setup (test server)**

1. `npm run dev:test`, then in the test server: `/schedule setup requests:#channel gameday:#channel`
   (Manage Server or the commissioner role). `SCHEDULE_CHANNEL_ID` / `GAME_DAY_CHANNEL_ID` in the
   settings file do the same and win over the command. With no game day channel, previews go to
   the requests channel.
2. Owners and captains are the ones from `/roster staff` (or the roster editor), or anyone holding
   the Owner or Captain role together with a team's role. The request card pings the asked team's
   `/roster staff` owners and captains; a team with none gets its team role pinged instead.
3. Players need a claimed profile (the site's **Claim your profile**, or `/roster link`): their
   availability belongs to the player record on the roster.

**Players: availability.** On the site's **Scheduling** page a logged-in player marks the hours
they can usually play on a weekly grid, in their own time zone, and adds single dates that differ
(a day off, or other hours). A player is counted as free for a start time when they are free for
the whole two hours after it. Only their own team's owners and captains and the commissioner see
who is free; the other team sees a count.

**Owners and captains: best times.** The same page shows, per matchup still to play: the best
start times (most players free on the shorter-handed side, a full five is enough; then most
overall; picks at least two hours apart), an hour-by-hour grid, who on the roster has not filled
in their week, and the requests. The times come from the matchup's weekend (Friday to Sunday,
league time) while it is ahead, otherwise from the next seven days. Hours that would overlap
another game of either team are left out.

**Requests.** From the site (pick a recommended time or any time, add a note) or from Discord:

| Command | Who | What |
| --- | --- | --- |
| `/schedule request matchup time [message]` | owner, captain | Asks the other team. `time` lists the recommended times with both teams' counts; a typed time works too (`sat 8pm`, `12/6 9:30pm`, `tomorrow 9pm`, read in `LEAGUE_TZ`). |
| `/schedule times matchup` | anyone | The best times for a matchup. |
| `/schedule upcoming` | anyone | Game times that are set. |
| `/schedule availability` | anyone | Link to the page where players fill in their week. |
| `/schedule set matchup time`, `/schedule clear matchup` | commissioner | Sets or removes a game time directly. |
| `/schedule setup [requests] [gameday] [league]` | commissioner | The channels. With `league:` they are that league's own (its requests, nudges, previews and reminders go there); without it they are for every league that has none of its own. |
| `/schedule preview` | commissioner | Posts the game day previews now, for every matchup in the next 30 hours (for testing). |
| `/schedule nudge` | commissioner | Posts the availability reminder now (below), even if this weekend's was already sent. |

Every request, wherever it was made, is posted in the scheduling channel within 15 seconds, with
the asked team's owners and captains pinged and three buttons: **Accept**, **Deny** (asks for an
optional reason) and **Suggest another time** (a menu of the recommended times, or type one). The
same three are on the site. Rules:

- A team has one open request per matchup; a new one replaces it. Both teams can have one open.
- Suggesting another time closes the request and sends a new one back the other way.
- Accepting sets the game time and closes every other open request for the matchup. The card is
  edited and the team that asked is pinged. A game that is set can be moved with a new request.
- A time within two hours of another game of either team is refused.
- A request nobody answered expires when its time passes.

**Game times** show on the Scheduling page, on the schedule fixtures, on team pages and in the
score ticker, in each visitor's own time zone. In Discord they are Discord timestamps, so everyone
reads them in their own time zone too.

**Game day.** At `GAME_DAY_HOUR` (default 10:00, `LEAGUE_TZ`) the bot posts one preview per
matchup played that day in the game day channel: tip-off time, both teams' place and record,
form, the earlier meeting, each side's leading scorer and the stream links. With `OPENAI_API_KEY`
the headline and blurb are written by the model from those facts (player names are not sent to
it); without it the bot writes a plain one. A matchup scheduled later the same day is posted
within 15 seconds; one moved to another time is posted again; a game before 5 am counts for the
evening before. Thirty minutes before tip-off the bot pings both team roles.

**Availability nudges.** Off unless `SCHEDULE_NUDGES=1`; without it a nudge goes out only when a commissioner runs `/schedule nudge`. When on: two days before each weekend at 18:00 league time (`NUDGE_DAYS_BEFORE`,
`NUDGE_HOUR`), the bot posts one reminder in the scheduling channel: per team, the players who
have not filled in their week, pinged (a player whose record has no Discord account is named
instead). Only teams that still have a matchup without a game time that weekend are listed, and a
team with everyone filled in is left out. It is sent once per weekend; if the bot was off at the
time, it goes out when the bot starts, until the weekend is over.

Site API (JSON; a Discord login cookie, or the commissioner login):

| Route | What it does |
| --- | --- |
| `GET`, `PUT /api/players/:id/availability` | A player's week: `{ tz, weekly, overrides }`. Their own, or a commissioner. |
| `GET /api/teams/:id/scheduling` | Owners, captains, commissioner: roster status, and per matchup the best times, the hourly grid and the requests. |
| `POST /api/series/:id/requests` | Body: `at` (ISO time), `message`, `team_id` (only needed for a commissioner). |
| `POST /api/schedule/requests/:id/accept`, `/deny`, `/cancel`, `/counter` | Answer a request. `deny`: `note`. `counter`: `at`, `message`. |
| `PUT /api/admin/series/:id/time` | Commissioner: `{ at }` sets the game time, `{ at: null }` clears it. |

## Past seasons

A finished season from another site can be loaded as a read-only **Past Seasons** page: standings,
player stats, every game with its box score, and the teams. It is stored apart from the current
season (the `past_*` tables), so the live teams, schedule, standings and stats do not change.

1. Give the other site's owner the three files in `season-import/`: the format
   (`season-export.schema.json`), a sample (`season-export.example.json`) and the prompt
   (`EXTRACTION_PROMPT.md`). They get back one JSON file.
2. Commissioner's Desk → **Past seasons** → **Choose season file**. The file is checked first:
   problems that stop the import are listed, and so are numbers worth a look (player points that
   do not add up to the score, more makes than attempts).
3. **Import this season**. Importing a season with the same name again replaces it.

Names in the file are linked to a profile here when the Discord id matches, or when exactly one
profile has that name as its Discord tag, Steam tag or an alias; that profile then shows a
"Past seasons" line. A file with no games but with `final_record` on its teams and `season_totals`
for its players (totals or per-game averages) is shown as standings and player averages only;
`season-import/season-1-league-site.json` is one. No players are created. To link someone later, add their old name as an
alias on their profile and press **Match players again**. Rules: `src/pastseason.js`.

## Data and backups

- Everything lives in PostgreSQL, including saved screenshots (stored in the `screenshots` table).
- `npm run db:backup` saves all league tables to `backups/`. **Download data backup** in the
  Commissioner's Desk gives the same file.
- Schema changes go in `migrations/` as numbered `.sql` files. Apply them with `npm run db:setup`
  (local runs apply them on start). Then run `npm run db:sql` to refresh `db/setup.sql`.

| Command | What it does |
| --- | --- |
| `npm run db:setup` | Creates tables and loads Season 1 on an empty database; applies new migrations on an existing one. Safe to re-run. |
| `npm run db:sql` | Regenerates `db/setup.sql`, the same setup as one script to paste into a SQL console. |
| `npm run db:backup` | Writes a JSON backup of every league table to `backups/`. |

## Layout

```
api/index.js           Vercel function: every /api/* request
server.js              local server: the API plus the static site
vercel.json            Vercel routing, headers, function timeout
src/app.js             routes and request handling (shared by both)
src/db.js, db-local.js Postgres access; embedded Postgres for local runs and tests
src/seed.js            Season 1 data as SQL
src/league.js          best-of-3 rules, box score validation, saving games
src/api.js             everything else the pages read and write
src/auth.js            commissioner login cookie, one-vote-per-browser id
src/ingest*.js         screenshot reading
src/scrim.js           scrim queue: join/leave, the matcher, accept, report, confirm
src/solo.js            solo queue: position seating, accept, report
src/roster.js          roster rules: sign, release, move, free agents
src/discord-oauth.js   "Log in with Discord" for the site
src/schedule.js        scheduling: availability, best times, game time requests
src/pastseason.js      past seasons: checking and importing a season export file
season-import/         the season export format, a sample and the prompt for the other site
src/gameday.js         game day previews for Discord
src/tz.js              time zone maths and typed times ("sat 8pm")
bot/                   Discord bot: index.js (startup, routing), boxscore.js (screenshot reading), scrim.js (scrim queue), solo.js (solo queue), roster.js (rosters and roles), gamenews.js (game recaps), schedule.js (game time requests, game day previews)
migrations/            schema, applied in order
db/setup.sql           whole database in one script (generated)
scripts/               db:setup, db:sql, db:backup
public/                the site (styles.css holds the whole design; fonts/ are self-hosted, OFL licensed)
seed/schedule.json     both schedules, extracted from the original HTML
```
