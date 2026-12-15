/**
 * NFL Predictor Backend Server
 *
 * Express-based web server that connects NFL data collection,
 * statistical predictions, injury analysis, and the frontend.
 *
 * Responsibilities:
 * - Serve frontend application files.
 * - Initialize and cache the prediction model.
 * - Retrieve historical and current NFL data.
 * - Generate predictions for upcoming games.
 * - Retrieve historical predictions for completed games.
 * - Calculate weekly and historical prediction accuracy.
 * - Provide structured data through a REST API endpoint.
 */


// ============================================================
// DEPENDENCIES
// ============================================================

// Node.js utility for constructing platform-independent paths.
const path = require("path");

// Web framework used to create the server and API endpoints.
const express = require("express");

// ESPN API integration and data processing.
const espn = require("./src/espn");

// Elo-based statistical prediction model.
const { Model } = require("./src/model");

// Starting lineup construction and injury impact analysis.
const { buildTeamLineup } = require("./src/lineup");


// ============================================================
// SERVER CONFIGURATION
// ============================================================

// Use the environment's assigned port when deployed.
// Default to port 3000 during local development.
const PORT = process.env.PORT || 3000;

// Include the current season and two previous seasons
// when constructing the historical prediction model.
const SEASONS_BACK = 2;

// Model cache lifetime: 10 minutes in milliseconds.
const MODEL_TTL_MS = 10 * 60 * 1000;

// Initialize the Express application.
const app = express();

// Serve HTML, CSS, and JavaScript files from the public directory.
app.use(express.static(path.join(__dirname, "public")));


// ============================================================
// MODEL INITIALIZATION AND CACHING
// ============================================================

// Stores the initialized prediction model and its associated data.
// Structure: { at, season, teams, games, model }
let modelCache = null;

// Tracks an ongoing model initialization.
// Prevents simultaneous requests from rebuilding the same model.
let modelBuilding = null;


/**
 * Determines the current NFL season using ESPN's scoreboard.
 *
 * Falls back to the current calendar year if ESPN does not
 * provide season information.
 *
 * @returns {Promise<Object>} Current season and scoreboard data.
 */
async function currentSeasonFromScoreboard() {
  const sb = await espn.getScoreboard();

  return {
    season: sb.leagues?.[0]?.season?.year ??
      new Date().getFullYear(),
    sb
  };
}

/**
 * Retrieves the cached prediction model or constructs a new one.
 *
 * Historical schedules, team statistics, and betting lines
 * are collected before initializing the Elo-based model.
 *
 * Concurrent requests share the same initialization promise
 * to avoid redundant API requests and model calculations.
 *
 * @returns {Promise<Object>} Model and associated NFL data.
 */
async function getModel() {

  // Reuse the existing model if its cache has not expired.
  if (modelCache && Date.now() - modelCache.at < MODEL_TTL_MS)
    return modelCache;

  // Only begin initialization if another build is not in progress.
  if (!modelBuilding) {
    modelBuilding = (async () => {

      // Retrieve team information and the current season concurrently.
      const [teams, { season }] = await Promise.all([
        espn.getTeams(),
        currentSeasonFromScoreboard()
      ]);

      // Generate the list of historical seasons to include.
      const seasons = Array.from(
        { length: SEASONS_BACK + 1 },
        (_, i) => season - SEASONS_BACK + i
      );

      // Retrieve unique games in chronological order.
      const games = await espn.getGames(teams, seasons);

      // Attach box scores and historical betting lines for
      // the current and previous seasons.
      // Older games primarily establish historical Elo ratings.
      await espn.attachGameData(games, season - 1);

      // Initialize the model using historical game results.
      const model = new Model(games, teams);

      // Store the model, source data, and initialization timestamp.
      modelCache = {
        at: Date.now(),
        season,
        teams,
        games,
        model
      };

      return modelCache;

    })().finally(() => {

      // Clear the active build tracker whether initialization
      // succeeds or fails, allowing future rebuild attempts.
      modelBuilding = null;
    });
  }

  // Share the ongoing initialization with concurrent requests.
  return modelBuilding;
}


// ============================================================
// DATA PROCESSING HELPERS
// ============================================================

/**
 * Converts a query parameter into an integer.
 *
 * Invalid values return undefined so the API can use
 * its default season or week settings.
 *
 * @param {*} v - Value to convert.
 * @returns {number|undefined} Parsed integer or undefined.
 */
const toInt = (v) => {
  const n = parseInt(v, 10);

  return Number.isFinite(n) ? n : undefined;
};


/**
 * Constructs a complete game record for the frontend.
 *
 * Prediction behavior depends on the game's current status:
 * - Upcoming: include current odds and injury adjustments.
 * - Completed: reuse the historical pre-game prediction
 *   when available.
 * - Other: generate a prediction from the current model state.
 *
 * @param {Object} ev - Raw ESPN scoreboard event.
 * @param {Object} ctx - Initialized model and associated data.
 * @param {number} season - Selected NFL season.
 * @param {Map} injuries - Injury reports indexed by team ID.
 * @returns {Promise<Object>} Structured game and prediction data.
 */
async function buildGame(ev, ctx, season, injuries) {

  // Extract competition information and participating teams.
  const comp = ev.competitions[0];

  const home = comp.competitors.find(
    (c) => c.homeAway === "home"
  );

  const away = comp.competitors.find(
    (c) => c.homeAway === "away"
  );

  // ESPN game states:
  // pre  = upcoming game
  // in   = game in progress
  // post = completed game
  const state = ev.status?.type?.state ?? "pre";

  // Normalize team identifiers and game information.
  const homeId = String(home.id);
  const awayId = String(away.id);
  const date = new Date(ev.date).getTime();
  const neutral = !!comp.neutralSite;

  const completed = state === "post";

  // Upcoming games do not have actual scores.
  const score = (c) =>
    (state === "pre" ? null : Number(c.score));

  const homeScore = score(home);
  const awayScore = score(away);

  let prediction;
  let lineup = null;


  // ==========================================================
  // COMPLETED GAME PREDICTIONS
  // ==========================================================

  if (completed && ctx.model.pre.get(String(ev.id))) {

    // Reuse the prediction generated before the game's result
    // was applied to the historical model.
    // This avoids using the final result to generate the pick.
    prediction = ctx.model.pre.get(String(ev.id));


  // ==========================================================
  // UPCOMING GAME PREDICTIONS
  // ==========================================================

  } else if (state === "pre") {

    // Retrieve current market odds and both teams' depth
    // charts concurrently to reduce response time.
    const [odds, homeDepth, awayDepth] = await Promise.all([
      espn.getEventOdds(String(ev.id)),
      espn.getDepthChart(homeId),
      espn.getDepthChart(awayId)
    ]);

    // Construct lineups and estimate the impact of injuries.
    const hl = buildTeamLineup(
      homeDepth,
      injuries.get(homeId)
    );

    const al = buildTeamLineup(
      awayDepth,
      injuries.get(awayId)
    );

    lineup = {
      home: hl,
      away: al
    };

    // Retrieve a team's abbreviation for display.
    const ab = (id) => ctx.teamsById.get(id)?.abbr ?? id;

    // Format the two largest individual injury impacts
    // into a readable description.
    const who = (l) =>
      l.impact.items
        .slice(0, 2)
        .map((i) => `${i.name} (${i.slot}, ${i.status})`)
        .join(", ");

    // Build a summary of each team's injury adjustments.
    const parts = [];

    if (hl.impact.points > 0)
      parts.push(
        `${ab(homeId)} -${hl.impact.points}: ${who(hl)}`
      );

    if (al.impact.points > 0)
      parts.push(
        `${ab(awayId)} -${al.impact.points}: ${who(al)}`
      );

    // Generate a prediction using historical performance,
    // current betting odds, and estimated injury impact.
    prediction = ctx.model.predict({
      homeId,
      awayId,
      season,
      date,
      neutral,
      odds,

      injuries: {
        homeHarm: hl.impact.points,
        awayHarm: al.impact.points,
        detail: parts.join("; ")
      },
    });


  // ==========================================================
  // FALLBACK PREDICTIONS
  // ==========================================================

  } else {

    // Generate a prediction from the current model state
    // for live games or completed games without a stored pick.
    // This is not necessarily a historical pre-game prediction.
    prediction = ctx.model.predict({
      homeId,
      awayId,
      season,
      date,
      neutral
    });
  }


  // ==========================================================
  // PREDICTION EVALUATION
  // ==========================================================

  // Leave correctness undefined as a result until a game
  // is completed with a clear winner.
  let correct = null;

  if (completed && homeScore !== awayScore) {

    // Compare the predicted winner with the actual winner.
    correct = prediction.winnerId ===
      (homeScore > awayScore ? homeId : awayId);
  }

  // Combine team metadata, actual scores, and season statistics.
  const side = (c, id, pts) => ({
    team: ctx.teamsById.get(id),
    score: pts,
    stats: ctx.model.teamStats(id, season),
  });


  // ==========================================================
  // STRUCTURED GAME RESPONSE
  // ==========================================================

  return {
    id: String(ev.id),
    date: ev.date,
    name: ev.shortName,
    venue: comp.venue?.fullName ?? null,
    neutral,

    status: {
      state,
      detail: ev.status?.type?.shortDetail ?? ""
    },

    home: side(home, homeId, homeScore),
    away: side(away, awayId, awayScore),

    prediction,
    lineup,
    correct,
  };
}


// ============================================================
// REST API ENDPOINT
// ============================================================

/**
 * GET /api/predictions
 *
 * Returns NFL predictions for a selected season, season type,
 * and week, together with weekly and historical accuracy.
 *
 * Optional query parameters:
 * - season: NFL season year.
 * - seasonType: Regular season or postseason identifier.
 * - week: NFL week number.
 *
 * Example:
 * /api/predictions?season=2026&seasonType=2&week=10
 */
app.get("/api/predictions", async (req, res) => {
  try {

    // Retrieve the initialized or cached prediction model.
    const ctx = await getModel();

    // Index teams by ID for efficient metadata lookup.
    ctx.teamsById = new Map(
      ctx.teams.map((t) => [t.id, t])
    );

    // Retrieve the current scoreboard for default selections.
    const { sb } = await currentSeasonFromScoreboard();

    // Use requested query parameters when valid.
    // Otherwise, fall back to current season and week values.
    const season = toInt(req.query.season) ?? ctx.season;

    const seasonType =
      toInt(req.query.seasonType) ?? sb.season?.type ?? 2;

    const week =
      toInt(req.query.week) ?? sb.week?.number ?? 1;

    // Retrieve the scoreboard for the selected NFL week.
    const board = await espn.getScoreboard(
      season,
      seasonType,
      week
    );

    // Only process events containing two competitors.
    const events = (board.events ?? []).filter(
      (e) => e.competitions?.[0]?.competitors?.length === 2
    );

    // Retrieve the league-wide injury report once.
    // If unavailable, continue without injury adjustments.
    const injuries = await espn.getInjuries().catch((err) => {
      console.warn("Injury report unavailable:", err.message);

      return new Map();
    });

    // Process games concurrently with a maximum of six workers.
    const built = await espn.pool(
      events,
      6,
      (e) => buildGame(e, ctx, season, injuries)
    );

    // Sort games chronologically for frontend display.
    const games = built.sort(
      (a, b) => new Date(a.date) - new Date(b.date)
    );

    // Include only completed, non-tied games when calculating
    // the weekly prediction record.
    const decided = games.filter((g) => g.correct !== null);


    // ========================================================
    // API RESPONSE
    // ========================================================

    res.json({
      season,
      seasonType,
      week: board.week?.number ?? week,
      defaultWeek: sb.week?.number ?? null,

      // Complete game records for the selected week.
      games,

      // Prediction performance for the selected week.
      weekRecord: {
        correct: decided.filter((g) => g.correct).length,
        decided: decided.length
      },

      // Historical backtesting results across available seasons.
      accuracy: ctx.model.accuracy(ctx.games),

      // Timestamp of the most recent model initialization.
      updatedAt: new Date(ctx.at).toISOString(),
    });

  } catch (err) {

    // Log detailed errors on the server while returning
    // a readable error message to the frontend.
    console.error(err);

    res.status(502).json({
      error: "Could not load NFL data. Please try again shortly."
    });
  }
});


// ============================================================
// SERVER STARTUP
// ============================================================

// Start listening for incoming HTTP requests.
app.listen(PORT, () => {
  console.log(`NFL predictor running at http://localhost:${PORT}`);

  // Initialize the prediction model immediately at startup
  // rather than waiting for the first API request.
  getModel().then(
    (c) => console.log(
      `Model ready: ${c.games.length} games loaded`
    ),

    // Log initialization failures without stopping the server.
    (e) => console.error(
      "Initial model build failed:",
      e.message
    )
  );
});
