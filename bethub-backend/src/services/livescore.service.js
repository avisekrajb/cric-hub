import Match from "../models/Match.model.js";
import Team from "../models/Team.model.js";
import Player from "../models/Player.model.js";
import Country from "../models/Country.model.js";
import logger from "../config/logger.js";
import { MATCH_POPULATE } from "./serializers.js";
import { broadcastMatch } from "../realtime/broadcast.js";

/**
 * Live score sync.
 *
 * Pulls scorecards from the public ESPN cricket API and writes them onto
 * matches that opted in with:
 *   sync: { enabled: true, provider: "espn", league: "8044", eventId: "1545503" }
 *
 * While a match is in progress the scheduler refreshes it every minute, so
 * runs / wickets / overs / status / result update themselves.
 */

const BASE = process.env.ESPN_CRICKET_API || "https://site.web.api.espn.com/apis/site/v2/sports/cricket";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const BATTING_STYLES = ["Right-hand bat", "Left-hand bat"];
const BOWLING_STYLES = [
  "None",
  "Right-arm fast",
  "Right-arm fast-medium",
  "Right-arm medium",
  "Right-arm offbreak",
  "Right-arm legbreak",
  "Left-arm fast",
  "Left-arm medium",
  "Left-arm orthodox",
  "Left-arm wrist-spin",
];
const ROLES = ["Batter", "Bowler", "All-Rounder", "Wicket-Keeper"];

const DISMISSAL_LABELS = {
  caught: "caught",
  "caught wk": "caught behind",
  "caught and bowled": "caught and bowled",
  bowled: "bowled",
  lbw: "lbw",
  "run out": "run out",
  stumped: "stumped",
  "hit wicket": "hit wicket",
  "retired hurt": "retired hurt",
  "absent hurt": "absent hurt",
  "not out": "not out",
};

const NOT_OUT = new Set(["", "not out", "retired hurt", "absent hurt", "did not bat"]);

const fetchJson = async (url) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": UA, Accept: "application/json, text/plain, */*" },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Score provider responded ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
};

/** "18.4" -> 112 balls, "20" -> 120 balls. */
const oversToBalls = (value) => {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) return 0;
  const whole = Math.floor(numeric);
  const balls = Math.round((numeric - whole) * 10);
  return whole * 6 + Math.min(balls, 5);
};

const pickStyle = (list, value, fallback) => {
  if (!value) return fallback;
  const clean = String(value).trim().toLowerCase();
  const hit = list.find((item) => item.toLowerCase() === clean);
  if (hit) return hit;
  const loose = list.find((item) => item.toLowerCase().replace(/[^a-z]/g, "") === clean.replace(/[^a-z]/g, ""));
  return loose || fallback;
};

const roleFromPosition = (position = "") => {
  const text = String(position).toLowerCase();
  if (text.includes("keeper") || text === "wk") return "Wicket-Keeper";
  if (text.includes("all")) return "All-Rounder";
  if (text.includes("bowl")) return "Bowler";
  return "Batter";
};

const escapeRegex = (value = "") => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const countryCache = new Map();

const resolveCountry = async (name = "Australia") => {
  if (countryCache.has(name)) return countryCache.get(name);
  let country = await Country.findOne({ name: new RegExp(`^${escapeRegex(name)}$`, "i") });
  if (!country) country = await Country.findOne({});
  countryCache.set(name, country?._id || null);
  return country?._id || null;
};

const ensureTeam = async (espnTeam) => {
  if (!espnTeam?.displayName) return null;
  const espnId = String(espnTeam.id || "");
  let team = espnId ? await Team.findOne({ espnId }) : null;
  if (!team) team = await Team.findOne({ name: new RegExp(`^${escapeRegex(espnTeam.displayName)}$`, "i") });
  if (team) {
    if (espnId && team.espnId !== espnId) {
      team.espnId = espnId;
      await team.save();
    }
    return team;
  }
  const words = espnTeam.displayName.split(/\s+/).filter((word) => !/^the$/i.test(word));
  const shortName = (espnTeam.abbreviation || words.map((word) => word[0]).join("")).toUpperCase().slice(0, 6);
  team = await Team.create({
    name: espnTeam.displayName,
    shortName: shortName || "TEAM",
    country: await resolveCountry(),
    color: espnTeam.color || "#00e28a",
    logo: espnTeam.logos?.[0]?.href ? { url: espnTeam.logos[0].href, publicId: "" } : undefined,
    espnId,
  });
  logger.ok(`Live sync · created team ${team.name}`);
  return team;
};

const ensurePlayer = async (athlete, espnId, countryId, meta = {}) => {
  const id = String(espnId || athlete?.id || "");
  const name = athlete?.displayName || athlete?.name || athlete?.fullName || meta.playerName || "";
  if (!id && !name) return null;

  let player = id ? await Player.findOne({ espnId: id }) : null;
  if (!player && name) player = await Player.findOne({ name: new RegExp(`^${escapeRegex(name)}$`, "i") });
  if (player) {
    if (id && player.espnId !== id) {
      player.espnId = id;
      await player.save();
    }
    return player;
  }
  if (!name) return null;

  const battingStyle = pickStyle(
    BATTING_STYLES,
    athlete?.style?.find((row) => row.type === "batting")?.description,
    "Right-hand bat"
  );
  const bowlingStyle = pickStyle(
    BOWLING_STYLES,
    athlete?.style?.find((row) => row.type === "bowling")?.description,
    "None"
  );
  const role = pickStyle(ROLES, roleFromPosition(athlete?.position?.name), "Batter");

  player = await Player.create({
    name,
    country: countryId || (await resolveCountry()),
    role,
    battingStyle,
    bowlingStyle,
    espnId: id,
    isActive: true,
  });
  return player;
};

const teamNameMatches = (team, shortName = "") => {
  const full = String(team?.name || "").toLowerCase();
  const short = String(shortName || "").toLowerCase();
  if (!short) return false;
  return full === short || full.endsWith(` ${short}`) || full.includes(short);
};

const battingRowsFromCard = (card, playerIndex) => {
  if (!card) return [];
  const rows = [];
  const details = card.playerDetails || [];
  for (let i = 0; i < details.length; i += 1) {
    const row = details[i];
    const player = playerIndex.get(String(row.playerID || ""));
    if (!player) continue;
    // ESPN lists the whole XI; rows without runs/balls never batted.
    if (row.runs === "" && row.ballsFaced === "") continue;
    const kind = String(row.dismissal || "").toLowerCase();
    rows.push({
      player: player._id,
      position: rows.length + 1,
      runs: Number(row.runs) || 0,
      balls: Number(row.ballsFaced) || 0,
      fours: Number(row.fours) || 0,
      sixes: Number(row.sixes) || 0,
      out: !NOT_OUT.has(kind),
      dismissal: { kind, text: DISMISSAL_LABELS[kind] || kind },
    });
  }
  return rows;
};

const bowlingRowsFromCard = (card, playerIndex) => {
  if (!card) return [];
  return (card.playerDetails || [])
    .map((row) => {
      const player = playerIndex.get(String(row.playerID || ""));
      if (!player) return null;
      const wides = Number(String(row.nbw || "").match(/(\d+)\s*w/i)?.[1]) || 0;
      return {
        player: player._id,
        balls: oversToBalls(row.overs),
        maidens: Number(row.maidens) || 0,
        runs: Number(row.conceded) || 0,
        wickets: Number(row.wickets) || 0,
        wides,
        noBalls: 0,
      };
    })
    .filter(Boolean);
};

export const syncMatch = async (match) => {
  const eventId = match.sync?.eventId;
  if (!eventId) throw new Error("No score provider event id set");
  const league = match.sync?.league || "8044";

  const data = await fetchJson(`${BASE}/${league}/summary?event=${eventId}`);
  const header = data.header || {};
  const competition = (header.competitions || [])[0] || {};
  const statusType = competition.status?.type || {};
  const state = statusType.state || "pre";

  const rosters = data.rosters || [];
  const rosterTeams = rosters.map((row) => row.team).filter(Boolean);
  const fallbackTeams = (competition.competitors || []).map((row) => row.team).filter(Boolean);
  const teamDocs = [];
  for (const espnTeam of rosterTeams.length ? rosterTeams : fallbackTeams) {
    const doc = await ensureTeam(espnTeam);
    if (doc && !teamDocs.includes(doc)) teamDocs.push(doc);
  }

  const homeEspnId =
    rosters.find((row) => row.homeAway === "home")?.team?.id ||
    (competition.competitors || []).find((row) => row.homeAway === "home")?.team?.id;
  const homeTeam = teamDocs.find((team) => String(team.espnId) === String(homeEspnId)) || teamDocs[0];
  const awayTeam = teamDocs.find((team) => team !== homeTeam) || teamDocs[1];

  const countryId = await resolveCountry();

  const playerIndex = new Map();
  for (const row of rosters) {
    for (const entry of row.roster || []) {
      const athlete = entry.athlete;
      if (!athlete?.id) continue;
      const player = await ensurePlayer(athlete, athlete.id, countryId);
      if (player) playerIndex.set(String(athlete.id), player);
    }
  }

  // Scorecard-only players (designated batters, replacements) need docs too.
  const cardAthletes = [];
  for (const card of data.matchcards || []) cardAthletes.push(...(card.playerDetails || []));
  for (const competitor of competition.competitors || []) {
    for (const line of competitor.linescores || []) cardAthletes.push(...(line.fow || []).map((row) => row.athlete));
  }
  for (const athlete of cardAthletes) {
    const id = String(athlete?.playerID || athlete?.id || "");
    if (!id || playerIndex.has(id)) continue;
    const player = await ensurePlayer(athlete, id, countryId, { playerName: athlete.playerName });
    if (player) playerIndex.set(id, player);
  }

  const teamForEspnId = (id) => teamDocs.find((team) => String(team.espnId) === String(id)) || null;

  const battingEntries = [];
  for (const competitor of competition.competitors || []) {
    for (const line of competitor.linescores || []) {
      if (!line.isBatting) continue;
      battingEntries.push({ period: Number(line.period), line, espnTeam: competitor.team });
    }
  }
  battingEntries.sort((a, b) => a.period - b.period);

  const cards = data.matchcards || [];
  const innings = [];
  for (let index = 0; index < battingEntries.length; index += 1) {
    const { period, line, espnTeam } = battingEntries[index];
    const battingTeam = teamForEspnId(espnTeam?.id) || teamDocs.find((team) => teamNameMatches(team, espnTeam?.displayName)) || null;
    const bowlingTeam = battingTeam ? teamDocs.find((team) => team !== battingTeam) : null;

    const battingCard = cards.find((card) => card.headline === "Batting" && Number(card.inningsNumber) === period);
    const bowlingCard = cards.find((card) => card.headline === "Bowling" && Number(card.inningsNumber) === period);

    const fow = (line.fow || []).map((row) => ({
      wicket: Number(row.wicketNumber) || 0,
      runs: Number(row.runs) || 0,
      balls: oversToBalls(row.wicketOver),
      over: String(row.wicketOver ?? "0.0"),
      player: row.athlete?.id ? playerIndex.get(String(row.athlete.id))?._id : undefined,
      text: row.athlete?.displayName || "",
    }));

    innings.push({
      number: index,
      battingTeam: battingTeam?._id,
      bowlingTeam: bowlingTeam?._id,
      runs: Number(line.runs) || 0,
      wickets: Number(line.wickets) || 0,
      balls: oversToBalls(line.overs),
      extras: { wides: 0, noBalls: 0, byes: 0, legByes: 0, penalty: 0 },
      batting: battingRowsFromCard(battingCard, playerIndex),
      bowling: bowlingRowsFromCard(bowlingCard, playerIndex),
      fow,
      overs: [],
      partnerships: (line.partnerships || []).map((row) => ({
        playerA: undefined,
        playerB: undefined,
        runs: Number(row.runs) || 0,
        balls: oversToBalls(row.overs),
        unbroken: row.fowType !== "out",
      })),
      completed: index < battingEntries.length - 1 || state === "post",
      target: Number(line.target) || null,
    });
  }

  if (innings.length) {
    const currentIndex = battingEntries.findIndex((entry) => entry.line.isCurrent);
    match.innings = innings;
    match.currentInnings = currentIndex >= 0 ? currentIndex : innings.length - 1;
    match.target = innings[match.currentInnings]?.target || innings[1]?.target || null;
  }

  if (homeTeam) match.teamA = homeTeam._id;
  if (awayTeam) match.teamB = awayTeam._id;

  const lineupsFor = (teamDoc) => {
    const roster = rosters.find((row) => String(row.team?.id) === String(teamDoc?.espnId));
    const rows = [];
    for (const entry of roster?.roster || []) {
      const player = playerIndex.get(String(entry.athlete?.id));
      if (!player) continue;
      const position = `${entry.athlete?.position?.name || ""} ${entry.athlete?.position?.abbreviation || ""}`;
      rows.push({
        player: player._id,
        order: rows.length + 1,
        isCaptain: Boolean(entry.captain),
        isKeeper: /keeper|wk/i.test(position),
      });
    }
    return rows;
  };
  const lineupA = homeTeam ? lineupsFor(homeTeam) : [];
  const lineupB = awayTeam ? lineupsFor(awayTeam) : [];
  if (lineupA.length || lineupB.length) match.lineups = { A: lineupA, B: lineupB };

  if (competition.date) match.startTime = new Date(competition.date);

  const venue = data.gameInfo?.venue;
  if (venue?.fullName) match.venue = venue.fullName;
  if (venue?.address?.city) match.city = venue.address.city;

  const tossNote = (data.notes || []).find((note) => note.type === "toss")?.text;
  if (tossNote) {
    const winnerName = tossNote.split(",")[0].trim();
    const winnerSlot = teamNameMatches(awayTeam, winnerName.split(" ").slice(-1)[0]) ? "B" : "A";
    const decision = /field/i.test(tossNote) ? "bowl" : "bat";
    match.toss = {
      winner: winnerSlot === "A" ? homeTeam?._id : awayTeam?._id,
      winnerSlot,
      decision,
      text: `${winnerName} won the toss and chose to ${decision === "bat" ? "bat" : "field"}`,
    };
  }

  match.status = state === "post" ? "finished" : state === "in" ? "live" : "upcoming";

  if (state === "post") {
    match.result = {
      ...(match.result || {}),
      text: competition.status?.summary || statusType.shortDetail || "Match complete",
      noResult: /no result|abandoned/i.test(competition.status?.summary || ""),
    };
  } else if (state === "in") {
    match.result = {};
  }

  const featured = (competition.status?.featuredAthletes || [])[0];
  if (featured?.playerId && playerIndex.has(String(featured.playerId))) {
    match.playerOfMatch = playerIndex.get(String(featured.playerId))._id;
  }

  // While a match is live, pull the latest delivery so the "at the crease",
  // current over and commentary panels stay meaningful.
  if (state === "in" && match.innings?.length) {
    try {
      const first = await fetchJson(`${BASE}/${league}/playbyplay?event=${eventId}`);
      const pageCount = Number(first.commentary?.pageCount) || 1;
      const latestPage =
        pageCount > 1 ? await fetchJson(`${BASE}/${league}/playbyplay?event=${eventId}&page=${pageCount}`) : first;
      const items = latestPage.commentary?.items || [];
      const latest = items[items.length - 1];
      const current = match.innings[match.currentInnings];
      if (latest && current) {
        const playerId = (athleteId) => playerIndex.get(String(athleteId))?._id;
        current.striker = playerId(latest.batsman?.athlete?.id);
        current.nonStriker = playerId(latest.otherBatsman?.athlete?.id);
        current.bowler = playerId(latest.bowler?.athlete?.id);
        current.lastBowler = current.bowler;
        const overNumber = Number(latest.over?.number) || 1;
        current.overs = [
          {
            number: overNumber,
            runs: Number(latest.over?.runs) || 0,
            wickets: Number(latest.over?.wickets) || 0,
            conceded: Number(latest.over?.runs) || 0,
            completed: Boolean(latest.over?.complete),
            bowler: current.bowler,
            balls: items
              .filter((item) => Number(item.over?.number) === overNumber)
              .map((item) => {
                const text = String(item.shortText || "");
                const runs = Number(item.scoreValue) || 0;
                const label = item.dismissal?.dismissal
                  ? "W"
                  : /FOUR/i.test(text)
                    ? "4"
                    : /SIX/i.test(text)
                      ? "6"
                      : /wide|no ball/i.test(text)
                        ? "wd"
                        : String(runs);
                return {
                  over: overNumber,
                  ball: Number(item.over?.ball) || 0,
                  runs,
                  extraType: item.playType?.description || "",
                  isWicket: Boolean(item.dismissal?.dismissal),
                  label,
                  batsman: playerId(item.batsman?.athlete?.id),
                  bowler: playerId(item.bowler?.athlete?.id),
                  at: item.date ? new Date(item.date) : new Date(),
                };
              }),
          },
        ];
      }
    } catch {
      /* delivery feed is optional */
    }
  }

  match.sync = match.sync || {};
  match.sync.lastSyncAt = new Date();
  match.sync.lastError = "";
  await match.save();
  return match;
};

let running = false;

export const syncEnabledMatches = async () => {
  if (running) return { skipped: "already-running" };
  running = true;
  const summary = { checked: 0, synced: 0, failed: 0 };
  try {
    const matches = await Match.find({ "sync.enabled": true }).populate(MATCH_POPULATE);
    summary.checked = matches.length;
    for (const match of matches) {
      try {
        await syncMatch(match);
        summary.synced += 1;
        try {
          broadcastMatch(match);
        } catch {
          /* realtime is best-effort */
        }
      } catch (error) {
        summary.failed += 1;
        logger.warn(`Live sync failed for ${match._id}: ${error.message}`);
        await Match.updateOne({ _id: match._id }, { $set: { "sync.lastError": error.message } }).catch(() => {});
      }
    }
    if (summary.checked) {
      logger.info(`Live sync · ${summary.synced}/${summary.checked} matches updated`);
    }
    return summary;
  } finally {
    running = false;
  }
};

export const startLivescoreSync = ({ intervalMs = 60_000 } = {}) => {
  const sweep = () => {
    syncEnabledMatches().catch((error) => logger.warn("Live sync sweep failed:", error.message));
  };
  const bootTimer = setTimeout(sweep, 8_000);
  const timer = setInterval(sweep, intervalMs);
  bootTimer.unref?.();
  timer.unref?.();
  logger.info(`Live score sync armed · every ${Math.round(intervalMs / 1000)}s`);
  return () => {
    clearTimeout(bootTimer);
    clearInterval(timer);
  };
};

export default { syncMatch, syncEnabledMatches, startLivescoreSync };
