// The JSON API. Shared by the local server (server.js) and the Vercel function (api/index.js).
import { createAuth, parseCookies } from './auth.js';
import { UserError } from './league.js';
import * as api from './api.js';
import { ingestConfig, ingestScreenshot, readScreenshot } from './ingest.js';
import * as scrim from './scrim.js';
import * as roster from './roster.js';
import { playerArchetype } from './archetype.js';
import { playerScouting } from './scouting.js';
import { accessFor, saveRoles } from './access.js';
import { discordOAuth } from './discord-oauth.js';
import * as schedule from './schedule.js';
import * as past from './pastseason.js';
import * as draft from './draft.js';
import * as signup from './signup.js';
import * as statcards from './statcards.js';

export const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'",
};

const MAX_ID = 2 ** 31 - 1;
const id = v => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > MAX_ID) throw new UserError('Not found.', 404);
  return n;
};

export function createApp({ db, env = process.env, fetchImpl = fetch }) {
  const serverless = Boolean(env.VERCEL);
  const auth = createAuth({
    adminPassword: env.ADMIN_PASSWORD,
    // Serverless instances don't share memory, so a random per-instance secret would log people out.
    sessionSecret: env.SESSION_SECRET,
    requireSecret: serverless,
    secureCookies: env.COOKIE_SECURE ? env.COOKIE_SECURE === '1' : serverless,
  });
  const ingest = ingestConfig(env);
  const discord = discordOAuth(env, fetchImpl);
  // Scheduling (src/schedule.js) is off unless SCHEDULING=1.
  const scheduling = schedule.schedulingOn(env), tz = schedule.leagueTz(env);
  // The draft (src/draft.js) is off unless DRAFT=1.
  const drafting = draft.draftOn(env);
  // Player sign-up (src/signup.js) is off unless SIGNUP=1.
  const signups = signup.signupOn(env);
  // 2K stat cards on profiles (src/statcards.js) are off unless STAT_CARDS=1.
  const cards = statcards.statCardsOn(env);
  // Team (owner) registration is closed unless TEAM_SIGNUP=1. Players and sponsors are not affected.
  const teamSignups = env.TEAM_SIGNUP === '1';

  // [method, pattern, handler, options]. Handlers receive ctx and return JSON-able data.
  const routes = [
    ['GET', /^\/api\/bootstrap$/, async ctx => {
      const access = await ctx.access();
      return api.bootstrap(db, {
        admin: ctx.admin, userId: auth.userId(ctx.cookies), discordLogin: discord.enabled,
        roleTeams: access.teams, roleLogin: discord.roles, adminVia: ctx.adminVia, rolesExpired: access.expired,
        scheduling: scheduling ? { tz, staffTeams: access.staffTeams } : null, drafting, signup: signups, statCards: cards, teamSignup: teamSignups,
      });
    }],
    ['GET', /^\/api\/games\/(\d+)$/, ctx => api.gameDetail(db, id(ctx.params[0]))],
    ['GET', /^\/api\/stats$/, ctx => api.stats(db, {
      league: ctx.query.get('league') || 'premier', phase: ctx.query.get('phase') || 'regular',
    })],
    ['GET', /^\/api\/players\/(\d+)$/, async ctx => {
      const log = await api.playerLog(db, id(ctx.params[0]));
      // registered: the league their approved sign-up is for ('' = none). Only with sign-up on.
      if (signups) log.registered = await signup.playerRegistration(db, log.player.id);
      return cards ? { ...log, cards: await statcards.playerCards(db, log.player.id) } : log;
    }],
    ['GET', /^\/api\/awards$/, ctx => api.awards(db, ctx.voter().id)],
    ['POST', /^\/api\/awards\/vote$/, async ctx => {
      const voter = ctx.voter();
      // A browser without the voter cookie is a new voter every time, so new ballots are counted
      // per network: 20 a day (10 people voting for both awards). Changing a vote is not counted.
      const cast = await db.get('SELECT 1 AS x FROM award_votes WHERE voter_id = ? AND award = ?', voter.id, String(ctx.body.award));
      if (!cast && !(await api.rateLimit(db, `vote:${ctx.ip}`, 20, 86400))) {
        throw new UserError('Too many votes from this network today. Try again tomorrow.', 429);
      }
      await api.vote(db, voter.id, ctx.body);
      return api.awards(db, voter.id);
    }],
    ['POST', /^\/api\/register$/, async ctx => {
      if (ctx.body.website) return { ok: true }; // honeypot field: bots fill it, people never see it
      if (!(await api.rateLimit(db, `register:${ctx.ip}`, 20, 3600))) throw new UserError('Too many submissions. Try again later.', 429);
      if (ctx.body.kind === 'signup') {
        if (!signups) throw new UserError('Player sign-up is not turned on for this site.', 404);
        // Screenshots are the bulk of what a sign-up stores, so those get a tighter limit.
        if (Array.isArray(ctx.body.images) && ctx.body.images.length && !(await api.rateLimit(db, `register-img:${ctx.ip}`, 6, 3600))) {
          throw new UserError('Too many sign-ups with screenshots from this network. Try again in an hour, or send without screenshots.', 429);
        }
        await signup.saveSignup(db, ctx.body);
        return { ok: true, invite: signup.inviteUrl(env) };
      } else {
        if (ctx.body.kind === 'owner' && !teamSignups) throw new UserError('Team registration is closed for now. Players can still register.', 403);
        await api.register(db, ctx.body);
      }
      return { ok: true };
    }, { maxBody: signup.BODY_MAX_BYTES }],

    ['POST', /^\/api\/login$/, async ctx => {
      if (!auth.enabled) throw new UserError('Commissioner login is not set up on this server.', 503);
      if (!(await api.rateLimit(db, `login:${ctx.ip}`, 10, 900))) throw new UserError('Too many attempts. Try again in 15 minutes.', 429);
      if (!auth.passwordMatches(ctx.body.password)) throw new UserError('Incorrect password.', 401);
      ctx.setCookie(auth.sessionCookie());
      return { admin: true };
    }],
    ['POST', /^\/api\/logout$/, ctx => {
      ctx.setCookie(auth.clearCookie);
      return { admin: false };
    }],

    ['GET', /^\/api\/admin\/registrations$/, () => api.listRegistrations(db, { signup: signups }), { admin: true }],
    ['GET', /^\/api\/admin\/registrations\/(\d+)\/images\/(\d+)$/, ctx => signup.readSignupImage(db, id(ctx.params[0]), id(ctx.params[1])), { admin: true, raw: true }],
    ['POST', /^\/api\/admin\/registrations\/approve-players$/, () => api.approveNewPlayers(db), { admin: true }],
    ['PATCH', /^\/api\/admin\/registrations\/(\d+)$/, ctx => api.setRegistrationStatus(db, id(ctx.params[0]), ctx.body.status), { admin: true }],
    ['PUT', /^\/api\/admin\/teams\/(\d+)$/, ctx => api.updateTeam(db, id(ctx.params[0]), ctx.body), { admin: true }],
    ['POST', /^\/api\/admin\/teams\/(\d+)\/free-agency$/, ctx => api.sendToFreeAgency(db, id(ctx.params[0]), id(ctx.body.player_id)), { admin: true }],
    ['GET', /^\/api\/admin\/teams\/(\d+)\/staff$/, ctx => api.listTeamStaff(db, id(ctx.params[0])), { admin: true }],
    ['POST', /^\/api\/admin\/teams\/(\d+)\/staff$/, ctx => api.addTeamStaff(db, id(ctx.params[0]), ctx.body), { admin: true }],
    ['DELETE', /^\/api\/admin\/teams\/(\d+)\/staff\/(\d+)$/, ctx => api.removeTeamStaff(db, id(ctx.params[0]), ctx.params[1]), { admin: true }],
    ['PUT', /^\/api\/admin\/teams\/(\d+)\/logo$/, ctx => api.saveTeamLogo(db, id(ctx.params[0]), ctx.body), { admin: true, maxBody: 2.5e6 }],
    ['DELETE', /^\/api\/admin\/teams\/(\d+)\/logo$/, ctx => api.deleteTeamLogo(db, id(ctx.params[0])), { admin: true }],
    ['GET', /^\/api\/teams\/(\d+)\/logo$/, ctx => api.readTeamLogo(db, id(ctx.params[0]), ctx.query.has('v')), { raw: true }],
    ['PUT', /^\/api\/admin\/series\/(\d+)$/, ctx => api.assignSeries(db, id(ctx.params[0]), ctx.body), { admin: true }],
    ['POST', /^\/api\/admin\/games$/, ctx => api.recordGame(db, ctx.body), { admin: true }],
    ['PUT', /^\/api\/admin\/games\/(\d+)$/, ctx => api.recordGame(db, ctx.body, id(ctx.params[0])), { admin: true }],
    ['POST', /^\/api\/admin\/rosters\/fill$/, () => api.fillRostersFromGames(db), { admin: true }],
    ['DELETE', /^\/api\/admin\/games\/(\d+)$/, ctx => api.deleteGame(db, id(ctx.params[0])), { admin: true }],
    ['POST', /^\/api\/admin\/news$/, ctx => api.postNews(db, ctx.body), { admin: true }],
    ['PUT', /^\/api\/admin\/news\/(\d+)$/, ctx => api.postNews(db, ctx.body, id(ctx.params[0])), { admin: true }],
    ['DELETE', /^\/api\/admin\/news\/(\d+)$/, ctx => api.deleteNews(db, id(ctx.params[0])), { admin: true }],
    ['PUT', /^\/api\/admin\/allstar$/, ctx => api.saveAllstar(db, ctx.body), { admin: true }],
    ['PUT', /^\/api\/admin\/rules$/, ctx => api.saveRules(db, ctx.body), { admin: true }],
    ['GET', /^\/api\/admin\/export$/, () => api.exportAll(db), { admin: true }],
    // Past seasons: a finished season from another site, loaded from a season export file.
    // (Vercel caps a request at 4.5 MB; the desk sends the file without its spacing.)
    ['GET', /^\/api\/past-seasons\/(\d+)$/, ctx => past.pastSeason(db, id(ctx.params[0]))],
    ['POST', /^\/api\/admin\/past-seasons\/preview$/, ctx => past.previewImport(db, ctx.body), { admin: true, maxBody: 15e6 }],
    ['POST', /^\/api\/admin\/past-seasons$/, ctx => past.importSeason(db, ctx.body), { admin: true, maxBody: 15e6 }],
    ['POST', /^\/api\/admin\/past-seasons\/(\d+)\/relink$/, ctx => past.relinkSeason(db, id(ctx.params[0])), { admin: true }],
    ['DELETE', /^\/api\/admin\/past-seasons\/(\d+)$/, ctx => past.deletePastSeason(db, id(ctx.params[0])), { admin: true }],
    ['POST', /^\/api\/admin\/ingest$/, ctx => ingestScreenshot(db, ingest, ctx.body), { admin: true, maxBody: 15e6 }],
    ['GET', /^\/api\/screenshots\/(\d+)$/, ctx => readScreenshot(db, id(ctx.params[0]), ctx.admin), { raw: true }],

    // Log in with Discord: the session cookie holds a users.id, which is what makes someone a captain here.
    ['GET', /^\/api\/auth\/discord$/, ctx => {
      const { state, cookie } = auth.oauthState();
      ctx.setCookie(cookie);
      return discord.authorizeUrl(state);
    }, { redirect: true }],
    // The visitor is on a bare page here, so a login that fails (link expired, cancelled in Discord,
    // Discord down) goes back to the site, which says so, instead of showing an error response.
    ['GET', /^\/api\/auth\/discord\/callback$/, async ctx => {
      try {
        if (!auth.stateMatches(ctx.cookies, ctx.query.get('state'))) throw new UserError('That login link expired. Start again.', 400);
        const profile = await discord.profile(ctx.query.get('code'));
        const user = await scrim.upsertUser(db, { discordId: profile.id, name: profile.username });
        // The roles they hold in the server right now decide what they may do here (src/access.js).
        if (discord.roles) await saveRoles(db, user.id, profile.roles);
        ctx.setCookie(auth.userCookie(user.id));
        return '/';
      } catch (err) {
        if (!(err instanceof UserError)) console.error(err);
        return '/?login=failed';
      }
    }, { redirect: true }],
    ['POST', /^\/api\/auth\/logout$/, ctx => {
      ctx.setCookie(auth.clearUserCookie);
      return { user: null };
    }],
    ['GET', /^\/api\/me$/, async ctx => {
      const userId = auth.userId(ctx.cookies);
      const user = userId ? await db.get('SELECT id, discord_id, discord_name FROM users WHERE id = ?', userId) : null;
      return { user: user ?? null, ...(user ? await scrim.queueStatus(db, user.id) : {}), discord_login: discord.enabled };
    }],

    // A team's roster, for its owners (logged in with Discord) and the commissioner. Captains cannot.
    // src/roster.js checks that the caller runs this team and applies the owner limits.
    ['POST', /^\/api\/teams\/(\d+)\/roster\/sign$/, async ctx => roster.siteSign(db, { teamId: id(ctx.params[0]), playerId: id(ctx.body.player_id), slot: ctx.body.slot, actor: await ctx.actor() })],
    ['POST', /^\/api\/teams\/(\d+)\/roster\/release$/, async ctx => roster.siteRelease(db, { teamId: id(ctx.params[0]), playerId: id(ctx.body.player_id), actor: await ctx.actor() })],
    // A team's captain, chosen by its owner: schedules its games and picks for it in the draft.
    ['GET', /^\/api\/teams\/(\d+)\/captain$/, async ctx => roster.readCaptain(db, { teamId: id(ctx.params[0]), actor: await ctx.actor() })],
    ['PUT', /^\/api\/teams\/(\d+)\/captain$/, async ctx => roster.setCaptain(db, { teamId: id(ctx.params[0]), playerId: ctx.body.player_id ? id(ctx.body.player_id) : null, actor: await ctx.actor() })],
    ['POST', /^\/api\/teams\/(\d+)\/roster\/slot$/, async ctx => roster.siteSlot(db, { teamId: id(ctx.params[0]), playerId: id(ctx.body.player_id), slot: ctx.body.slot, actor: await ctx.actor() })],

    // Profile claims: the Discord account logged in here says a player record is theirs.
    // A commissioner approves each request in the Commissioner's Desk.
    ['POST', /^\/api\/players\/(\d+)\/claim$/, async ctx => {
      const user = await ctx.discordUser();
      return roster.requestClaim(db, { playerId: id(ctx.params[0]), discordId: user.discord_id, discordName: user.discord_name });
    }],
    // Takes back one's own open request, or removes a claim that already stands.
    ['DELETE', /^\/api\/players\/(\d+)\/claim$/, async ctx => {
      const actor = await ctx.actor(), playerId = id(ctx.params[0]);
      if (!actor.commissioner && await roster.cancelClaim(db, { discordId: actor.discordId, playerId })) return { ok: true };
      return roster.unclaimProfile(db, { playerId, actor });
    }],
    ['GET', /^\/api\/admin\/claims$/, () => roster.pendingClaims(db), { admin: true }],
    // The "find your profile" page: every record nobody has claimed yet.
    ['GET', /^\/api\/claimable$/, async ctx => { await ctx.discordUser(); return roster.claimCandidates(db); }],
    ['POST', /^\/api\/admin\/claims\/(\d+)\/(approve|reject)$/, ctx => roster.decideClaim(db, { claimId: id(ctx.params[0]), approve: ctx.params[1] === 'approve' }), { admin: true }],

    // Aliases on a profile: its owner (Discord login) or the commissioner.
    ['POST', /^\/api\/players\/(\d+)\/aliases$/, async ctx => api.addAlias(db, id(ctx.params[0]), await ctx.actor(), ctx.body)],
    ['DELETE', /^\/api\/players\/(\d+)\/aliases\/(\d+)$/, async ctx => api.removeAlias(db, id(ctx.params[0]), await ctx.actor(), id(ctx.params[1]))],

    // AI archetype name for a player page (saved; written again only when the stat profile changes).
    ['GET', /^\/api\/players\/(\d+)\/archetype$/, ctx => playerArchetype(db, ingest, id(ctx.params[0]), ctx.query.get('league') || 'premier', fetchImpl)],
    // AI scouting report for a player page (saved; written again after a new box score).
    ['GET', /^\/api\/players\/(\d+)\/scouting$/, ctx => playerScouting(db, ingest, id(ctx.params[0]), ctx.query.get('league') || 'premier', fetchImpl)],
    // Photo on a profile: same people as aliases.
    ['PUT', /^\/api\/players\/(\d+)\/photo$/, async ctx => api.savePlayerPhoto(db, id(ctx.params[0]), await ctx.actor(), ctx.body), { maxBody: 2e6 }],
    ['DELETE', /^\/api\/players\/(\d+)\/photo$/, async ctx => api.deletePlayerPhoto(db, id(ctx.params[0]), await ctx.actor())],
    ['GET', /^\/api\/players\/(\d+)\/photo$/, ctx => api.readPlayerPhoto(db, id(ctx.params[0]), ctx.query.has('v')), { raw: true }],
    // The Registered Players page: approved sign-ups and free agents, with the 2K stats read from
    // their screenshots.
    ['GET', /^\/api\/registered$/, () => {
      if (!cards && !signups) throw new UserError('Player sign-up is not turned on for this site.', 404);
      return statcards.registeredBoard(db);
    }],
    // 2K stat cards on a profile: the owner or the commissioner uploads screenshots, the bot reads them.
    ['POST', /^\/api\/players\/(\d+)\/cards$/, async ctx => {
      if (!cards) throw new UserError('Stat cards are not turned on for this site.', 404);
      const actor = await ctx.actor();
      if (!(await api.rateLimit(db, `cards:${actor.discordId ?? ctx.ip}`, 10, 3600))) throw new UserError('Too many uploads. Try again later.', 429);
      return statcards.addCards(db, id(ctx.params[0]), actor, ctx.body);
    }, { maxBody: statcards.BODY_MAX_BYTES }],
    ['PATCH', /^\/api\/players\/(\d+)\/cards\/(\d+)$/, async ctx => {
      if (!cards) throw new UserError('Stat cards are not turned on for this site.', 404);
      return statcards.setCardMode(db, id(ctx.params[0]), await ctx.actor(), id(ctx.params[1]), String(ctx.body.mode ?? ''));
    }],
    ['DELETE', /^\/api\/players\/(\d+)\/cards\/(\d+)$/, async ctx => {
      if (!cards) throw new UserError('Stat cards are not turned on for this site.', 404);
      return statcards.removeCard(db, id(ctx.params[0]), await ctx.actor(), id(ctx.params[1]));
    }],
    ['GET', /^\/api\/players\/(\d+)\/cards\/(\d+)\/image$/, async ctx => {
      if (!cards) throw new UserError('Stat cards are not turned on for this site.', 404);
      return statcards.readCardImage(db, id(ctx.params[0]), () => ctx.actor(), id(ctx.params[1]));
    }, { raw: true }],

    // Scheduling: a player's weekly availability, a team's best times, and game time requests
    // between teams. The Discord bot calls the same src/schedule.js functions and posts each
    // request in the scheduling channel.
    ['GET', /^\/api\/players\/(\d+)\/availability$/, async ctx => schedule.getAvailability(db, id(ctx.params[0]), await ctx.scheduler())],
    ['PUT', /^\/api\/players\/(\d+)\/availability$/, async ctx => schedule.saveAvailability(db, id(ctx.params[0]), await ctx.scheduler(), ctx.body)],
    ['GET', /^\/api\/teams\/(\d+)\/scheduling$/, async ctx => schedule.teamScheduling(db, id(ctx.params[0]), await ctx.scheduler(), { tz })],
    ['POST', /^\/api\/series\/(\d+)\/requests$/, async ctx => {
      const actor = await ctx.scheduler();
      if (!(await api.rateLimit(db, `schedule:${actor.discordId ?? ctx.ip}`, 30, 3600))) throw new UserError('Too many requests. Try again later.', 429);
      const r = await schedule.createRequest(db, { seriesId: id(ctx.params[0]), teamId: ctx.body.team_id ? id(ctx.body.team_id) : null, at: ctx.body.at, message: ctx.body.message, actor });
      return { ok: true, id: r.id };
    }],
    ['POST', /^\/api\/schedule\/requests\/(\d+)\/(accept|deny|cancel)$/, async ctx => {
      const r = await schedule.respondRequest(db, { requestId: id(ctx.params[0]), action: ctx.params[1], note: ctx.body.note, actor: await ctx.scheduler() });
      return { ok: true, status: r.status };
    }],
    ['POST', /^\/api\/schedule\/requests\/(\d+)\/counter$/, async ctx => {
      const r = await schedule.counterRequest(db, { requestId: id(ctx.params[0]), at: ctx.body.at, message: ctx.body.message, actor: await ctx.scheduler() });
      return { ok: true, id: r.id };
    }],
    // Commissioner: set a matchup's game time directly ({ at: null } clears it).
    ['PUT', /^\/api\/admin\/series\/(\d+)\/time$/, async ctx => {
      await ctx.scheduler();
      const s = await schedule.setSeriesTime(db, id(ctx.params[0]), ctx.body.at ?? null);
      return { ok: true, scheduled_at: s.scheduled_at };
    }, { admin: true }],

    // The draft: Premier owners pick from free agents who declared and unprotected G-League players.
    // Reading it also moves it along (starts it at its time, picks for a team whose clock ran out).
    // The page asks every 2 seconds: the viewer is looked up only when there is something new to send.
    ['GET', /^\/api\/draft$/, ctx => {
      if (!drafting) throw new UserError('The draft is not turned on for this site.', 404);
      return draft.state(db, { viewer: ctx.drafter, since: ctx.query.get('rev') });
    }],
    ['POST', /^\/api\/draft\/entry$/, async ctx => draft.setEntry(db, { viewer: await ctx.drafter(), playerId: ctx.body.player_id ? id(ctx.body.player_id) : null, inPool: Boolean(ctx.body.in) })],
    ['PUT', /^\/api\/draft\/protected\/(\d+)$/, async ctx => draft.setProtected(db, { teamId: id(ctx.params[0]), playerIds: ctx.body.player_ids, viewer: await ctx.drafter() })],
    ['PUT', /^\/api\/draft\/queue\/(\d+)$/, async ctx => draft.setQueue(db, { teamId: id(ctx.params[0]), playerIds: ctx.body.player_ids, viewer: await ctx.drafter() })],
    ['POST', /^\/api\/draft\/pick$/, async ctx => draft.pick(db, { playerId: id(ctx.body.player_id), teamId: ctx.body.team_id ? id(ctx.body.team_id) : null, viewer: await ctx.drafter() })],
    ['POST', /^\/api\/draft\/pass$/, async ctx => draft.pass(db, { teamId: ctx.body.team_id ? id(ctx.body.team_id) : null, viewer: await ctx.drafter() })],
    // Commissioner: set the draft up and run it.
    ['POST', /^\/api\/admin\/draft$/, async ctx => { await ctx.drafter(); await draft.createDraft(db, ctx.body); return { ok: true }; }, { admin: true }],
    ['PUT', /^\/api\/admin\/draft$/, async ctx => { await ctx.drafter(); await draft.updateDraft(db, ctx.body); return { ok: true }; }, { admin: true }],
    ['DELETE', /^\/api\/admin\/draft$/, async ctx => { await ctx.drafter(); return draft.deleteDraft(db); }, { admin: true }],
    ['POST', /^\/api\/admin\/draft\/(open|hide|start|pause|resume|addtime|end|undo)$/, async ctx => draft.control(db, ctx.params[0], { viewer: await ctx.drafter() }), { admin: true }],

    // Scrim queue. The same src/scrim.js functions the Discord bot calls; the bot's 30 second tick
    // opens the match thread for anything matched from here.
    ['GET', /^\/api\/queue$/, async () => ({ entries: await scrim.listQueue(db) })],
    ['POST', /^\/api\/queue$/, ctx => scrim.joinQueue(db, ctx.user(), ctx.body)],
    ['DELETE', /^\/api\/queue$/, ctx => scrim.leaveQueue(db, ctx.user())],
    ['GET', /^\/api\/matches$/, async () => ({ matches: await scrim.listMatches(db) })],
    ['GET', /^\/api\/matches\/(\d+)$/, ctx => scrim.matchDetail(db, id(ctx.params[0]))],
    // These act on the caller's team's current match.
    ['POST', /^\/api\/matches\/accept$/, ctx => scrim.respondToMatch(db, ctx.user(), true)],
    ['POST', /^\/api\/matches\/decline$/, ctx => scrim.respondToMatch(db, ctx.user(), false)],
    ['POST', /^\/api\/matches\/host$/, ctx => scrim.setHost(db, ctx.user(), ctx.body.team_id)],
    ['POST', /^\/api\/matches\/report$/, ctx => scrim.reportResult(db, ingest, ctx.user(), ctx.body), { maxBody: 15e6 }],
    ['POST', /^\/api\/matches\/confirm$/, ctx => scrim.confirmResult(db, ctx.user())],
    ['POST', /^\/api\/matches\/dispute$/, ctx => scrim.disputeMatch(db, ctx.user())],
    // Commissioner: confirm any reported result.
    ['POST', /^\/api\/admin\/matches\/(\d+)\/confirm$/, ctx => scrim.confirmResult(db, null, { admin: true, matchId: id(ctx.params[0]) }), { admin: true }],
  ];

  async function handle(req, res) {
    const url = new URL(req.url, 'http://local');
    try {
      await route(req, res, url);
    } catch (err) {
      if (!(err instanceof UserError)) console.error(err);
      const status = err instanceof UserError ? err.status : 500;
      const message = err instanceof UserError ? err.message : 'Something went wrong on the server.';
      if (!res.headersSent) sendJson(res, status, { error: message });
    }
  }

  async function route(req, res, url) {
    const cookies = parseCookies(req.headers.cookie);
    let found, params;
    for (const r of routes) {
      const m = r[0] === req.method && url.pathname.match(r[1]);
      if (m) { found = r; params = m.slice(1); break; }
    }
    if (!found) throw new UserError('Not found.', 404);
    const [, , handler, options = {}] = found;
    // Commissioner: the password session, or a Discord login that holds the Commissioner role.
    let access;
    const getAccess = async () => (access ??= await accessFor(db, env, discord, auth.userId(cookies)));
    const byPassword = auth.isAdmin(cookies);
    const admin = byPassword || (auth.userId(cookies) ? (await getAccess()).commissioner : false);
    if (options.admin && !admin) throw new UserError('Commissioner login required.', 401);

    let body = {};
    if (req.method !== 'GET') {
      // JSON-only writes double as CSRF protection: cross-site forms can't send application/json.
      if (!String(req.headers['content-type'] || '').startsWith('application/json')) {
        throw new UserError('Send JSON.', 415);
      }
      body = await readJson(req, options.maxBody || 1e6);
    }

    const cookiesOut = [];
    let voter;
    const ctx = {
      params, body, admin, cookies, query: url.searchParams,
      adminVia: byPassword ? 'password' : admin ? 'discord' : null,
      access: getAccess,
      // The users.id of the Discord account logged in on this browser.
      user: () => {
        const userId = auth.userId(cookies);
        if (!userId) throw new UserError('Log in with Discord first.', 401);
        return userId;
      },
      // Who is changing a roster: the commissioner, or the Discord account logged in here.
      // teams: the teams their Discord roles make them an owner of. ownersOnly: captains do not manage rosters.
      actor: async () => (admin ? { commissioner: true }
        : { commissioner: false, discordId: (await ctx.discordUser()).discord_id, teams: (await getAccess()).teams, ownersOnly: true }),
      // Who is scheduling: a commissioner, or the Discord account logged in here with the teams
      // their roles make them an owner or captain of (src/schedule.js adds team_staff).
      scheduler: async () => {
        if (!scheduling) throw new UserError('Scheduling is not turned on for this site.', 404);
        const userId = auth.userId(cookies);
        const user = userId ? await db.get('SELECT discord_id, discord_name FROM users WHERE id = ?', userId) : null;
        if (admin) return { commissioner: true, discordId: user?.discord_id ?? null, name: user?.discord_name || 'Commissioner', teams: [] };
        if (!user) throw new UserError('Log in with Discord first.', 401);
        return { commissioner: false, discordId: user.discord_id, name: user.discord_name, teams: (await getAccess()).staffTeams };
      },
      // Who is looking at or acting in the draft: anyone (to read), with what they may do.
      // teams: the teams their Discord roles make them the owner of (src/draft.js adds team_staff).
      drafter: async () => {
        if (!drafting) throw new UserError('The draft is not turned on for this site.', 404);
        const userId = auth.userId(cookies);
        const user = userId ? await db.get('SELECT discord_id, discord_name FROM users WHERE id = ?', userId) : null;
        const access = user ? await getAccess() : null;
        return { commissioner: admin, discordId: user?.discord_id ?? null, name: user?.discord_name || (admin ? 'Commissioner' : ''), teams: access?.teams ?? [], staffTeams: access?.staffTeams ?? [] };
      },
      // The Discord account logged in on this browser.
      discordUser: async () => {
        const user = await db.get('SELECT discord_id, discord_name FROM users WHERE id = ?', ctx.user());
        if (!user) throw new UserError('Log in with Discord first.', 401);
        return user;
      },
      // Vercel sets x-real-ip / x-forwarded-for itself, so clients can't spoof them there.
      ip: req.headers['x-real-ip'] || req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket?.remoteAddress || 'unknown',
      setCookie: c => cookiesOut.push(c),
      voter: () => {
        voter ??= auth.voterId(cookies);
        if (voter.cookie) { cookiesOut.push(voter.cookie); voter.cookie = null; }
        return voter;
      },
    };
    const result = await handler(ctx);
    if (cookiesOut.length) res.setHeader('Set-Cookie', cookiesOut);
    if (options.redirect) {
      res.writeHead(302, { ...SECURITY_HEADERS, Location: result, 'Cache-Control': 'no-store' });
      return res.end();
    }
    if (options.raw) {
      res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': result.mime, 'Cache-Control': result.cache || 'private, max-age=3600' });
      return res.end(result.data);
    }
    sendJson(res, 200, result ?? { ok: true });
  }

  return { handle, auth, ingest };
}

function readJson(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(new UserError('Upload is too large.', 413)); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        if (chunks.length) return resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        // Some hosts hand over an already-read body.
        const pre = req.body;
        resolve(typeof pre === 'string' ? JSON.parse(pre) : Buffer.isBuffer(pre) ? JSON.parse(pre.toString('utf8')) : pre || {});
      } catch { reject(new UserError('Invalid JSON.')); }
    });
    req.on('error', reject);
  });
}

export function sendJson(res, status, data) {
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}
