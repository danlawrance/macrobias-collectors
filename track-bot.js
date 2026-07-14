// track-bot.js — accuracy tracker for the Macrobias scoring model.
// Once a week it snapshots pair-scores.json plus real spot rates; a week
// later it checks whether each non-neutral call matched the actual price
// direction (Bullish & price up = hit, Bearish & down = hit).
// Writes accuracy.json (served by runner.js). Neutral calls are excluded.
// Free to run: local maths + one free Frankfurter FX call. No AI cost.
//
// Contract (set by runner.js): FEED_OUT_PATH = .../accuracy.json.
// Keeps its history in track-log.json alongside it.

import fs from "node:fs";
import path from "node:path";

const OUT  = path.resolve(process.env.FEED_OUT_PATH || "./accuracy.json");
const DIR  = path.dirname(OUT);
const LOG  = path.join(DIR, "track-log.json");
const SCORES = path.join(DIR, "pair-scores.json");

const SNAPSHOT_DAYS = Number(process.env.SNAPSHOT_DAYS || 7);
const DAY = 24 * 60 * 60 * 1000;
const CCY = ["USD", "EUR", "GBP", "JPY", "AUD", "CAD", "CHF", "NZD"];

function readJSON(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return fallback; }
}
function writeJSON(p, obj) {
  const tmp = p + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, p);
}

// Spot rates via Frankfurter (free, no key). Returns pair prices for all
// 56 directed pairs, e.g. { GBPUSD: 1.27 } meaning 1 GBP = 1.27 USD.
async function fetchPairRates() {
  if (process.env.TEST_RATES) return readJSON(process.env.TEST_RATES, null); // test hook
  const res = await fetch("https://api.frankfurter.app/latest?from=EUR");
  if (!res.ok) throw new Error("frankfurter " + res.status);
  const data = await res.json();
  const eur = { EUR: 1, ...data.rates }; // 1 EUR = eur[X] of currency X
  const pairs = {};
  for (const b of CCY) for (const q of CCY) {
    if (b === q) continue;
    if (eur[b] && eur[q]) pairs[b + q] = eur[q] / eur[b];
  }
  return pairs;
}

async function main() {
  const log = readJSON(LOG, { snapshots: [] });
  const now = Date.now();

  let rates = null;
  try { rates = await fetchPairRates(); }
  catch (e) { console.error("[track] rate fetch failed:", e.message); }

  // 1) Evaluate any snapshot that has matured (>= SNAPSHOT_DAYS old)
  if (rates) {
    for (const snap of log.snapshots) {
      if (snap.evaluated) continue;
      if (now - Date.parse(snap.date) < SNAPSHOT_DAYS * DAY) continue;
      const results = [];
      for (const [pair, rec] of Object.entries(snap.pairs)) {
        if (rec.bias === "Neutral") continue;
        const then = snap.rates && snap.rates[pair];
        const cur  = rates[pair];
        if (!then || !cur || cur === then) continue;
        const hit = rec.bias === "Bullish" ? cur > then : cur < then;
        const pipSize = pair.slice(3) === "JPY" ? 0.01 : 0.0001;
        const move = Math.round((cur - then) / pipSize);              // raw move in pips
        const pips = rec.bias === "Bullish" ? move : -move;           // pips in the call's direction
        results.push({ pair, bias: rec.bias, score: rec.score, then, now: cur, hit, movePips: move, pips });
      }
      snap.evaluated = true;
      snap.evaluatedAt = new Date(now).toISOString();
      snap.results = results;
      const hits = results.filter(r => r.hit).length;
      console.log(`[track] evaluated ${snap.date}: ${hits}/${results.length} correct`);
    }
  }

  // 2) Take a new snapshot if the newest one is old enough (or none exists)
  const newest = log.snapshots[log.snapshots.length - 1];
  const due = !newest || (now - Date.parse(newest.date) >= SNAPSHOT_DAYS * DAY);
  if (due && rates) {
    const sc = readJSON(SCORES, null);
    if (sc && sc.pairs && Object.keys(sc.pairs).length) {
      const pairs = {};
      for (const [p, r] of Object.entries(sc.pairs)) pairs[p] = { score: r.score, bias: r.bias };
      log.snapshots.push({ date: new Date(now).toISOString(), pairs, rates, evaluated: false });
      console.log("[track] snapshot taken:", Object.keys(pairs).length, "pairs");
    } else {
      console.log("[track] no pair-scores.json yet — snapshot skipped");
    }
  }

  // 3) Build accuracy.json from all evaluated snapshots
  const history = [];
  const perPair = {};
  let calls = 0, hits = 0, totPips = 0;
  for (const snap of log.snapshots) {
    if (!snap.evaluated || !snap.results) continue;
    const h = snap.results.filter(r => r.hit).length;
    const wkPips = snap.results.reduce((a, r) => a + (r.pips || 0), 0);
    history.push({ date: snap.date, evaluatedAt: snap.evaluatedAt, calls: snap.results.length, hits: h,
                   rate: snap.results.length ? +(100 * h / snap.results.length).toFixed(1) : null,
                   pips: wkPips });
    for (const r of snap.results) {
      const pp = (perPair[r.pair] ||= { calls: 0, hits: 0, pips: 0 });
      pp.calls++; if (r.hit) pp.hits++; pp.pips += (r.pips || 0);
      calls++; if (r.hit) hits++; totPips += (r.pips || 0);
    }
  }
  for (const p of Object.keys(perPair)) {
    perPair[p].rate = +(100 * perPair[p].hits / perPair[p].calls).toFixed(1);
  }
  const pending = log.snapshots.filter(s => !s.evaluated).length;
  const nextEval = pending
    ? new Date(Date.parse(log.snapshots.find(s => !s.evaluated).date) + SNAPSHOT_DAYS * DAY).toISOString()
    : null;

  writeJSON(LOG, log);
  writeJSON(OUT, {
    updated: new Date(now).toISOString(),
    snapshotDays: SNAPSHOT_DAYS,
    weeksEvaluated: history.length,
    pendingSnapshots: pending,
    nextEvaluation: nextEval,
    overall: { calls, hits, rate: calls ? +(100 * hits / calls).toFixed(1) : null, pips: totPips },
    perPair, history,
  });
  console.log(`[track] wrote accuracy.json — ${history.length} week(s) evaluated, ${pending} pending`);
}

main().catch(e => { console.error("[track] fatal:", e); process.exit(1); });
