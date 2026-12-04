// Load generator for Field Capture: simulated phones that record and upload. Node 22, no dependencies.
// How to run it and how to read the numbers: docs/operations/load-test.md
//   node scripts/loadtest.mjs setup <maxWorkers>
//   node scripts/loadtest.mjs ramp <workers> <holdSec> <tag>
//   node scripts/loadtest.mjs wave <backlogRecordings> <liveWorkers> <holdSec> <tag>
//   node scripts/loadtest.mjs login <count> <parallel> <tag>
// Env: BASE (default http://app:3100), ORIGIN (default http://localhost:3100), ADMIN_USER, ADMIN_PASS,
//      LOADTEST_DIR (default: the current folder; holds sample.mp4, and receives state.json and results/)
import crypto from "node:crypto";
import fs from "node:fs";

const BASE = process.env.BASE ?? "http://app:3100";
const ORIGIN = process.env.ORIGIN ?? "http://localhost:3100";
const ADMIN = { username: process.env.ADMIN_USER, password: process.env.ADMIN_PASS };
const WORKER_PW = "worker-password-1";
const DIR = process.env.LOADTEST_DIR ?? process.cwd();
const STATE = `${DIR}/state.json`;
const CHUNK_MS = 2000; // CONFIG.recording.timesliceMs
const TICK_MS = 3000; // CONFIG.upload.retryIntervalMs
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");

// ---------- metrics ----------
const lat = new Map(); // endpoint -> number[]
const codes = new Map(); // endpoint -> {status: n}
const bytesSent = { n: 0 };
function rec(ep, ms, status) {
  (lat.get(ep) ?? lat.set(ep, []).get(ep)).push(ms);
  const c = codes.get(ep) ?? codes.set(ep, {}).get(ep);
  c[status] = (c[status] ?? 0) + 1;
}
const pct = (a, p) => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]);
};
function summary() {
  const out = {};
  for (const [ep, a] of lat) {
    const c = codes.get(ep);
    const total = a.length;
    const bad = Object.entries(c)
      .filter(([s]) => !s.startsWith("2"))
      .reduce((n, [, v]) => n + v, 0);
    out[ep] = { n: total, p50: pct(a, 50), p95: pct(a, 95), p99: pct(a, 99), max: Math.round(Math.max(...a)), errors: bad, codes: c };
  }
  return out;
}
function printSummary(title) {
  console.log(`\n== ${title} ==`);
  console.log(
    "endpoint".padEnd(22),
    "n".padStart(7),
    "p50".padStart(7),
    "p95".padStart(7),
    "p99".padStart(7),
    "max".padStart(7),
    "errors".padStart(7),
  );
  for (const [ep, s] of Object.entries(summary()))
    console.log(
      ep.padEnd(22),
      String(s.n).padStart(7),
      String(s.p50).padStart(7),
      String(s.p95).padStart(7),
      String(s.p99).padStart(7),
      String(s.max).padStart(7),
      String(s.errors).padStart(7),
      s.errors ? JSON.stringify(s.codes) : "",
    );
}

// ---------- tiny browser ----------
class Client {
  cookie = "";
  async call(ep, method, path, body, headers = {}, timed = true) {
    const h = { origin: ORIGIN, ...headers };
    let payload;
    if (Buffer.isBuffer(body)) payload = new Uint8Array(body);
    else if (body !== undefined) {
      h["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    if (this.cookie) h.cookie = this.cookie;
    const t0 = performance.now();
    let status = 0;
    let json;
    try {
      const r = await fetch(BASE + path, { method, headers: h, body: payload, redirect: "manual", signal: AbortSignal.timeout(60_000) });
      status = r.status;
      for (const c of r.headers.getSetCookie?.() ?? []) {
        const [pair] = c.split(";");
        this.cookie = pair;
      }
      const text = await r.text();
      try {
        json = text ? JSON.parse(text) : undefined;
      } catch {
        json = text;
      }
    } catch (e) {
      status = e.name === "TimeoutError" ? "timeout" : "neterr";
    }
    if (timed) rec(ep, performance.now() - t0, status);
    return { status, json };
  }
}
const ok = (r) => typeof r.status === "number" && r.status >= 200 && r.status < 300;

// ---------- fixtures ----------
const video = fs.readFileSync(`${DIR}/sample.mp4`);
const CHUNK_BYTES = 1_000_000; // ~ one 2 s slice at 4 Mbps
const CHUNKS = [];
for (let o = 0; o < video.length; o += CHUNK_BYTES) {
  const b = video.subarray(o, Math.min(o + CHUNK_BYTES, video.length));
  CHUNKS.push({ buf: b, sha: sha(b) });
}
const ROUTE = [
  [100.5, 13.75],
  [100.5012, 13.7515],
  [100.5024, 13.75],
];
function gpsAt(i) {
  // walk along the first required segment at ~1.4 m/s, then hold at the end
  const [a, b, c] = ROUTE;
  const frac = Math.min(1, (i * 1.4) / 270);
  const [p, q, f] = frac < 0.5 ? [a, b, frac * 2] : [b, c, (frac - 0.5) * 2];
  return { lng: p[0] + (q[0] - p[0]) * f, lat: p[1] + (q[1] - p[1]) * f, acc: 5 };
}

async function admin() {
  const c = new Client();
  const r = await c.call("admin_login", "POST", "/api/auth/login", ADMIN, {}, false);
  if (!ok(r)) throw new Error(`admin login failed ${JSON.stringify(r)}`);
  return c;
}
const loadState = () => (fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, "utf8")) : { workers: [], versionId: null });
const saveState = (s) => fs.writeFileSync(STATE, JSON.stringify(s));

async function cmdSetup(n) {
  const a = await admin();
  const st = loadState();
  if (!st.versionId) {
    const r = await a.call(
      "x",
      "POST",
      "/api/admin/routes",
      {
        name: "load-route",
        segments: [
          { required: true, smooth: true, coords: ROUTE },
          {
            required: false,
            coords: [
              [100.503, 13.75],
              [100.5045, 13.75],
            ],
          },
        ],
      },
      {},
      false,
    );
    const p = await a.call("x", "POST", `/api/admin/route-versions/${r.json.id}/publish`, {}, {}, false);
    if (!ok(p)) throw new Error(`publish failed ${JSON.stringify(p)}`);
    st.versionId = p.json.id;
  }
  const tag = Date.now().toString(36);
  const need = [];
  for (let i = st.workers.length; i < n; i++) need.push(i);
  // a few at a time: Argon2 hashing is deliberately expensive
  for (let k = 0; k < need.length; k += 4) {
    await Promise.all(
      need.slice(k, k + 4).map(async (i) => {
        const username = `lt${tag}x${i}`;
        const r = await a.call("x", "POST", "/api/admin/users", { username, displayName: username, password: WORKER_PW }, {}, false);
        if (r.status !== 201) throw new Error(`create worker ${JSON.stringify(r)}`);
        st.workers[i] = { username, id: r.json.user.id };
      }),
    );
  }
  saveState(st);
  console.log(`state: ${st.workers.length} workers, version ${st.versionId}`);
}

/** Log N workers in and give each a fresh assignment. Untimed: this is setup, not load. */
async function prepare(n, offset = 0) {
  const st = loadState();
  if (st.workers.length < offset + n) throw new Error(`need ${offset + n} workers, have ${st.workers.length}: run setup`);
  const a = await admin();
  const ws = st.workers.slice(offset, offset + n);
  const out = [];
  for (let k = 0; k < ws.length; k += 6) {
    out.push(
      ...(await Promise.all(
        ws.slice(k, k + 6).map(async (w) => {
          const c = new Client();
          const l = await c.call("x", "POST", "/api/auth/login", { username: w.username, password: WORKER_PW }, {}, false);
          if (!ok(l)) throw new Error(`worker login ${JSON.stringify(l)}`);
          const as = await a.call("x", "POST", "/api/admin/assignments", { routeVersionId: st.versionId, userId: w.id }, {}, false);
          if (!ok(as)) throw new Error(`assign ${JSON.stringify(as)}`);
          return { c, assignmentId: as.json.id, username: w.username };
        }),
      )),
    );
  }
  return out;
}

/**
 * One phone. Mirrors web/src/worker/lib/uploader.ts: register, ask status, then every tick send pending chunks
 * one by one, then pending GPS (batches of 200), and finalize with the exact manifest when recording is over.
 * `paceMs` = time between chunks being produced (2000 live, 0 for a backlog that is already on the phone).
 */
async function phone(w, o) {
  const id = crypto.randomUUID();
  const base = "/api/me/recordings";
  const startedAt = Date.now();
  const stats = { id, lagMs: [], maxBacklog: 0, chunksSent: 0, failed: 0, finalizeMs: null, finalizeStatus: null };
  const reg = await w.c.call("register", "POST", base, {
    id,
    assignmentId: w.assignmentId,
    mime: "video/mp4;codecs=avc1",
    startedAt,
    simulated: false,
  });
  if (!ok(reg)) return { ...stats, failed: 1, why: `register ${reg.status}` };
  await w.c.call("status", "GET", `${base}/${id}/status`);

  const nChunks = Math.min(o.chunks, CHUNKS.length);
  const produced = []; // {seq, at}
  const sent = new Set();
  const gpsAll = [];
  let gpsSent = 0;
  let nextChunk = 0;
  let nextGps = 0;
  let producing = true;
  const t0 = performance.now();

  const produce = async () => {
    while (nextChunk < nChunks) {
      if (o.paceMs) await sleep(o.paceMs);
      produced.push({ seq: nextChunk, at: performance.now() });
      nextChunk++;
      // 1 GPS fix per second: two chunk periods = two fixes
      for (let k = 0; k < CHUNK_MS / 1000; k++) {
        const g = gpsAt(nextGps);
        gpsAll.push({ seq: nextGps, t: startedAt + nextGps * 1000, lat: g.lat, lng: g.lng, acc: g.acc });
        nextGps++;
      }
    }
    producing = false;
  };
  const prod = produce();

  const drain = async () => {
    for (const p of produced) {
      if (sent.has(p.seq)) continue;
      const c = CHUNKS[p.seq];
      const r = await w.c.call("chunk_put", "PUT", `${base}/${id}/chunks/${p.seq}`, c.buf, {
        "x-sha256": c.sha,
        "content-type": "application/octet-stream",
      });
      if (ok(r)) {
        sent.add(p.seq);
        stats.chunksSent++;
        stats.lagMs.push(performance.now() - p.at);
        bytesSent.n += c.buf.length;
      } else {
        stats.failed++;
        return; // like the phone: stop this tick, retry at the next
      }
    }
    for (let i = gpsSent; i < gpsAll.length; i += 200) {
      const batch = gpsAll.slice(i, i + 200);
      const r = await w.c.call("gps_post", "POST", `${base}/${id}/gps`, { points: batch });
      if (!ok(r)) {
        stats.failed++;
        return;
      }
      gpsSent = i + batch.length;
    }
  };

  while (producing || sent.size < nChunks || gpsSent < gpsAll.length) {
    const tickStart = performance.now();
    stats.maxBacklog = Math.max(stats.maxBacklog, produced.length - sent.size);
    await drain();
    if (!producing && sent.size >= nChunks && gpsSent >= gpsAll.length) break;
    if (performance.now() - t0 > (o.maxMs ?? 3_600_000)) break;
    await sleep(Math.max(o.paceMs ? 50 : 0, TICK_MS - (performance.now() - tickStart)));
    if (!o.paceMs && !producing) await sleep(0);
  }
  await prod;
  stats.uploadDoneMs = performance.now() - t0;
  if (o.finalizeAfter) await o.finalizeAfter;
  if (o.finalize !== false && sent.size === nChunks) {
    const manifest = {
      startedAt,
      endedAt: startedAt + nChunks * CHUNK_MS,
      stopReason: "user",
      chunks: Array.from({ length: nChunks }, (_, i) => ({ seq: i, sha256: CHUNKS[i].sha })),
      gpsCount: gpsAll.length,
    };
    const f0 = performance.now();
    const r = await w.c.call("finalize", "POST", `${base}/${id}/finalize`, manifest);
    stats.finalizeMs = performance.now() - f0;
    stats.finalizeStatus = r.status;
    if (!ok(r)) stats.why = `finalize ${JSON.stringify(r.json).slice(0, 200)}`;
  }
  return stats;
}

function report(tag, title, phones, extra = {}) {
  const lags = phones.flatMap((p) => p.lagMs ?? []);
  const result = {
    tag,
    title,
    ...extra,
    phones: phones.length,
    chunksSent: phones.reduce((n, p) => n + (p.chunksSent ?? 0), 0),
    failedAttempts: phones.reduce((n, p) => n + (p.failed ?? 0), 0),
    maxBacklogChunks: Math.max(0, ...phones.map((p) => p.maxBacklog ?? 0)),
    uploadLagMs: { p50: pct(lags, 50), p95: pct(lags, 95), p99: pct(lags, 99), max: lags.length ? Math.round(Math.max(...lags)) : null },
    finalizeFailures: phones.filter((p) => p.finalizeStatus && p.finalizeStatus !== 200).length,
    whyFailed: phones
      .filter((p) => p.why)
      .map((p) => p.why)
      .slice(0, 5),
    endpoints: summary(),
  };
  fs.mkdirSync(`${DIR}/results`, { recursive: true });
  fs.writeFileSync(`${DIR}/results/${tag}.json`, JSON.stringify(result, null, 1));
  printSummary(title);
  console.log(
    `phones=${result.phones} chunksSent=${result.chunksSent} failedAttempts=${result.failedAttempts} maxBacklog=${result.maxBacklogChunks} chunks upload lag ms p50/p95/p99/max=${result.uploadLagMs.p50}/${result.uploadLagMs.p95}/${result.uploadLagMs.p99}/${result.uploadLagMs.max} finalizeFailures=${result.finalizeFailures}`,
  );
  if (result.whyFailed.length) console.log("why:", result.whyFailed);
  return result;
}

async function cmdRamp(n, holdSec, tag) {
  const chunks = Math.floor((holdSec * 1000) / CHUNK_MS);
  const ws = await prepare(n);
  console.log(
    `ramp ${tag}: ${n} phones, ${chunks} chunks each (${holdSec}s), ~${((n * CHUNKS[0].buf.length * 8) / 2 / 1e6).toFixed(0)} Mbit/s total`,
  );
  const t0 = performance.now();
  const phones = await Promise.all(
    ws.map(async (w) => {
      await sleep(Math.random() * 5000);
      return phone(w, { chunks, paceMs: CHUNK_MS });
    }),
  );
  const secs = (performance.now() - t0) / 1000;
  report(tag, `ramp ${n} phones`, phones, { workers: n, holdSec, wallSec: Math.round(secs), MBps: +(bytesSent.n / 1e6 / secs).toFixed(1) });
}

/**
 * Phones come back online with a finished recording each (uploaded as fast as they can, sequentially), and all finalize
 * together. `live` other phones keep recording the whole time. Reports how the live ones are affected.
 */
async function cmdWave(k, live, holdSec, tag) {
  const chunks = Math.floor((holdSec * 1000) / CHUNK_MS);
  const all = await prepare(k + live);
  const back = all.slice(0, k);
  const liveWs = all.slice(k);
  console.log(`wave ${tag}: ${k} recordings finalize together (${chunks} chunks each), ${live} live phones`);
  // phase 1: backlog uploaded, not finalized yet
  const gate = (() => {
    let r;
    const p = new Promise((x) => (r = x));
    return { p, go: r };
  })();
  const backPhones = back.map((w) => phone(w, { chunks, paceMs: 0, finalizeAfter: gate.p }));
  // phase 2: live phones start; the wave fires `warm` seconds after they begin
  const warm = 20;
  const livePhones = Promise.all(
    liveWs.map(async (w) => {
      await sleep(Math.random() * 3000);
      return phone(w, { chunks: Math.floor(((warm + 60) * 1000) / CHUNK_MS), paceMs: CHUNK_MS });
    }),
  );
  await sleep(warm * 1000);
  // wait until backlog uploads are done (they finish on their own); then release finalize all at once
  const t = performance.now();
  gate.go();
  const bp = await Promise.all(backPhones);
  console.log(`finalize wave of ${k} finished in ${Math.round(performance.now() - t)} ms (HTTP side)`);
  const lp = await livePhones;
  report(tag, `wave: ${k} finalizes + ${live} live`, [...lp, ...bp], { k, live, waveHttpMs: Math.round(performance.now() - t) });
}

async function cmdLogin(n, parallel, tag) {
  const st = loadState();
  if (st.workers.length < n) throw new Error("need more workers: run setup");
  const ws = st.workers.slice(0, n);
  const t0 = performance.now();
  let i = 0;
  await Promise.all(
    Array.from({ length: parallel }, async () => {
      while (i < ws.length) {
        const w = ws[i++];
        await new Client().call("login", "POST", "/api/auth/login", { username: w.username, password: WORKER_PW });
      }
    }),
  );
  report(tag, `login burst: ${n} logins, ${parallel} at once`, [], { n, parallel, wallMs: Math.round(performance.now() - t0) });
}

const [cmd, ...args] = process.argv.slice(2);
try {
  if (cmd === "setup") await cmdSetup(Number(args[0]));
  else if (cmd === "ramp") await cmdRamp(Number(args[0]), Number(args[1]), args[2]);
  else if (cmd === "wave") await cmdWave(Number(args[0]), Number(args[1]), Number(args[2]), args[3]);
  else if (cmd === "login") await cmdLogin(Number(args[0]), Number(args[1]), args[2]);
  else throw new Error(`unknown command ${cmd}`);
} catch (e) {
  console.error("FAILED:", e);
  process.exit(1);
}
