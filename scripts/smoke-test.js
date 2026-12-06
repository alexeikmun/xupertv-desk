"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { execFileSync, spawn } = require("node:child_process");

const root = path.resolve(__dirname, "..");

function httpReq(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers, timeout: 4000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("error", reject);
    req.on("timeout", () => { req.destroy(); reject(new Error("timeout")); });
  });
}

function httpPostJson(url, payload, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(payload || {}), "utf8");
    const req = http.request(url, {
      method: "POST",
      headers: Object.assign({
        "Content-Type": "application/json",
        "Content-Length": data.length,
      }, headers),
      timeout: 4000,
    }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("error", reject);
    req.on("timeout", () => { req.destroy(); reject(new Error("timeout")); });
    req.end(data);
  });
}

async function run() {
  // 1. Syntax checks on modified JS files
  const jsFiles = [
    "data/resources/app/main.js",
    "data/resources/app/service/index.js",
    "data/resources/app/service/ffmpeg-relay.js",
    "data/resources/app/service/dnsx.js",
    "data/resources/app/service/updater.js",
    "data/resources/app/service/live-fallback.js",
    "data/resources/app/service/media-duration.js",
    "data/resources/app/ui/js/desktop-media.js",
    "data/resources/app/ui/js/desktop-controls.js",
    "data/resources/app/ui/js/desktop-library.js",
    "data/resources/app/ui/js/desktop-video-intercept.js",
    "sidecar/db.js",
    "sidecar/entry.js",
    "scripts/prepare-tauri.js",
  ];
  for (const rel of jsFiles) {
    execFileSync(process.execPath, ["--check", path.join(root, rel)], { stdio: "pipe" });
  }
  console.log(`[smoke] syntax OK (${jsFiles.length} files)`);

  // 1b. Keyboard + progress-bar seek regression tests (relay, dynamic port, /fix, partial duration, rapid arrows, paused, boundaries)
  await runSeekRegressionTests();

  // 1c. Direct SQLite library persistence unit tests (schema, migrations, dedup, completion, history, favorites)
  runLibraryDbTests();

  // 2. Verify sidecar binary boots, handles port fallback on EADDRINUSE, enforces auth/SSRF, exits cleanly
  const sidecarExe = path.join(root, "src-tauri", "binaries", "xuper-service.exe");
  assert.ok(fs.existsSync(sidecarExe), "xuper-service.exe missing; run pnpm run build:sidecar first");

  // Occupy a port to prove EADDRINUSE dynamic fallback works
  const blocker = net.createServer();
  await new Promise((res) => blocker.listen(0, "127.0.0.1", res));
  const blockedPort = blocker.address().port;

  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "xuper-smoke-"));
  const token = "smoketesttoken0123456789abcdef";
  const child = spawn(sidecarExe, [], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    env: Object.assign({}, process.env, {
      XUPER_API_TOKEN: token,
      XUPER_SERVICE_PORT: String(blockedPort),
      XUPER_RELAY_PORT: "0",
      XUPER_USERDATA_DIR: tmpData,
      XUPER_DATA_DIR: tmpData,
      XUPER_SERVICE_DIR: path.join(root, "data", "resources", "app", "service"),
      XUPER_FFMPEG_PATH: path.join(root, "src-tauri", "binaries", "ffmpeg.exe"),
      XUPER_VIDEO_PROFILE: "auto",
    }),
  });

  try {
    const readyLine = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("sidecar ready timeout")), 8000);
      let buf = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        buf += chunk;
        for (const line of buf.split(/\r?\n/)) {
          if (line.includes("XUPER_SIDECAR_READY")) {
            clearTimeout(timer);
            resolve(line);
            return;
          }
        }
      });
      child.on("exit", (code) => { clearTimeout(timer); reject(new Error("sidecar exited early: " + code)); });
    });

    const sp = Number((/servicePort=(\d+)/.exec(readyLine) || [])[1]);
    const rp = Number((/relayPort=(\d+)/.exec(readyLine) || [])[1]);
    assert.ok(sp > 0 && sp !== blockedPort, `expected fallback servicePort != ${blockedPort}, got ${sp}`);
    assert.ok(rp > 0, `expected valid relayPort, got ${rp}`);
    console.log(`[smoke] sidecar ready + port fallback OK (servicePort=${sp}, relayPort=${rp})`);

    // Auth & endpoints
    const unauth = await httpReq(`http://127.0.0.1:${sp}/badtoken/ping`);
    assert.equal(unauth.status, 403, "unauthenticated request must return 403");

    const ping = await httpReq(`http://127.0.0.1:${sp}/${token}/ping?q=%7B%7D`, { Origin: "http://tauri.localhost" });
    assert.equal(ping.status, 200);
    assert.equal(JSON.parse(ping.body).returnValue, true);

    const ssrf = await httpReq(`http://127.0.0.1:${sp}/${token}/liveTs?src=${encodeURIComponent("http://127.0.0.1:80/admin")}`);
    assert.equal(ssrf.status, 403, "/liveTs must block loopback SSRF");

    const crossAbort = await httpReq(`http://127.0.0.1:${rp}/abort`, { "Sec-Fetch-Site": "cross-site" });
    assert.equal(crossAbort.status, 403, "cross-site /abort without token must return 403");

    const srcs = await httpReq(`http://127.0.0.1:${sp}/${token}/customSourcesList?q=%7B%7D`);
    assert.equal(srcs.status, 200);
    assert.equal(JSON.parse(srcs.body).returnValue, true);
    console.log("[smoke] API auth, tauri.localhost CORS, SSRF guard, and /abort guard OK");

    // Library SQLite RPC tests (write -> shutdown -> restart -> verify persistence)
    const saveMovie = await httpPostJson(`http://127.0.0.1:${sp}/${token}/librarySaveProgress`, {
      contentId: "mz_movies_101",
      title: "Película Persistencia",
      poster: "https://image.tmdb.org/t/p/w342/test.jpg",
      contentType: "movie",
      source: "catalog",
      positionSec: 1245,
      durationSec: 5400,
    });
    assert.equal(saveMovie.status, 200);
    const saveMovieJson = JSON.parse(saveMovie.body);
    assert.equal(saveMovieJson.returnValue, true);
    assert.equal(saveMovieJson.saved, true);

    const favRes = await httpPostJson(`http://127.0.0.1:${sp}/${token}/libraryToggleFavorite`, {
      contentId: "mz_movies_101",
      title: "Película Persistencia",
      poster: "https://image.tmdb.org/t/p/w342/test.jpg",
      contentType: "movie",
      source: "catalog",
    });
    assert.equal(favRes.status, 200);
    assert.equal(JSON.parse(favRes.body).isFavorite, true);

    // Clean exit on stdin EOF
    const exitCode = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("sidecar did not exit on stdin EOF")), 4000);
      child.once("exit", (code) => { clearTimeout(t); resolve(code); });
      child.stdin.end();
    });
    assert.equal(exitCode, 0, "sidecar should exit cleanly with code 0");

    // Restart sidecar against same XUPER_USERDATA_DIR and verify SQLite persistence
    const child2 = spawn(sidecarExe, [], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: Object.assign({}, process.env, {
        XUPER_API_TOKEN: token,
        XUPER_SERVICE_PORT: "0",
        XUPER_RELAY_PORT: "0",
        XUPER_USERDATA_DIR: tmpData,
        XUPER_DATA_DIR: tmpData,
        XUPER_SERVICE_DIR: path.join(root, "data", "resources", "app", "service"),
        XUPER_FFMPEG_PATH: path.join(root, "src-tauri", "binaries", "ffmpeg.exe"),
        XUPER_VIDEO_PROFILE: "auto",
      }),
    });
    try {
      const ready2 = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("sidecar #2 ready timeout")), 8000);
        let buf = "";
        child2.stdout.setEncoding("utf8");
        child2.stdout.on("data", (chunk) => {
          buf += chunk;
          for (const line of buf.split(/\r?\n/)) {
            if (line.includes("XUPER_SIDECAR_READY")) { clearTimeout(timer); resolve(line); return; }
          }
        });
        child2.on("exit", (code) => { clearTimeout(timer); reject(new Error("sidecar #2 exited early: " + code)); });
      });
      const sp2 = Number((/servicePort=(\d+)/.exec(ready2) || [])[1]);
      const snap = await httpPostJson(`http://127.0.0.1:${sp2}/${token}/librarySnapshot`, {});
      assert.equal(snap.status, 200);
      const snapJson = JSON.parse(snap.body);
      assert.equal(snapJson.returnValue, true);
      assert.equal(snapJson.continueWatching.length, 1);
      assert.equal(snapJson.continueWatching[0].contentId, "mz_movies_101");
      assert.equal(snapJson.continueWatching[0].positionSec, 1245);
      assert.equal(snapJson.continueWatching[0].isFavorite, true);
      assert.equal(snapJson.favorites.length, 1);
      assert.equal(snapJson.favorites[0].contentId, "mz_movies_101");

      const exit2 = await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("sidecar #2 did not exit on stdin EOF")), 4000);
        child2.once("exit", (code) => { clearTimeout(t); resolve(code); });
        child2.stdin.end();
      });
      assert.equal(exit2, 0);
      console.log("[smoke] SQLite persistence across sidecar restart + clean shutdown OK");
    } finally {
      try { if (child2.exitCode === null) child2.kill("SIGKILL"); } catch (_) {}
    }
  } finally {
    try { blocker.close(); } catch (_) {}
    try { if (child.exitCode === null) child.kill("SIGKILL"); } catch (_) {}
    try { fs.rmSync(tmpData, { recursive: true, force: true }); } catch (_) {}
  }
}

async function runSeekRegressionTests() {
  // Minimal DOM harness to execute real desktop-controls.js seek controller end-to-end
  function makeClassList(initial) {
    const s = new Set(initial || []);
    return {
      add: (...c) => c.forEach((x) => s.add(x)),
      remove: (...c) => c.forEach((x) => s.delete(x)),
      toggle: (c, f) => (f === undefined ? (s.has(c) ? (s.delete(c), false) : (s.add(c), true)) : (f ? (s.add(c), true) : (s.delete(c), false))),
      contains: (c) => s.has(c),
    };
  }
  const byId = {};
  function makeEl(tag, id, classes) {
    const listeners = {};
    const el = {
      tagName: String(tag || "DIV").toUpperCase(),
      id: id || "",
      className: (classes || []).join(" "),
      classList: makeClassList(classes),
      style: {},
      children: [],
      textContent: "",
      _innerHTML: "",
      get innerHTML() { return this._innerHTML; },
      set innerHTML(v) {
        this._innerHTML = String(v || "");
        const re = /\bid=["']([^"']+)["']/g;
        let m;
        while ((m = re.exec(this._innerHTML)) !== null) {
          if (!byId[m[1]]) makeEl("div", m[1], []);
        }
      },
      value: "",
      disabled: false,
      paused: false,
      muted: false,
      volume: 1,
      playbackRate: 1,
      currentTime: 0,
      duration: Infinity,
      readyState: 4,
      videoWidth: 1920,
      videoHeight: 1080,
      seeking: false,
      src: "",
      __xtRawSrc: "",
      parentNode: null,
      getBoundingClientRect: () => ({ left: 0, width: 1000, top: 0, height: 20 }),
      setAttribute(k, v) { this[k] = v; },
      getAttribute(k) { return this[k] || null; },
      appendChild(c) { c.parentNode = this; this.children.push(c); if (c.id) byId[c.id] = c; return c; },
      insertBefore(c) { c.parentNode = this; this.children.unshift(c); if (c.id) byId[c.id] = c; return c; },
      contains(t) { return t === this || this.children.some((c) => c.contains && c.contains(t)); },
      querySelector(sel) {
        const m = /#([a-zA-Z0-9_-]+)/.exec(sel);
        if (m) return byId[m[1]] || null;
        const c = /^\.([a-zA-Z0-9_-]+)$/.exec(sel);
        if (c) return this.children.find((ch) => ch.classList && ch.classList.contains(c[1])) || null;
        return null;
      },
      querySelectorAll() { return []; },
      addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
      removeEventListener(ev, fn) { if (listeners[ev]) listeners[ev] = listeners[ev].filter((f) => f !== fn); },
      dispatchEvent(ev) {
        for (const fn of (listeners[ev.type] || []).slice()) fn.call(this, ev);
      },
      load() { this._loads = (this._loads || 0) + 1; },
      play() { this.paused = false; this._plays = (this._plays || 0) + 1; return Promise.resolve(); },
      pause() { this.paused = true; },
    };
    if (id) byId[id] = el;
    return el;
  }

  const screenPlayer = makeEl("div", "screen-player", ["screen", "is-active"]);
  const video = makeEl("video", "player-video", ["player-video"]);
  const vodBar = makeEl("div", "player-vod-infobar", ["is-active"]);
  const liveBar = makeEl("div", "player-infobar", []);
  const track = makeEl("div", "vod-seekbar", []);
  const bufferedEl = makeEl("div", "vod-seek-buffered", []);
  const playedEl = makeEl("div", "vod-seek-progress", []);
  const thumbEl = makeEl("div", "vod-seek-thumb", []);
  const curTimeEl = makeEl("span", "vod-time-current", []);
  const totTimeEl = makeEl("span", "vod-time-total", []);
  const statusEl = makeEl("div", "player-status", []);
  const episodesEl = makeEl("div", "player-episodes", []);
  const homeScreen = makeEl("div", "screen-home", []);
  const appRoot = makeEl("div", "app", []);
  vodBar.appendChild(track);
  vodBar.appendChild(makeEl("div", "", ["vod-bottom-row"]));
  screenPlayer.appendChild(video);
  screenPlayer.appendChild(vodBar);
  screenPlayer.appendChild(liveBar);

  const winListeners = {};
  const ctx = {
    console, setTimeout, clearTimeout, URL, Math, Number, String, Array, Object, Date, Promise, RegExp, parseInt, isFinite, isNaN, encodeURIComponent,
    localStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); } },
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    document: {
      readyState: "complete",
      body: makeEl("body"),
      getElementById: (id) => byId[id] || null,
      createElement: (tag) => makeEl(tag),
      createDocumentFragment: () => makeEl("frag"),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
    },
    xuperDesktopInfo: {
      serviceUrl: "http://127.0.0.1:8915/tok",
      relayUrl: "http://127.0.0.1:59013",
      getVideoProfile: () => Promise.resolve({ active: "auto", saved: "auto" }),
    },
    addEventListener(ev, fn) { (winListeners[ev] = winListeners[ev] || []).push(fn); },
    dispatchEvent(ev) { for (const fn of (winListeners[ev.type] || []).slice()) fn(ev); },
  };
  ctx.window = ctx;
  ctx.self = ctx;

  // Don't mount unrelated home catalog/videoteca modals in seek harness
  delete byId["screen-home"];
  delete byId["app"];
  const code = fs.readFileSync(path.join(root, "data/resources/app/ui/js/desktop-controls.js"), "utf8");
  vm.runInNewContext(code, ctx, { filename: "desktop-controls.js" });

  function fireKey(key) {
    let prevented = false, stopped = false;
    ctx.dispatchEvent({
      type: "keydown", key, altKey: false, metaKey: false, ctrlKey: false, shiftKey: false, target: video,
      preventDefault() { prevented = true; },
      stopImmediatePropagation() { stopped = true; },
    });
    return { prevented, stopped };
  }

  // Scenario 1: Relay VOD (90 min = 5400s), manual seek to 45:00 (2700s) -> ArrowRight (+5s) -> ArrowLeft (-5s)
  totTimeEl.textContent = "1:30:00";
  video.src = "http://127.0.0.1:8795/s/deadbeef.mp4";
  video.__xtRawSrc = video.src;
  video.duration = Infinity;
  video.currentTime = 12;
  // Simulate manual progress-bar drag to 50% (2700s)
  track.dispatchEvent({ type: "mousedown", clientX: 500, preventDefault() {}, stopPropagation() {} });
  ctx.dispatchEvent({ type: "mouseup", clientX: 500 });
  await new Promise((r) => setTimeout(r, 280));
  assert.match(video.src, /start=2700/, "manual progress-bar seek must set start=2700");

  // Simulate browser resetting video.currentTime to 3s after relay reload AND reporting partial remaining duration (2700s!)
  video.__xtRawSrc = video.src;
  video.currentTime = 3;
  video.duration = 2700; // partial remaining segment duration must NOT wipe start=2700!

  // Press ArrowRight (+5s -> 2708s)
  const r1 = fireKey("ArrowRight");
  assert.equal(r1.stopped, true, "ArrowRight in VOD must be handled by unified seek controller");
  await new Promise((r) => setTimeout(r, 280));
  assert.match(video.src, /start=2708/, `expected start=2708 after ArrowRight, got ${video.src}`);

  // Press ArrowLeft (-5s -> 2703s) immediately with currentTime=0
  video.__xtRawSrc = video.src;
  video.currentTime = 0;
  fireKey("ArrowLeft");
  await new Promise((r) => setTimeout(r, 280));
  assert.match(video.src, /start=2703/, `expected start=2703 after ArrowLeft, got ${video.src}`);

  // Scenario 2: Rapid ArrowRight x4 while debounce pending -> accumulates +20s in one commit (never resets to 0)
  video.__xtRawSrc = video.src;
  video.currentTime = 0;
  fireKey("ArrowRight");
  fireKey("ArrowRight");
  fireKey("ArrowRight");
  fireKey("ArrowRight");
  await new Promise((r) => setTimeout(r, 280));
  assert.match(video.src, /start=2723/, `expected start=2723 after 4 rapid ArrowRight presses, got ${video.src}`);

  // Scenario 3: Dynamic relay port (:59013) + paused state preserved
  video.paused = true;
  video._plays = 0;
  video.src = "http://127.0.0.1:59013/s/abcd1234.mp4?start=1000";
  video.__xtRawSrc = video.src;
  video.currentTime = 0;
  fireKey("ArrowRight");
  await new Promise((r) => setTimeout(r, 280));
  assert.match(video.src, /start=1005/, `expected dynamic-port start=1005, got ${video.src}`);
  assert.equal(video._plays, 0, "seeking while paused must not auto-resume playback");

  // Scenario 4: Direct MP4/HLS (non-relay) + boundaries [0, duration - 1]
  video.paused = false;
  video.src = "https://cdn.example.com/movie.mp4";
  video.__xtRawSrc = video.src;
  video.duration = 3600;
  totTimeEl.textContent = "1:00:00";
  video.currentTime = 1200;
  fireKey("ArrowRight");
  assert.equal(video.currentTime, 1205, "direct VOD ArrowRight must seek +5s immediately");
  fireKey("ArrowLeft");
  assert.equal(video.currentTime, 1200, "direct VOD ArrowLeft must seek -5s immediately");
  video.currentTime = 2;
  fireKey("ArrowLeft");
  assert.equal(video.currentTime, 0, "ArrowLeft near start must clamp to 0");
  video.currentTime = 3598;
  fireKey("ArrowRight");
  assert.equal(video.currentTime, 3599, "ArrowRight near end must clamp to duration - 1");

  // Scenario 5: Open overlay (#player-episodes.is-active) -> ArrowRight must NOT be intercepted
  episodesEl.classList.add("is-active");
  video.currentTime = 500;
  const ovRes = fireKey("ArrowRight");
  assert.equal(ovRes.stopped, false, "ArrowRight must pass through when episode overlay is open");
  assert.equal(video.currentTime, 500, "video must not seek while episode overlay is open");

  console.log("[smoke] keyboard + progress-bar seek regression tests OK (5 scenarios)");
}

function runLibraryDbTests() {
  const { LibraryDB } = require(path.join(root, "sidecar", "db.js"));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xuper-db-test-"));
  const dbPath = path.join(dir, "xupertv.db");
  let db = new LibraryDB(dbPath);
  try {
    assert.equal(db.getSchemaVersion(), 1, "initial migration should apply v1");

    // 1. Save movie progress & skip redundant ±1s writes
    const r1 = db.saveProgress({
      contentId: "mz_movies_1",
      title: "Inception",
      poster: "https://example.com/inc.jpg",
      positionSec: 600,
      durationSec: 7200,
      lastWatchedAt: 1000,
    });
    assert.equal(r1.saved, true);
    assert.equal(r1.item.completed, false);

    const rDup = db.saveProgress({
      contentId: "mz_movies_1",
      title: "Inception",
      positionSec: 601,
      durationSec: 7200,
      lastWatchedAt: 1005,
    });
    assert.equal(rDup.saved, false);
    assert.equal(rDup.skipped, true, "redundant ±1s write must be skipped");

    // 2. Series episodes: both tracked in history, Continue Watching shows latest active episode
    db.saveProgress({
      contentId: "mz_tvshows_9",
      seriesId: "mz_tvshows_9",
      episodeId: "mz_ep_901",
      seasonNumber: 1,
      episodeNumber: 1,
      title: "Dark",
      positionSec: 2980,
      durationSec: 3000, // >= 92% -> auto-completed!
      lastWatchedAt: 2000,
    });
    db.saveProgress({
      contentId: "mz_tvshows_9",
      seriesId: "mz_tvshows_9",
      episodeId: "mz_ep_902",
      seasonNumber: 1,
      episodeNumber: 2,
      title: "Dark",
      positionSec: 900,
      durationSec: 3000,
      lastWatchedAt: 3000,
    });

    const cw = db.getContinueWatching();
    assert.equal(cw.length, 2, "Continue Watching has active ep2 + movie1 (completed ep1 auto-removed)");
    assert.equal(cw[0].episodeId, "mz_ep_902", "most recently watched first");
    assert.equal(cw[1].contentId, "mz_movies_1");

    const hist = db.getWatchHistory();
    assert.equal(hist.length, 3, "Watch History retains all 3 watched records including completed ep1");
    assert.equal(hist[1].completed, true, "ep1 marked completed in Watch History");

    // 3. Manual dismiss removes from Continue Watching without deleting Watch History
    const dismiss = db.dismissContinueWatching("mz_movies_1");
    assert.equal(dismiss.removed, true);
    assert.equal(db.getContinueWatching().length, 1);
    assert.equal(db.getWatchHistory().length, 3);

    // 4. Favorites toggle & persistence across DB reopen
    assert.equal(db.toggleFavorite({ contentId: "mz_tvshows_9", title: "Dark", contentType: "series" }).isFavorite, true);
    assert.equal(db.getFavorites().length, 1);
    assert.equal(db.getContinueWatching()[0].isFavorite, true);

    db.close();
    db = new LibraryDB(dbPath);
    assert.equal(db.getSchemaVersion(), 1, "migrations must be idempotent on reopen");
    assert.equal(db.getResumePosition("mz_tvshows_9", "mz_ep_902").positionSec, 900);
    assert.equal(db.getResumePosition("mz_tvshows_9", "mz_ep_901"), null, "completed ep returns null resume");
    assert.equal(db.getFavorites().length, 1);

    // 5. Remove single history item & clear all history preserves Favorites
    db.removeHistoryItem("mz_tvshows_9::mz_ep_901");
    assert.equal(db.getWatchHistory().length, 2);
    db.clearWatchHistory();
    assert.equal(db.getWatchHistory().length, 0);
    assert.equal(db.getContinueWatching().length, 0);
    assert.equal(db.getFavorites().length, 1, "clearing history must not delete favorites");

    // 6. Legacy migration imports without duplicating
    const mig = db.migrateLegacy({
      history: [{ id: "open-sintel", title: "Sintel", position: 120, duration: 888, updatedAt: 5000 }],
      favorites: ["open-sintel", "mz_tvshows_9"],
    });
    assert.equal(mig.importedHistory, 1);
    assert.equal(mig.importedFavorites, 1, "existing favorite must not duplicate");

    console.log("[smoke] SQLite LibraryDB unit tests OK (migrations, dedup, completion, history, favorites)");
  } finally {
    try { db.close(); } catch (_) {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  }
}

run().catch((err) => {
  console.error("[smoke] FAIL:", err && err.stack || err);
  process.exit(1);
});
