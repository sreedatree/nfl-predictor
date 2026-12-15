
/**
 * NFL Data Collection and Processing
 *
 * Retrieves NFL data from ESPN's public API and converts
 * it into structured records for the prediction model.
 *
 * Responsibilities:
 * - Retrieve team information and game schedules.
 * - Collect historical box scores and betting lines.
 * - Retrieve injury reports and team depth charts.
 * - Normalize and validate incoming API data.
 * - Cache responses to reduce unnecessary API requests.
 */


// ============================================================
// API CONFIGURATION AND CACHING
// ============================================================

// Base URL for ESPN's public NFL API.
const BASE = "https://site.api.espn.com/apis/site/v2/sports/football/nfl";

// Default cache lifetime: 10 minutes, expressed in milliseconds.
const TTL_MS = 10 * 60 * 1000;

// Stores previously retrieved API responses.
// Structure: URL -> { timestamp, response data }
const cache = new Map();

// Tracks requests that are currently being processed.
// Prevents duplicate requests to the same URL.
const inflight = new Map();


/**
 * Retrieves JSON data from an ESPN API endpoint.
 *
 * Uses cached data when available, retries failed requests,
 * and falls back to expired cached data when necessary.
 *
 * @param {string} url - API endpoint to retrieve.
 * @param {number} ttl - Cache lifetime in milliseconds.
 * @returns {Promise<Object>} Parsed JSON response.
 */
async function getJson(url, ttl = TTL_MS) {
  const hit = cache.get(url);

  // Return cached data if it has not expired.
  if (hit && Date.now() - hit.at < ttl) return hit.data;

  // Reuse an existing request if the same URL is being fetched.
  if (inflight.has(url)) return inflight.get(url);

  const p = (async () => {
    let lastErr;

    // Attempt the request up to three times.
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        // Cancel the request if it takes longer than 15 seconds.
        const res = await fetch(url, {
          signal: AbortSignal.timeout(15000)
        });

        // Treat unsuccessful HTTP responses as errors.
        if (!res.ok) throw new Error(`ESPN ${res.status} for ${url}`);

        const data = await res.json();

        // Cache the response with its retrieval timestamp.
        cache.set(url, { at: Date.now(), data });

        return data;

      } catch (err) {
        lastErr = err;

        // Increase the waiting period after each failed attempt.
        await new Promise((r) =>
          setTimeout(r, 300 * (attempt + 1))
        );
      }
    }

    // Serve expired cached data instead of failing completely.
    if (hit) return hit.data;

    throw lastErr;

  // Remove the request from the active request tracker.
  })().finally(() => inflight.delete(url));

  inflight.set(url, p);

  return p;
}


/**
 * Executes asynchronous tasks with a concurrency limit.
 *
 * Restricts the number of simultaneous requests to avoid
 * overwhelming ESPN's API while maintaining efficiency.
 *
 * @param {Array} items - Items to process.
 * @param {number} limit - Maximum number of concurrent workers.
 * @param {Function} fn - Asynchronous processing function.
 * @returns {Promise<Array>} Results in their original input order.
 */
async function pool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;

  // Create a limited number of asynchronous workers.
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (next < items.length) {
        const i = next++;

        // Store each result at its original index.
        results[i] = await fn(items[i], i);
      }
    }
  );

  // Wait until all workers finish processing their tasks.
  await Promise.all(workers);

  return results;
}


// ============================================================
// TEAM INFORMATION AND GAME SCHEDULES
// ============================================================

/**
 * Retrieves and normalizes NFL team information.
 *
 * Team metadata is cached for 24 hours because it changes
 * less frequently than scores, injuries, or betting lines.
 *
 * @returns {Promise<Array<Object>>} Normalized team records.
 */
async function getTeams() {
  const data = await getJson(
    `${BASE}/teams?limit=40`,
    24 * 60 * 60 * 1000
  );

  // Extract team objects from ESPN's nested response.
  const list = data.sports[0].leagues[0].teams.map((t) => t.team);

  return list.map((t) => ({
    id: String(t.id),
    abbr: t.abbreviation,
    name: t.displayName,
    short: t.shortDisplayName,
    color: t.color ? `#${t.color}` : "#555555",
    logo: t.logos?.[0]?.href ?? null,
  }));
}


/**
 * Converts an ESPN schedule event into a standardized game record.
 *
 * Extracts the participating teams, game date, season,
 * completion status, location type, and final scores.
 *
 * @param {Object} ev - Raw ESPN schedule event.
 * @returns {Object|null} Normalized game record or null.
 */
function parseEvent(ev) {
  const comp = ev.competitions?.[0];

  // Ignore events without valid competition information.
  if (!comp) return null;

  const home = comp.competitors.find((c) => c.homeAway === "home");
  const away = comp.competitors.find((c) => c.homeAway === "away");

  // Both participating teams are required.
  if (!home || !away) return null;

  const completed = !!comp.status?.type?.completed;

  // Support multiple score formats returned by ESPN.
  const score = (c) => (
    c.score?.value ?? Number(c.score?.displayValue ?? NaN)
  );

  return {
    id: String(ev.id),

    // Convert the date into a numeric timestamp for comparisons.
    date: new Date(ev.date).getTime(),

    season: ev.season?.year,
    seasonType: Number(ev.seasonType?.id ?? ev.seasonType?.type ?? 2),
    week: ev.week?.number ?? null,
    neutral: !!comp.neutralSite,
    completed,
    homeId: String(home.id),
    awayId: String(away.id),

    // Upcoming games do not have final scores.
    homeScore: completed ? score(home) : null,
    awayScore: completed ? score(away) : null,
  };
}


/**
 * Retrieves a team's schedule for a specific season.
 *
 * @param {string} teamId - ESPN team identifier.
 * @param {number} season - NFL season year.
 * @param {number} seasonType - Regular season or postseason.
 * @returns {Promise<Array<Object>>} Normalized game records.
 */
async function getTeamSchedule(teamId, season, seasonType) {
  const url = `${BASE}/teams/${teamId}/schedule?season=${season}&seasontype=${seasonType}`;

  try {
    const data = await getJson(url);

    // Normalize events and remove invalid game records.
    return (data.events ?? []).map(parseEvent).filter(Boolean);

  } catch {
    // A missing schedule should not crash the entire application.
    return [];
  }
}


/**
 * Retrieves all regular-season and postseason games for
 * the supplied teams and seasons.
 *
 * Removes duplicate games and sorts them chronologically
 * for historical Elo calculations and backtesting.
 *
 * @param {Array<Object>} teams - NFL team records.
 * @param {Array<number>} seasons - Season years to retrieve.
 * @returns {Promise<Array<Object>>} Unique, chronological games.
 */
async function getGames(teams, seasons) {
  const jobs = [];

  // Create requests for every team and season combination.
  // ESPN season type 2 = regular season.
  // ESPN season type 3 = postseason.
  for (const t of teams)
    for (const s of seasons)
      for (const type of [2, 3])
        jobs.push([t.id, s, type]);

  // Retrieve schedules with at most eight concurrent workers.
  const lists = await pool(
    jobs,
    8,
    ([id, s, type]) => getTeamSchedule(id, s, type)
  );

  const byId = new Map();

  // Each game appears in both participating teams' schedules.
  // Use the event ID to prevent duplicate game records.
  for (const g of lists.flat())
    if (!byId.has(g.id)) byId.set(g.id, g);

  // Chronological ordering is important for accurate backtesting.
  return [...byId.values()].sort((a, b) => a.date - b.date);
}


// ============================================================
// HISTORICAL GAME DATA AND PERSISTENT CACHING
// ============================================================

// Node.js modules used for local file storage.
const fs = require("fs");
const path = require("path");

// Historical game data is stored locally to avoid repeatedly
// retrieving completed game statistics from ESPN.
const BOX_FILE = path.join(__dirname, "..", ".cache", "gamedata.json");

// Structure: eventId -> { box: team statistics, odds: betting data }
let boxStore = null;


/**
 * Loads previously cached historical game data from disk.
 *
 * Initializes an empty cache if the file is unavailable
 * or cannot be parsed.
 *
 * @returns {Object} Historical game data cache.
 */
function loadBoxStore() {
  if (boxStore) return boxStore;

  try {
    boxStore = JSON.parse(fs.readFileSync(BOX_FILE, "utf8"));
  } catch {
    boxStore = {};
  }

  return boxStore;
}


/**
 * Saves historical game data to the local cache file.
 *
 * Cache-writing failures are logged without stopping the app.
 */
function saveBoxStore() {
  try {
    // Create the cache directory if it does not already exist.
    fs.mkdirSync(path.dirname(BOX_FILE), { recursive: true });

    fs.writeFileSync(BOX_FILE, JSON.stringify(boxStore));

  } catch (err) {
    console.warn("Could not write box score cache:", err.message);
  }
}


/**
 * Extracts two numerical values from a formatted statistic.
 *
 * Used for statistics such as third-down conversions
 * and sacks with yards lost.
 *
 * Example: "5-12" becomes [5, 12].
 *
 * @param {string} s - Formatted statistic.
 * @returns {number[]} Parsed numerical pair.
 */
const pair = (s) => {
  const m = /^(\d+)\D+(\d+)$/.exec(s ?? "");

  return m ? [Number(m[1]), Number(m[2])] : [0, 0];
};


/**
 * Converts raw ESPN box-score statistics into numeric values
 * that can be used by the prediction model.
 *
 * @param {Object} t - Raw team box-score information.
 * @returns {Object} Normalized team performance statistics.
 */
function parseTeamBox(t) {
  // ESPN may repeat certain statistic names.
  // Preserve the first occurrence to avoid overwriting values.
  const m = new Map();

  for (const s of t.statistics ?? [])
    if (!m.has(s.name)) m.set(s.name, s.displayValue);

  // Remove thousands separators and convert strings to numbers.
  // Missing or invalid values default to zero.
  const num = (k) =>
    Number(String(m.get(k) ?? "").replace(/,/g, "")) || 0;

  // Separate possession time into minutes and seconds.
  const [mm, ss] = String(m.get("possessionTime") ?? "0:0")
    .split(":")
    .map(Number);

  // Separate successful third-down conversions from attempts.
  const [thirdConv, thirdAtt] = pair(m.get("thirdDownEff"));

  return {
    yards: num("totalYards"),
    passYards: num("netPassingYards"),
    rushYards: num("rushingYards"),
    plays: num("totalOffensivePlays"),
    ypp: num("yardsPerPlay"),

    // Store possession time in seconds for easier calculations.
    possSec: (mm || 0) * 60 + (ss || 0),

    turnovers: num("turnovers"),

    // Interceptions thrown by this team's offense.
    ints: num("interceptions"),

    sacksTaken: pair(m.get("sacksYardsLost"))[0],
    thirdConv,
    thirdAtt,
    firstDowns: num("firstDowns"),
  };
}


/**
 * Normalizes ESPN betting market information.
 *
 * ESPN expresses the spread from the home team's perspective:
 * a negative spread indicates that the home team is favored.
 *
 * @param {Object} p - Raw ESPN betting market data.
 * @returns {Object|null} Normalized odds or null if unavailable.
 */
function parseOdds(p) {
  if (!p) return null;

  // Convert valid numeric values while preserving missing data.
  const n = (v) => (
    v == null || v === "" || !Number.isFinite(Number(v))
      ? null
      : Number(v)
  );

  const spread = n(p.spread);

  // A valid spread is required to create a market record.
  if (spread == null) return null;

  return {
    provider: p.provider?.name ?? null,
    spread,
    total: n(p.overUnder),
    homeML: n(p.homeTeamOdds?.moneyLine),
    awayML: n(p.awayTeamOdds?.moneyLine),
    details: p.details ?? null,
  };
}


/**
 * Retrieves detailed statistics and betting information
 * for an individual NFL game.
 *
 * @param {string} eventId - ESPN game identifier.
 * @param {number} ttl - Cache lifetime in milliseconds.
 * @returns {Promise<Object>} Box-score and betting data.
 */
async function fetchGameData(eventId, ttl = 1000) {
  const data = await getJson(
    `${BASE}/summary?event=${eventId}`,
    ttl
  );

  let box = null;
  const teams = data.boxscore?.teams ?? [];

  // A complete box score requires statistics for both teams.
  if (teams.length === 2) {
    box = {};

    for (const t of teams)
      box[String(t.team.id)] = parseTeamBox(t);

    // Treat box scores containing no yardage as missing data.
    if (Object.values(box).every((s) => s.yards === 0))
      box = null;
  }

  return {
    box,
    odds: parseOdds(data.pickcenter?.[0])
  };
}


/**
 * Enriches game records with historical box scores and odds.
 *
 * Previously cached games are reused. Missing game data is
 * retrieved concurrently and saved to disk.
 *
 * @param {Array<Object>} games - Existing game records.
 * @param {number} minSeason - Earliest season to fetch.
 * @returns {Promise<Array<Object>>} Enriched game records.
 */
async function attachGameData(games, minSeason) {
  const store = loadBoxStore();

  // Only retrieve completed games that are not already cached.
  const todo = games.filter(
    (g) => g.completed &&
           g.season >= minSeason &&
           !(g.id in store)
  );

  if (todo.length)
    console.log(`Fetching ${todo.length} box scores and lines...`);

  let done = 0;

  await pool(todo, 8, async (g) => {
    try {
      store[g.id] = await fetchGameData(g.id);
    } catch {
      // Leave failed requests uncached so they can be retried.
      return;
    }

    // Periodically save progress during large data downloads.
    if (++done % 100 === 0) saveBoxStore();
  });

  // Save any remaining retrieved game data.
  if (todo.length) saveBoxStore();

  // Attach cached statistics and odds to each game record.
  for (const g of games) {
    g.box = store[g.id]?.box ?? null;
    g.odds = store[g.id]?.odds ?? null;
  }

  return games;
}


/**
 * Retrieves current betting odds for an upcoming game.
 *
 * Uses a five-minute cache because betting lines can change.
 *
 * @param {string} eventId - ESPN game identifier.
 * @returns {Promise<Object|null>} Current market odds.
 */
async function getEventOdds(eventId) {
  try {
    return (await fetchGameData(eventId, 5 * 60 * 1000)).odds;
  } catch {
    return null;
  }
}


// ============================================================
// PLAYER INJURIES AND TEAM DEPTH CHARTS
// ============================================================

/**
 * Retrieves the league-wide NFL injury report.
 *
 * Groups injury records by team ID so they can be used
 * to estimate the impact of unavailable players.
 *
 * @returns {Promise<Map>} Team IDs mapped to injury records.
 */
async function getInjuries() {
  const data = await getJson(
    `${BASE}/injuries`,
    10 * 60 * 1000
  );

  const byTeam = new Map();

  for (const t of data.injuries ?? []) {
    byTeam.set(
      String(t.id),

      (t.injuries ?? [])

        // Ignore records without an identifiable player.
        .filter((i) => i.athlete?.displayName)

        // Extract only the information needed by the application.
        .map((i) => ({
          name: i.athlete.displayName,
          pos: i.athlete.position?.abbreviation ?? "",
          status: i.status ?? "",
          detail: i.details?.detail ?? i.details?.type ?? "",
          returnDate: i.details?.returnDate ?? null,
          comment: i.shortComment ?? "",
          date: i.date ? new Date(i.date).getTime() : null,
        }))
    );
  }

  return byTeam;
}


/**
 * Retrieves a team's depth chart.
 *
 * Organizes players into offensive, defensive, and special
 * teams positions while preserving ESPN's player ordering.
 *
 * @param {string} teamId - ESPN team identifier.
 * @returns {Promise<Object|null>} Organized team depth chart.
 */
async function getDepthChart(teamId) {
  const url = `https://site.web.api.espn.com/apis/site/v2/sports/football/nfl/teams/${teamId}/depthcharts`;

  try {
    const data = await getJson(url, 30 * 60 * 1000);

    const out = {
      offense: [],
      defense: [],
      special: []
    };

    for (const f of data.depthchart ?? []) {
      const slots = Object.keys(f.positions ?? {});

      // Identify the formation using characteristic positions.
      // QB indicates offense; PK indicates special teams.
      const group = slots.includes("qb")
        ? "offense"
        : slots.includes("pk")
          ? "special"
          : "defense";

      // Preserve the player order within each position.
      out[group] = slots.map((slot) => ({
        slot,
        players: (f.positions[slot].athletes ?? []).map((a) => ({
          id: String(a.id),
          name: a.displayName
        })),
      }));
    }

    return out;

  } catch {
    // Allow the application to continue without depth-chart data.
    return null;
  }
}


// ============================================================
// SCOREBOARD AND WEEKLY GAME INFORMATION
// ============================================================

/**
 * Retrieves scoreboard information for a selected NFL week.
 *
 * Query parameters are added only when corresponding
 * filter values are provided.
 *
 * @param {number} season - NFL season year.
 * @param {number} seasonType - Regular season or postseason.
 * @param {number} week - NFL week number.
 * @returns {Promise<Object>} ESPN scoreboard response.
 */
async function getScoreboard(season, seasonType, week) {
  const q = new URLSearchParams();

  if (season) q.set("dates", String(season));
  if (seasonType) q.set("seasontype", String(seasonType));
  if (week) q.set("week", String(week));

  // Use a short cache lifetime for frequently updated scores.
  return getJson(`${BASE}/scoreboard?${q}`, 60 * 1000);
}


// ============================================================
// MODULE EXPORTS
// ============================================================

// Expose functions required by the backend, prediction
// pipeline, and automated testing suite.
module.exports = {
  getTeams,
  getGames,
  getScoreboard,
  attachGameData,
  getEventOdds,
  getInjuries,
  getDepthChart,
  pool,
  parseOdds,
  parseTeamBox
};
