
/**
 * NFL Lineup and Injury Impact Analysis
 *
 * Combines ESPN depth charts and injury reports to construct
 * team lineups and estimate the impact of unavailable starters.
 *
 * Responsibilities:
 * - Identify starting players and backups.
 * - Match players with reported injuries.
 * - Estimate player availability based on injury status.
 * - Identify potential replacement starters.
 * - Calculate position-based injury impact.
 * - Reduce the influence of long-term absences.
 *
 * Injury impact values are heuristic estimates rather than
 * statistically fitted coefficients. Historical injury reports
 * are unavailable through the current ESPN data pipeline,
 * preventing historical validation of these values.
 */


// ============================================================
// POSITION VALUES AND MODEL CONFIGURATION
// ============================================================

// Estimated point-spread impact of losing a starting player
// at each position.
//
// Quarterbacks receive the largest weight because of their
// influence on offensive performance.
const VALUES = {
  // Offensive positions
  qb: 4.5, rb: 0.5, fb: 0.1,
  wr1: 0.9, wr2: 0.6, wr3: 0.35, te: 0.5,
  lt: 0.7, lg: 0.4, c: 0.5, rg: 0.4, rt: 0.5,

  // Defensive positions
  lde: 0.7, rde: 0.7, ldt: 0.5, rdt: 0.5,
  nt: 0.5, wlb: 0.4, mlb: 0.5, slb: 0.4,
  lcb: 0.7, rcb: 0.7, nb: 0.35, ss: 0.4, fs: 0.4,

  // Special teams: only kickers and punters are evaluated.
  pk: 0.4, p: 0.1,
};

// Maximum injury adjustment allowed for an individual team.
// Prevents numerous injuries from producing extreme predictions.
const MAX_TEAM_HARM = 10;


/**
 * Retrieves the estimated injury impact for a position.
 *
 * Uses predefined position values when available and
 * regular-expression fallbacks for alternative position
 * names used by different defensive formations.
 *
 * @param {string} slot - Depth-chart position identifier.
 * @returns {number} Estimated point-spread impact.
 */
function slotValue(slot) {
  // Use the predefined value when the position is recognized.
  if (slot in VALUES) return VALUES[slot];

  // Handle alternative linebacker position names.
  if (/^(l|r)?(o|i)?lb$/.test(slot)) return 0.4;

  // Handle defensive ends and remaining matching pass-rush slots.
  if (/de$|^(l|r)?olb$/.test(slot)) return 0.6;

  // Handle defensive tackles and nose tackles.
  if (/dt$|nt$/.test(slot)) return 0.5;

  // Handle alternative cornerback positions.
  if (/cb$/.test(slot)) return 0.6;

  // Handle alternative safety positions.
  if (/s$/.test(slot)) return 0.4;

  // Unknown positions receive no injury adjustment.
  return 0;
}


// ============================================================
// POSITION LABELS AND PLAYER NAME NORMALIZATION
// ============================================================

// Custom display labels for selected position identifiers.
const LABELS = { nb: "NB", pk: "K", p: "P" };


/**
 * Converts a position identifier into a display label.
 *
 * @param {string} slot - Position identifier.
 * @returns {string} Formatted position abbreviation.
 */
const label = (slot) => LABELS[slot] ?? slot.toUpperCase();


/**
 * Normalizes player names for consistent matching between
 * ESPN depth charts and injury reports.
 *
 * Removes capitalization differences, common name suffixes,
 * punctuation, spaces, and other non-alphabetic characters.
 *
 * Example:
 * "Patrick Mahomes II" becomes "patrickmahomes".
 *
 * @param {string} n - Original player name.
 * @returns {string} Normalized player name.
 */
const norm = (n) =>
  String(n)
    .toLowerCase()
    .replace(/\b(jr|sr|ii|iii|iv|v)\b\.?/g, "")
    .replace(/[^a-z]/g, "");


// ============================================================
// INJURY PROBABILITY AND RECENCY
// ============================================================

/**
 * Estimates the probability that a player will miss a game
 * based on their reported injury designation.
 *
 * These probabilities are heuristic assumptions rather
 * than empirically calibrated injury probabilities.
 *
 * @param {string} status - Reported player availability.
 * @returns {number} Estimated absence probability from 0 to 1.
 */
function outProb(status) {
  const s = String(status ?? "").toLowerCase();

  // Treat unavailable, suspended, and reserve-list players
  // as certain to miss the game.
  if (/\bout\b|injured reserve|\bir\b|pup|suspen|non-football/.test(s))
    return 1;

  // Doubtful players are highly unlikely to participate.
  if (s.includes("doubtful")) return 0.85;

  // Questionable players have an estimated 30% absence risk.
  if (s.includes("questionable")) return 0.3;

  // Day-to-day designations receive a smaller adjustment.
  if (s.includes("day")) return 0.15;

  // Unrecognized statuses receive no absence adjustment.
  return 0;
}


/**
 * Calculates a time-based multiplier for an injury's impact.
 *
 * Long-term absences may already be reflected in a team's
 * recent performance and Elo rating. Reducing their additional
 * impact helps limit double counting.
 *
 * @param {Object} inj - Player injury record.
 * @param {number} now - Reference timestamp in milliseconds.
 * @returns {number} Injury impact multiplier from 0.25 to 1.
 */
function recency(inj, now) {
  // Only reduce the impact of confirmed absences with
  // an available injury date.
  if (outProb(inj.status) < 1 || !inj.date) return 1;

  // Convert elapsed milliseconds into days.
  const ageDays = (now - inj.date) / 86400000;

  // Recent injuries retain their full estimated impact.
  if (ageDays <= 14) return 1;

  // Gradually reduce the impact over the following 28 days,
  // while retaining at least 25% of the original adjustment.
  return Math.max(0.25, 1 - ((ageDays - 14) / 28) * 0.75);
}


/**
 * Provides a numerical injury severity value for filtering
 * and prioritizing injury report entries.
 *
 * @param {string} status - Reported injury designation.
 * @returns {number} Estimated absence probability.
 */
const severity = (status) => outProb(status);


// ============================================================
// TEAM LINEUP CONSTRUCTION AND INJURY IMPACT
// ============================================================

/**
 * Constructs a team's starting lineup and injury summary.
 *
 * Matches depth-chart players with injury reports, identifies
 * potential replacement starters, and calculates the estimated
 * point-spread impact of unavailable starters.
 *
 * @param {Object|null} depth - Team depth chart.
 * @param {Array<Object>} injuries - Team injury records.
 * @param {number} now - Reference timestamp in milliseconds.
 * @returns {Object} Lineup, injury report, and estimated impact.
 */
function buildTeamLineup(depth, injuries, now = Date.now()) {

  // Index injury records by normalized player name for
  // efficient lookup when processing the depth chart.
  const injByName = new Map(
    (injuries ?? []).map((i) => [norm(i.name), i])
  );

  // Track individual injuries contributing to the adjustment.
  const items = [];

  // Accumulate the estimated point-spread impact.
  let total = 0;


  /**
   * Processes a group of depth-chart positions.
   *
   * Identifies starters, backups, injury information,
   * and potential replacements for unavailable players.
   *
   * @param {Array<Object>} slots - Depth-chart positions.
   * @param {Function} keep - Position filtering function.
   * @returns {Array<Object>} Processed lineup positions.
   */
  const group = (slots, keep) =>
    (slots ?? [])

      // Ignore excluded positions and empty player lists.
      .filter((s) => keep(s.slot) && s.players.length)

      .map((s) => {

        // Attach injury information to each player.
        const players = s.players.map((p) => {
          const inj = injByName.get(norm(p.name));

          return {
            name: p.name,
            status: inj?.status ?? null,
            detail: inj?.detail ?? null,
            _inj: inj
          };
        });

        // The first player in ESPN's depth chart is treated
        // as the listed starter.
        const starter = players[0];

        // Estimate the probability that the starter is absent.
        const out = starter._inj
          ? outProb(starter._inj.status)
          : 0;

        // If the starter is doubtful or unavailable, select
        // the first backup below the 85% absence threshold.
        const expected = out >= 0.85
          ? players.slice(1).find(
              (p) => !p._inj || outProb(p._inj.status) < 0.85
            ) ?? null
          : null;

        // Estimate injury impact using position importance,
        // absence probability, and injury recency.
        const harm = slotValue(s.slot) * out *
          (starter._inj ? recency(starter._inj, now) : 1);

        // Exclude negligible adjustments of 0.05 points or less.
        if (harm > 0.05) {
          total += harm;

          items.push({
            name: starter.name,
            slot: label(s.slot),
            status: starter.status,
            harm: Math.round(harm * 10) / 10
          });
        }

        // Remove internal injury metadata before returning
        // player information to the application.
        const strip = ({ name, status, detail }) => ({
          name,
          status,
          detail
        });

        return {
          slot: s.slot,
          label: label(s.slot),
          starter: strip(starter),

          // Replacement starter, if one was identified.
          expected: expected ? strip(expected) : null,

          // Include up to two backups for each position.
          backups: players.slice(1, 3).map(strip),
        };
      });


  // ==========================================================
  // ORGANIZE LINEUP BY UNIT
  // ==========================================================

  const lineup = {
    offense: group(depth?.offense, () => true),
    defense: group(depth?.defense, () => true),

    // Restrict special teams analysis to kickers and punters.
    special: group(
      depth?.special,
      (s) => s === "pk" || s === "p"
    ),
  };


  // ==========================================================
  // BUILD AND PRIORITIZE INJURY REPORT
  // ==========================================================

  // Create a set containing the normalized names of listed
  // starters and their displayed backups.
  const starters = new Set(
    [...lineup.offense, ...lineup.defense, ...lineup.special]
      .flatMap((s) => [
        s.starter.name,
        ...s.backups.map((b) => b.name)
      ])
      .map(norm)
  );

  const report = (injuries ?? [])

    // Include only statuses with a nonzero absence probability.
    .filter((i) => severity(i.status) > 0)

    // Extract injury details required by the application.
    .map((i) => ({
      name: i.name,
      pos: i.pos,
      status: i.status,
      detail: i.detail,
      returnDate: i.returnDate,
      comment: i.comment,

      // Identify players included in the displayed lineup.
      inLineup: starters.has(norm(i.name)),
    }))

    // Prioritize lineup players, then sort by injury severity.
    .sort(
      (a, b) =>
        Number(b.inLineup) - Number(a.inLineup) ||
        severity(b.status) - severity(a.status)
    );


  // ==========================================================
  // FINAL INJURY IMPACT SUMMARY
  // ==========================================================

  // Rank individual injuries by estimated point impact.
  items.sort((a, b) => b.harm - a.harm);

  return {
    ...lineup,

    // Limit the displayed injury report to 20 players.
    injuries: report.slice(0, 20),

    impact: {
      // Cap the total adjustment and round to one decimal.
      points: Math.round(
        Math.min(total, MAX_TEAM_HARM) * 10
      ) / 10,

      // Display the five largest individual injury impacts.
      items: items.slice(0, 5)
    },
  };
}


// ============================================================
// MODULE EXPORTS
// ============================================================

// Expose lineup construction and injury probability functions
// for use by the backend and automated testing suite.
module.exports = { buildTeamLineup, outProb };
