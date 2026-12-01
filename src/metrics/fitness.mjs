// Running Fitness abilities, race predictor, VO2max fallback, Training Effect,
// Training Focus, Effort Accuracy. All est. unless stated.
import { clamp, round } from "./util.mjs";

// Daniels & Gilbert: oxygen cost of running at v (m/min) and %VO2max sustainable for t minutes.
export const vo2Cost = (v) => -4.60 + 0.182258 * v + 0.000104 * v * v;
export const pctMax = (t) => 0.8 + 0.1894393 * Math.exp(-0.012778 * t) + 0.2989558 * Math.exp(-0.1932605 * t);

// VDOT-equivalent of holding `mps` for `minutes`.
export const vdotFor = (mps, minutes) => (mps > 0 ? vo2Cost(mps * 60) / pctMax(minutes) : null);

// Race time (seconds) for distance (m) at a given VDOT (bisection).
export function raceTime(vdot, meters) {
  if (!vdot) return null;
  let lo = 60, hi = 60 * 60 * 10;
  for (let i = 0; i < 60; i++) {
    const t = (lo + hi) / 2, v = meters / (t / 60);
    if (vo2Cost(v) / pctMax(t / 60) > vdot) lo = t; else hi = t;
  }
  return Math.round((lo + hi) / 2);
}

// COROS Running Fitness <-> marathon time (Training Hub reference table; male / female anchors).
// Verified against two COROS screenshots: 2:33:34 predicted marathon -> 96.4 (table: 96.3) and
// 2:47:31 -> 94.4 (table: 94.4). Interpolated linearly in time between anchors, extrapolated
// below 60 with the last slope, clamped to 40-100.
export const RF_TABLE = {
  male: [[120, 100], [165, 95], [210, 85], [240, 75], [360, 60]],
  female: [[134, 100], [185, 95], [230, 85], [260, 75], [380, 60]],
};
export function rfFromMarathonMinutes(mins, sex = "male") {
  if (!mins) return null;
  const A = RF_TABLE[sex] || RF_TABLE.male;
  if (mins <= A[0][0]) return 100;
  for (let i = 1; i < A.length; i++) if (mins <= A[i][0]) {
    const [t1, s1] = A[i - 1], [t2, s2] = A[i];
    return round(s1 + ((mins - t1) / (t2 - t1)) * (s2 - s1), 1);
  }
  const [t1, s1] = A[A.length - 2], [t2, s2] = A[A.length - 1];
  return round(clamp(s2 + ((mins - t2) / (t2 - t1)) * (s2 - s1), 40, 100), 1);
}

// Ability score: the ability's VDOT-equivalent expressed as an equivalent marathon, then the
// COROS table (matches COROS's published elite profile within ~2 points; v1.5 used a straight
// VDOT->40-100 line that put this athlete ~20 points below the COROS scale).
export const abilityScore = (vdot, sex = "male") => (vdot ? rfFromMarathonMinutes(raceTime(vdot, 42195) / 60, sex) : null);

// Inputs (COROS criteria): base = slowest Aerobic Power pace (m/s), endurance = threshold
// pace (m/s), speed = VO2max, sprint = best 30-60 s speed (m/s).
// perfVdot: VDOT from actual recent best efforts. COROS's own VO2max comes from your runs'
// pace/HR, so it tracks real performance; a watch VO2max can sit well above it (e.g. Garmin 43
// vs a 28:00 parkrun = VDOT 33.5). Speed therefore uses performance when available.
// Detraining after a break with no runs at all (Coyle et al. 1984: ~7% of VO2max lost in
// 12-21 days and ~16% by 8 weeks of complete cessation). Conservative: nothing for 2 weeks,
// then 0.3% a day, capped at 12%. Reduced (not stopped) training is left to the pace-HR fit,
// which follows it directly (Hickson: fewer sessions at the same intensity keep VO2max for weeks).
export function gapLoss(daysSinceRun) {
  return Math.min(0.12, Math.max(0, 0.003 * ((daysSinceRun ?? 0) - 14)));
}

// Loss to apply on a given day: the current break, or a recent break whose loss is regained
// linearly over the 6 weeks after running resumed (fitness comes back with training, not with
// a single run). runTimes: ascending ms timestamps of runs up to `endMs`.
export function detrainLoss(runTimes, endMs) {
  if (!runTimes.length) return 0;
  const day = 864e5;
  let loss = gapLoss((endMs - runTimes[runTimes.length - 1]) / day);
  for (let i = runTimes.length - 1; i > 0; i--) {
    const since = (endMs - runTimes[i]) / day;
    if (since > 42) break;
    loss = Math.max(loss, gapLoss((runTimes[i] - runTimes[i - 1]) / day) * (1 - since / 42));
  }
  return loss;
}

export function runningFitness({ tpMps, vo2max, sprintMps, perfVdot, gapDays = 0, loss = null }) {
  const baseMps = tpMps ? tpMps / 1.14 : null;            // slowest edge of Aerobic Power zone
  const k = 1 - (loss ?? gapLoss(gapDays));
  const sc = (x) => (x ? x * k : null);
  const v = {
    base: sc(vdotFor(baseMps, 180)),
    endurance: sc(vdotFor(tpMps, 60)),
    speed: sc(perfVdot || vo2max || null),
    sprint: sc(vdotFor(sprintMps, 1.5)),
  };
  const scoresFor = (sex) => Object.fromEntries(Object.entries(v).map(([k, x]) => [k, abilityScore(x, sex)]));
  // Overall score is set from the predicted marathon (COROS: "Running Fitness represents your
  // marathon performance"); computeAll fills it in after the race predictor runs.
  return { score: null, abilities: scoresFor("male"), abilitiesBySex: { male: scoresFor("male"), female: scoresFor("female") }, vdot: v, speedSource: perfVdot ? "best efforts" : vo2max ? "VO2max" : null, gapLoss: round(1 - k, 3) };
}

// Independent per-distance predictions (COROS: "operate independently").
// Marathon-only penalties (durability needs volume and long runs; 5k-half are left alone):
// long-run penalty up to 8% while the longest run in 6 weeks is under 25 km (no runs = 0 km),
// volume penalty up to 6% when 6-week running minutes are below the athlete's own typical level.
// The larger of the two applies; they are never added.
export function racePredictor({ vdot, longestRunKm6w, volumeRatio = null }) {
  if (!vdot) return null;
  const mix = (a, b, wa) => (a && b ? a * wa + b * (1 - wa) : a || b);
  const v5 = mix(vdot.speed, vdot.endurance, 0.6);
  const v10 = mix(vdot.speed, vdot.endurance, 0.3);
  const vHm = vdot.endurance || v10;
  const vM = mix(vdot.endurance, vdot.base, 0.6);
  let m = raceTime(vM, 42195);
  const L = longestRunKm6w ?? 0;
  const longPen = L < 25 ? 0.08 * Math.min(1, (25 - L) / 15) : 0;
  const volPen = volumeRatio != null ? 0.06 * Math.min(1, Math.max(0, 1 - volumeRatio)) : 0;
  if (m) m = Math.round(m * (1 + Math.max(longPen, volPen)));
  const out = { "5k": raceTime(v5, 5000), "10k": raceTime(v10, 10000), half: raceTime(vHm, 21097.5), marathon: m };
  const dist = { "5k": 5, "10k": 10, half: 21.0975, marathon: 42.195 };
  return Object.fromEntries(Object.entries(out).map(([k, t]) => [k, t ? { seconds: t, paceSecPerKm: Math.round(t / dist[k]) } : null]));
}

// VO2max fallback from one run (used only when Garmin VO2max is missing).
export function vo2FromRun(mps, avgHr, maxHr) {
  if (!mps || !avgHr || !maxHr) return null;
  const pct = (avgHr / maxHr - 0.37) / 0.64;
  if (pct < 0.55 || pct > 1) return null;
  const e = vo2Cost(mps * 60) / pct;
  return e >= 25 && e <= 85 ? round(e, 1) : null;
}

// Training Effect (labels + 0-5 scale exact; model est.).
export const TE_LABELS = ["Inefficient", "Recovering", "Maintaining", "Improving", "Optimized", "Overreaching"];
export const teLabel = (x) => (x == null ? null : TE_LABELS[clamp(Math.floor(x), 0, 5)]);
export function trainingEffect(load, aboveLt, baseFitness) {
  if (!load) return null;
  const bf = Math.max(baseFitness || 0, 15);
  const aerobic = round(clamp(2.0 * Math.log(1 + (1.4 * (load - aboveLt)) / bf), 0, 5.9), 1);
  const anaerobic = round(clamp(2.4 * Math.log(1 + (3 * aboveLt) / bf), 0, 5.9), 1);
  return { aerobic, aerobicLabel: teLabel(aerobic), anaerobic, anaerobicLabel: teLabel(anaerobic) };
}

// Training Focus from load per threshold pace zone (zone 1..6 -> label).
export const FOCUS = ["Easy", "Base", "Tempo", "Threshold", "VO2 Max", "Anaerobic"];
export function trainingFocus(loadByPaceZone) {
  if (!loadByPaceZone || !loadByPaceZone.some((x) => x > 0)) return null;
  // Harder zones (4-6) win once they carry a third of the load (est.); else the largest zone.
  const total = loadByPaceZone.reduce((s, x) => s + x, 0);
  for (let z = 5; z >= 3; z--) if (loadByPaceZone[z] / total >= 0.33) return FOCUS[z];
  let best = 0;
  loadByPaceZone.forEach((x, i) => { if (x > loadByPaceZone[best]) best = i; });
  return FOCUS[best];
}

// Effort Accuracy (exact for COROS's documented case): mean of quality and quantity.
export const effortAccuracy = (quality, quantity) =>
  quality == null || quantity == null ? null : Math.round((clamp(quality, 0, 100) + clamp(quantity, 0, 100)) / 2);

// Best VDOT from best-effort times: { "3k": sec, "5k": sec, ... } -> VDOT (or null).
export function vdotFromEfforts(efforts) {
  const m = { "3k": 3000, "5k": 5000, "10k": 10000, half: 21097.5, marathon: 42195 };
  let best = null;
  for (const [k, d] of Object.entries(m)) {
    const t = efforts && efforts[k];
    if (!t) continue;
    const v = vdotFor(d / t, t / 60);
    if (v && (!best || v > best)) best = v;
  }
  return best;
}
