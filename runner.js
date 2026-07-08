// Bearing/Macrobias — combined runner (flat, no-subfolders layout)
// Runs the three collectors on schedule and serves the three feeds over HTTP.
//
//   node runner.js
//
// Env (set in your host's dashboard):
//   SITE_DIR  folder holding/serving the feeds (default "." = this folder)
//   SERVE=1   serve the feeds over HTTP (host sets PORT automatically)
//   FEED_ALLOW_ORIGIN  your site's domain, or "*"
//   ANTHROPIC_API_KEY / FRED_API_KEY  passed to the bots
//   PUBLISH_MODE=auto  NEWS_EVERY_SECONDS=120  SLOW_EVERY_SECONDS=21600

import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const SITE_DIR = path.resolve(process.env.SITE_DIR || ".");
const NEWS_EVERY = Number(process.env.NEWS_EVERY_SECONDS || 120) * 1000;
const SLOW_EVERY = Number(process.env.SLOW_EVERY_SECONDS || 21600) * 1000;
const SCORES_EVERY = Number(process.env.SCORES_EVERY_SECONDS || 600) * 1000; // cheap/local, no API
const TRACK_EVERY = Number(process.env.TRACK_EVERY_SECONDS || 21600) * 1000; // local + 1 free FX call

const JOBS = [
  { name: "news", script: "news-bot.js", feed: "news-feed.json", every: NEWS_EVERY },
  { name: "bias", script: "bias-bot.js", feed: "bias-feed.json", every: SLOW_EVERY },
  { name: "calendar", script: "calendar-bot.js", feed: "calendar-feed.json", every: SLOW_EVERY },
  { name: "scores", script: "score-bot.js", feed: "pair-scores.json", every: SCORES_EVERY },
  { name: "track", script: "track-bot.js", feed: "accuracy.json", every: TRACK_EVERY },
];

function runJob(job) {
  const child = spawn("node", [job.script], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      RUN_ONCE: "1",
      FEED_OUT_PATH: path.join(SITE_DIR, job.feed),
    },
    stdio: "inherit",
  });
  child.on("exit", (code) => {
    if (code !== 0) console.error(`[${job.name}] pass exited with ${code}`);
  });
  child.on("error", (e) => console.error(`[${job.name}] failed to start:`, e.message));
}

for (const job of JOBS) {
  runJob(job);
  setInterval(() => runJob(job), job.every);
  console.log(`[${job.name}] scheduled every ${job.every / 1000}s -> ${job.feed}`);
}

if (process.env.SERVE === "1") {
  const PORT = Number(process.env.PORT || 8080);
  const ALLOW_ORIGIN = process.env.FEED_ALLOW_ORIGIN || "*";
  const TYPES = { ".json": "application/json", ".js": "text/javascript", ".html": "text/html" };

  http
    .createServer((req, res) => {
      let urlPath = decodeURIComponent(req.url.split("?")[0]);
      if (req.method === "OPTIONS") {
        res.writeHead(204, { "access-control-allow-origin": ALLOW_ORIGIN, "access-control-allow-methods": "POST, GET, OPTIONS", "access-control-allow-headers": "content-type" }).end();
        return;
      }
      if (req.method === "POST" && urlPath === "/analyze-chart") {
        handleAnalyze(req, res);
        return;
      }
      if (urlPath === "/") urlPath = "/index.html";
      const filePath = path.join(SITE_DIR, urlPath);
      if (!filePath.startsWith(SITE_DIR)) {
        res.writeHead(403).end("Forbidden");
        return;
      }
      fs.readFile(filePath, (err, data) => {
        if (err) {
          res.writeHead(404).end("Not found");
          return;
        }
        const ext = path.extname(filePath).toLowerCase();
        const headers = { "content-type": TYPES[ext] || "application/octet-stream" };
        if (/(-feed|pair-scores|accuracy)\.json$/.test(urlPath)) {
          headers["cache-control"] = "no-store";
          headers["access-control-allow-origin"] = ALLOW_ORIGIN;
        }
        res.writeHead(200, headers).end(data);
      });
    })
    .listen(PORT, () => console.log(`serving ${SITE_DIR} on :${PORT}`));
}


// ---------- chart confluence analyzer (POST /analyze-chart) ----------
// Body: { image: base64 (no data: prefix), mediaType: "image/png"|"image/jpeg" }
// Uses the server-side ANTHROPIC_API_KEY. Rate-limited to protect credit.
const ANALYZE_DAILY_CAP = Number(process.env.ANALYZE_DAILY_CAP || 40);
const ANALYZE_IP_HOURLY = Number(process.env.ANALYZE_IP_HOURLY || 5);
let anDay = "", anCount = 0;
const anIp = new Map();

function handleAnalyze(req, res) {
  const cors = { "access-control-allow-origin": process.env.FEED_ALLOW_ORIGIN || "*", "content-type": "application/json" };
  const today = new Date().toISOString().slice(0, 10);
  if (today !== anDay) { anDay = today; anCount = 0; anIp.clear(); }
  const ip = (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "?").split(",")[0].trim();
  const hour = new Date().getHours();
  const ipKey = ip + ":" + hour;
  if (anCount >= ANALYZE_DAILY_CAP) { res.writeHead(429, cors).end(JSON.stringify({ error: "Daily analysis limit reached — try again tomorrow." })); return; }
  if ((anIp.get(ipKey) || 0) >= ANALYZE_IP_HOURLY) { res.writeHead(429, cors).end(JSON.stringify({ error: "Hourly limit reached — try again shortly." })); return; }

  let body = "";
  req.on("data", (c) => { body += c; if (body.length > 8 * 1024 * 1024) req.destroy(); });
  req.on("end", async () => {
    try {
      const { image, mediaType } = JSON.parse(body || "{}");
      if (!image || !/^image\/(png|jpeg|webp)$/.test(mediaType || "")) {
        res.writeHead(400, cors).end(JSON.stringify({ error: "Send { image: base64, mediaType: image/png|jpeg|webp }" }));
        return;
      }
      let scores = {};
      try { scores = JSON.parse(fs.readFileSync(path.join(SITE_DIR, "pair-scores.json"), "utf8")); } catch {}
      const prompt = "You are Macrobias, a forex confluence checker. 1) Identify the currency pair and timeframe shown in this chart screenshot if visible. 2) Read the chart technically: trend, structure, and what directional bias (long/short/unclear) the chart most suggests. 3) Compare with the Macrobias fundamental scores provided below (range -66 bearish to +66 bullish for the pair as written). 4) Verdict: CONFLUENCE (chart and fundamentals agree), CONFLICT (they disagree), or UNCLEAR. Respond ONLY with JSON: {\"pair\":string|null,\"technicalRead\":string,\"technicalBias\":\"long\"|\"short\"|\"unclear\",\"fundamentalScore\":number|null,\"fundamentalBias\":string|null,\"verdict\":\"CONFLUENCE\"|\"CONFLICT\"|\"UNCLEAR\",\"notes\":string}. Keep notes under 80 words, plain language, no financial advice, describe not instruct. Fundamental scores: " + JSON.stringify((scores && scores.pairs) || {});
      const resp = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": process.env.ANTHROPIC_API_KEY || "", "anthropic-version": "2023-06-01" },
        body: JSON.stringify({
          model: "claude-haiku-4-5-20251001",
          max_tokens: 500,
          messages: [{ role: "user", content: [
            { type: "image", source: { type: "base64", media_type: mediaType, data: image } },
            { type: "text", text: prompt }
          ]}]
        }),
        signal: AbortSignal.timeout(45000)
      });
      const j = await resp.json();
      if (!resp.ok) throw new Error((j && j.error && j.error.message) || ("API " + resp.status));
      let text = ((j.content || []).map((b) => b.text || "").join("") || "").replace(/```json|```/g, "").trim();
      let parsed;
      try { parsed = JSON.parse(text); } catch { parsed = { verdict: "UNCLEAR", notes: text.slice(0, 300) }; }
      anCount++; anIp.set(ipKey, (anIp.get(ipKey) || 0) + 1);
      console.log(`[analyze] ${ip} -> ${parsed.pair || "?"} ${parsed.verdict || "?"} (${anCount}/${ANALYZE_DAILY_CAP} today)`);
      res.writeHead(200, cors).end(JSON.stringify(parsed));
    } catch (e) {
      console.warn("[analyze] failed:", e.message);
      res.writeHead(500, cors).end(JSON.stringify({ error: "Analysis failed — please try again." }));
    }
  });
}
