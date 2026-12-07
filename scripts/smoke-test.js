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
    "data/resources/app/ui/js/google-player.js",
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

  // 1d. Series Auto-Next Episode + Skip Intro regression tests (google-player.js)
  runSeriesPlayerFeatureTests();

  // 1d2. Fullscreen HUD auto-hide regression tests (desktop-controls + touch-and-back + google-player)
  runFullscreenHudHideTests();

  // 1e. Audio-Video synchronization regression tests (real FFmpeg flash-vs-beep measurement)
  runAvSyncRegressionTests();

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

function runSeriesPlayerFeatureTests() {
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
      classList: makeClassList(classes),
      style: {},
      children: [],
      textContent: "",
      title: "",
      value: "100",
      paused: false,
      muted: false,
      volume: 1,
      playbackRate: 1,
      currentTime: 0,
      duration: 1500,
      readyState: 4,
      videoWidth: 1920,
      videoHeight: 1080,
      src: "https://cdn.example.com/ep1.mp4",
      __xtRawSrc: "https://cdn.example.com/ep1.mp4",
      buffered: { length: 0, start: () => 0, end: () => 0 },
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
      getBoundingClientRect: () => ({ left: 0, width: 1000, top: 0, height: 20 }),
      setAttribute(k, v) { this[k] = v; },
      getAttribute(k) { return this[k] || null; },
      appendChild(c) { this.children.push(c); if (c.id) byId[c.id] = c; return c; },
      querySelectorAll() { return []; },
      addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
      dispatchEvent(ev) { for (const fn of (listeners[ev.type] || []).slice()) fn.call(this, ev); },
      play() { this.paused = false; return Promise.resolve(); },
      pause() { this.paused = true; },
      load() {},
    };
    if (id) byId[id] = el;
    return el;
  }

  const screenPlayer = makeEl("div", "screen-player", ["screen", "is-active"]);
  const video = makeEl("video", "player-video", ["player-video"]);
  screenPlayer.appendChild(video);

  let bridgeState = {
    screen: "player",
    mode: "vod",
    title: "Movie Only",
    episodeUid: "m1|",
    episodeLabel: "",
    hasNextEpisode: false,
    isSeries: false,
    isAnimeOrKids: false,
    catalogDuration: 5400,
  };
  let nextCalls = 0;

  const timers = [];
  const winListeners = {};
  const lsMap = {};
  const ctx = {
    console, URL, Math, Number, String, Array, Object, Date, Promise, RegExp, parseInt, isFinite, isNaN,
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    localStorage: {
      getItem: (k) => (k in lsMap ? lsMap[k] : null),
      setItem: (k, v) => { lsMap[k] = String(v); },
    },
    document: {
      readyState: "complete",
      body: makeEl("body"),
      fullscreenElement: null,
      getElementById: (id) => byId[id] || null,
      createElement: (tag) => makeEl(tag),
      querySelectorAll: () => [],
      addEventListener() {},
    },
    navigator: {},
    __xuperPlayerBridge: {
      getState: () => bridgeState,
      nextEpisode: () => { nextCalls++; },
    },
    addEventListener(ev, fn) { (winListeners[ev] = winListeners[ev] || []).push(fn); },
    dispatchEvent(ev) { for (const fn of (winListeners[ev.type] || []).slice()) fn(ev); },
  };
  ctx.window = ctx;
  ctx.self = ctx;

  const gpCode = fs.readFileSync(path.join(root, "data/resources/app/ui/js/google-player.js"), "utf8");
  vm.runInNewContext(gpCode, ctx, { filename: "google-player.js" });

  // Helper to simulate real playback ticks so phase becomes PLAYING and maxPlayedSec advances
  function tickPlay(sec) {
    video.currentTime = sec;
    video.dispatchEvent({ type: "timeupdate" });
    video.currentTime = sec + 1;
    video.dispatchEvent({ type: "timeupdate" });
    video.currentTime = sec + 2;
    video.dispatchEvent({ type: "timeupdate" });
    video.currentTime = sec;
    ctx.XuperGooglePlayer.sync();
  }

  // 1. Movie: Skip Intro hidden, Auto-Next hidden
  ctx.XuperGooglePlayer.sync();
  tickPlay(10);
  assert.equal(byId["gp-skip-intro"].classList.contains("is-shown"), false, "movie must not show Skip Intro");
  assert.equal(byId["gp-btn-autonext"].classList.contains("is-shown"), false, "movie must not show Auto-Next toggle");

  // 2. TV Series: Skip Intro (+60s) appears, S key jumps +60s and hides pill
  bridgeState = {
    screen: "player",
    mode: "vod",
    title: "Dark",
    episodeUid: "s1|e1",
    episodeLabel: "T1 · Cap. 1",
    hasNextEpisode: true,
    nextEpisodeLabel: "T1 · Cap. 2",
    nextEpisodeTitle: "Mentiras",
    isSeries: true,
    isAnimeOrKids: false,
    catalogDuration: 1500,
  };
  ctx.XuperGooglePlayer.sync();
  tickPlay(15);
  assert.equal(byId["gp-skip-intro"].classList.contains("is-shown"), true, "series must show Skip Intro at 15s");
  assert.equal(byId["gp-skip-intro-delta"].textContent, "+60s");
  assert.equal(byId["gp-btn-autonext"].classList.contains("is-shown"), true, "series must show Auto-Next toggle");

  // Press 'S' to trigger Skip Intro -> seeks to 75s and hides pill
  ctx.dispatchEvent({
    type: "keydown", key: "s", target: video,
    preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {},
  });
  assert.equal(video.currentTime, 75, "Skip Intro must seek +60s for TV series");
  assert.equal(byId["gp-skip-intro"].classList.contains("is-shown"), false, "Skip Intro must hide after skipping");

  // 3. Up Next countdown appears in final 15s; Cancel blocks auto-advance
  tickPlay(1490);
  assert.equal(byId["gp-upnext-card"].classList.contains("is-shown"), true, "Up Next card must show with <=15s remaining");
  assert.equal(byId["gp-upnext-title"].textContent, "T1 · Cap. 2");
  assert.equal(byId["gp-upnext-sub"].textContent, "Mentiras");

  ctx.XuperGooglePlayer.cancelUpNext();
  assert.equal(byId["gp-upnext-card"].classList.contains("is-shown"), false, "Cancel must hide Up Next card");
  video.currentTime = 1499.5;
  ctx.XuperGooglePlayer.sync();
  assert.equal(nextCalls, 0, "Cancelled Up Next must not auto-advance");

  // 4. Anime episode: Skip Intro defaults to +85s; uncancelled credits auto-advance at <1s remaining
  bridgeState = {
    screen: "player",
    mode: "vod",
    title: "Attack on Titan",
    episodeUid: "a1|e2",
    episodeLabel: "Cap. 2",
    hasNextEpisode: true,
    nextEpisodeLabel: "Cap. 3",
    nextEpisodeTitle: "Una luz tenue",
    isSeries: true,
    isAnimeOrKids: true,
    catalogDuration: 1440,
  };
  video.duration = 1440;
  ctx.XuperGooglePlayer.sync();
  tickPlay(20);
  assert.equal(byId["gp-skip-intro-delta"].textContent, "+85s", "anime Skip Intro must default to +85s");
  ctx.XuperGooglePlayer.skipIntro();
  assert.equal(video.currentTime, 105, "anime Skip Intro must jump 20 + 85 = 105s");

  // Advance near end without cancel -> auto-next fires
  tickPlay(1430);
  assert.equal(byId["gp-upnext-card"].classList.contains("is-shown"), true);
  video.currentTime = 1439.5;
  ctx.XuperGooglePlayer.sync();
  assert.equal(nextCalls, 1, "Auto-Next ON must auto-advance at end of episode");

  // 5. Toggle Auto-Next OFF persists to localStorage and prevents auto-advance
  ctx.XuperGooglePlayer.toggleAutoNext();
  assert.equal(ctx.XuperGooglePlayer.getAutoNext(), false);
  assert.equal(lsMap["gp_auto_next_v1"], "0");
  ctx.XuperGooglePlayer.resetEpisode("a1|e3");
  tickPlay(1430);
  video.currentTime = 1439.5;
  ctx.XuperGooglePlayer.sync();
  assert.equal(nextCalls, 1, "Auto-Next OFF must not auto-advance");

  console.log("[smoke] Series Auto-Next Episode + Skip Intro tests OK (5 scenarios)");
}

function runFullscreenHudHideTests() {
  function makeClassList(initial) {
    const s = new Set(initial || []);
    return {
      add(...cs) { cs.forEach((c) => s.add(c)); },
      remove(...cs) { cs.forEach((c) => s.delete(c)); },
      contains(c) { return s.has(c); },
      toggle(c, force) {
        const on = force === undefined ? !s.has(c) : !!force;
        if (on) s.add(c); else s.delete(c);
        return on;
      },
    };
  }
  function makeEl(id, classes) {
    const ls = {};
    return {
      id: id || "",
      className: "",
      dataset: {},
      style: {},
      textContent: "",
      innerHTML: "",
      children: [],
      classList: makeClassList(classes),
      appendChild(c) { this.children.push(c); return c; },
      insertBefore(c) { this.children.unshift(c); return c; },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      addEventListener(ev, fn) { (ls[ev] = ls[ev] || []).push(fn); },
      dispatchEvent(ev) { for (const fn of (ls[ev.type] || []).slice()) fn(ev); },
      getBoundingClientRect() { return { left: 0, width: 1000, top: 0, height: 40 }; },
      setAttribute() {},
    };
  }

  // 1. touch-and-back.js must hide #stv-global-back when player-hud-hidden or gp-vod-active
  const appEl = makeEl("app");
  const playerEl = makeEl("screen-player", ["is-active"]);
  const bodyEl = makeEl("body");
  const byId = { app: appEl, "screen-player": playerEl };
  let syncTick = null;
  const tbCtx = {
    console,
    navigator: { maxTouchPoints: 0 },
    localStorage: { getItem: () => null, setItem() {} },
    setInterval(fn) { syncTick = fn; return 1; },
    clearInterval() {},
    addEventListener() {},
    KeyboardEvent: function (t, o) { return Object.assign({ type: t }, o); },
    document: {
      readyState: "complete",
      body: bodyEl,
      getElementById: (id) => byId[id] || (appEl.children.find((c) => c.id === id) || null),
      createElement: () => makeEl(""),
      querySelector: () => null,
      addEventListener() {},
      dispatchEvent() {},
    },
  };
  tbCtx.window = tbCtx;
  vm.runInNewContext(fs.readFileSync(path.join(root, "data/resources/app/ui/js/touch-and-back.js"), "utf8"), tbCtx, { filename: "touch-and-back.js" });
  const backBtn = appEl.children.find((c) => c.id === "stv-global-back");
  assert.ok(backBtn, "stv-global-back must mount");
  assert.equal(backBtn.classList.contains("is-visible"), true, "visible while Live TV HUD is shown");
  bodyEl.classList.add("player-hud-hidden");
  playerEl.classList.add("player-hud-hidden");
  syncTick();
  assert.equal(backBtn.classList.contains("is-visible"), false, "must hide when player-hud-hidden");
  bodyEl.classList.remove("player-hud-hidden");
  playerEl.classList.remove("player-hud-hidden");
  bodyEl.classList.add("gp-vod-active");
  syncTick();
  assert.equal(backBtn.classList.contains("is-visible"), false, "must hide when gp-vod-active");

  // 2. desktop-controls.js legacy VOD HUD must clear BOTH is-visible & dpb-mouse-visible and set player-hud-hidden
  const timers = [];
  let nextTid = 1;
  const byId2 = {};
  function makeEl2(id, classes) {
    const el = makeEl(id, classes);
    let _html = "";
    Object.defineProperty(el, "innerHTML", {
      get() { return _html; },
      set(v) {
        _html = String(v || "");
        const re = /id=["']([^"']+)["']/g;
        let m;
        while ((m = re.exec(_html)) !== null) {
          if (!byId2[m[1]]) makeEl2(m[1], []);
        }
      },
    });
    el.appendChild = function (c) { c.parentNode = this; this.children.push(c); if (c.id) byId2[c.id] = c; return c; };
    el.insertBefore = function (c) { c.parentNode = this; this.children.unshift(c); if (c.id) byId2[c.id] = c; return c; };
    el.querySelector = function (sel) {
      const m = /#([a-zA-Z0-9_-]+)/.exec(sel);
      if (m) return byId2[m[1]] || null;
      const c = /^\.([a-zA-Z0-9_-]+)$/.exec(sel);
      if (c) return this.children.find((ch) => ch.classList && ch.classList.contains(c[1])) || null;
      return null;
    };
    if (id) byId2[id] = el;
    return el;
  }
  const p2 = makeEl2("screen-player", ["screen", "is-active"]);
  const vodBar = makeEl2("player-vod-infobar", ["is-active"]);
  const liveBar = makeEl2("player-infobar", []);
  const topTools = makeEl2("top-tools", ["desktop-player-tools"]);
  const video = makeEl2("player-video", ["player-video"]);
  video.paused = false;
  video.duration = 7200;
  video.currentTime = 100;
  video.src = "http://127.0.0.1:8795/s/abcd1234.mp4";
  video.__xtRawSrc = video.src;
  const track2 = makeEl2("vod-seekbar", []);
  makeEl2("vod-seek-buffered", []);
  makeEl2("vod-seek-progress", []);
  makeEl2("vod-seek-thumb", []);
  makeEl2("vod-time-current", []);
  makeEl2("vod-time-total", []);
  makeEl2("player-status", []);
  makeEl2("player-episodes", []);
  makeEl2("vod-infobar-title", []);
  makeEl2("vod-infobar-poster", []);
  vodBar.appendChild(track2);
  vodBar.appendChild(makeEl2("", ["vod-bottom-row"]));
  p2.appendChild(topTools);
  p2.appendChild(video);
  p2.appendChild(vodBar);
  p2.appendChild(liveBar);
  const body2 = makeEl2("body", []);
  const dcCtx = {
    console, URL, CustomEvent: function (t, o) { return Object.assign({ type: t }, o); },
    setTimeout(fn, ms) { const id = nextTid++; timers.push({ id, fn, ms, cleared: false }); return id; },
    clearTimeout(id) { const t = timers.find((x) => x.id === id); if (t) t.cleared = true; },
    setInterval: () => 1, clearInterval() {},
    fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }),
    localStorage: { getItem: () => null, setItem() {} },
    requestAnimationFrame: () => 1,
    document: {
      readyState: "complete",
      body: body2,
      getElementById: (id) => byId2[id] || null,
      createElement: () => makeEl2("", []),
      createDocumentFragment: () => makeEl2("", []),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
    },
    xuperDesktopInfo: { serviceUrl: "http://127.0.0.1:8915/tok", relayUrl: "http://127.0.0.1:59013" },
    addEventListener() {}, dispatchEvent() {},
  };
  dcCtx.window = dcCtx;
  dcCtx.self = dcCtx;
  vm.runInNewContext(fs.readFileSync(path.join(root, "data/resources/app/ui/js/desktop-controls.js"), "utf8"), dcCtx, { filename: "desktop-controls.js" });
  dcCtx.__xuperShowLegacyHud();
  assert.equal(vodBar.classList.contains("is-visible"), true);
  assert.equal(vodBar.classList.contains("dpb-mouse-visible"), true);
  assert.equal(p2.classList.contains("player-hud-hidden"), false);
  const hideT = timers.filter((t) => !t.cleared && t.ms === 3600).pop();
  assert.ok(hideT, "legacy HUD must schedule 3600ms auto-hide timer");
  hideT.fn();
  assert.equal(vodBar.classList.contains("is-visible"), false, "auto-hide must clear is-visible on vodBar");
  assert.equal(vodBar.classList.contains("dpb-mouse-visible"), false, "auto-hide must clear dpb-mouse-visible on vodBar");
  assert.equal(topTools.classList.contains("is-visible"), false, "auto-hide must clear is-visible on topTools");
  assert.equal(p2.classList.contains("player-hud-hidden"), true, "auto-hide must set player-hud-hidden on screen-player");
  assert.equal(body2.classList.contains("player-hud-hidden"), true, "auto-hide must set player-hud-hidden on body");

  // 3. CSS guards for gp-vod-active + player-hud-hidden
  const gpCss = fs.readFileSync(path.join(root, "data/resources/app/ui/css/google-player.css"), "utf8");
  const dpCss = fs.readFileSync(path.join(root, "data/resources/app/ui/css/desktop-patches.css"), "utf8");
  assert.ok(gpCss.includes("body.gp-vod-active #stv-global-back"), "google-player.css must hide #stv-global-back");
  assert.ok(gpCss.includes("body.gp-vod-active .desktop-player-tools"), "google-player.css must hide .desktop-player-tools");
  assert.ok(dpCss.includes("body.player-hud-hidden #stv-global-back"), "desktop-patches.css must hide #stv-global-back when HUD hidden");
  assert.ok(dpCss.includes("#screen-player.player-hud-hidden .player-vod-infobar"), "desktop-patches.css must hide vod bar when HUD hidden");
  console.log("[smoke] Fullscreen HUD auto-hide regression tests OK");
}

function runAvSyncRegressionTests() {
  const ffmpegExe = path.join(root, "src-tauri", "binaries", "ffmpeg.exe");
  if (!fs.existsSync(ffmpegExe)) return;

  // Verify buildArgs directly without binding a duplicate relay port
  process.env.XUPER_RELAY_PORT = "0";
  const relayMod = require(path.join(root, "data", "resources", "app", "service", "ffmpeg-relay.js"));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xuper-avsync-"));
  try {
    const aacArgs = relayMod.buildArgs({ url: "sample.ts", hevc: true }, 5.5, 0, { aac: true, viaProxy: false }, "mp4");
    assert.ok(aacArgs.includes("-avoid_negative_ts") && aacArgs.includes("make_zero"), "AAC relay must include -avoid_negative_ts make_zero");
    assert.ok(!aacArgs.some((x) => String(x).includes("negative_cts_offsets")), "empty_moov fMP4 must not use negative_cts_offsets");
    assert.ok(!aacArgs.includes("-frag_duration"), "frag_keyframe must not mix conflicting -frag_duration");
    assert.ok(aacArgs.includes("+genpts+discardcorrupt"), "relay must enable +genpts+discardcorrupt");

    // Generate 14s B-frame MPEG-TS (GOP=72=3s, non-zero PTS +36000s) with white flash + 1kHz beep every 2s
    const tsIn = path.join(dir, "sync.ts");
    execFileSync(ffmpegExe, [
      "-y", "-hide_banner", "-loglevel", "error",
      "-f", "lavfi", "-i", "color=c=black:s=160x90:r=24:d=14,geq=lum='if(gte(mod(T+0.001,2),0)*lt(mod(T+0.001,2),0.09)*gt(T,1),255,0)':cb=128:cr=128",
      "-f", "lavfi", "-i", "aevalsrc='if(gte(mod(t+0.001,2),0)*lt(mod(t+0.001,2),0.09)*gt(t,1),0.8*sin(2*PI*1000*t),0)':s=48000:d=14:c=stereo",
      "-c:v", "libx264", "-preset", "ultrafast", "-bf", "3", "-g", "72", "-keyint_min", "72", "-sc_threshold", "0",
      "-c:a", "aac", "-ar", "48000", "-ac", "2", "-b:a", "128k",
      "-output_ts_offset", "36000",
      "-f", "mpegts", tsIn,
    ], { stdio: "pipe" });

    function measureSyncMs(mp4Path) {
      const { spawnSync } = require("node:child_process");
      const vp = spawnSync(ffmpegExe, [
        "-hide_banner", "-loglevel", "info", "-i", mp4Path,
        "-vf", "scale=16:16,showinfo", "-vsync", "0", "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1",
      ], { maxBuffer: 20 * 1024 * 1024 });
      const ptsList = [];
      const vErr = vp.stderr.toString("utf8");
      const rePts = /pts_time:([0-9.\-]+)/g;
      let m;
      while ((m = rePts.exec(vErr)) !== null) ptsList.push(parseFloat(m[1]));
      const flashes = [];
      let prevB = false;
      for (let i = 0; i < ptsList.length; i++) {
        const off = i * 256;
        if (off + 256 > vp.stdout.length) break;
        let sum = 0;
        for (let k = 0; k < 256; k++) sum += vp.stdout[off + k];
        const bright = (sum / 256) > 120;
        if (bright && !prevB) flashes.push(ptsList[i]);
        prevB = bright;
      }

      const ap = spawnSync(ffmpegExe, [
        "-hide_banner", "-loglevel", "info", "-i", mp4Path,
        "-af", "ashowinfo", "-f", "s16le", "-ac", "1", "-ar", "48000", "pipe:1",
      ], { maxBuffer: 20 * 1024 * 1024 });
      const aErr = ap.stderr.toString("utf8");
      const mA = /pts_time:([0-9.\-]+)/.exec(aErr);
      const aStart = mA ? parseFloat(mA[1]) : 0;
      const beeps = [];
      let prevL = false;
      const pcm = ap.stdout;
      for (let s = 0; s + 240 <= pcm.length / 2; s += 240) {
        let peak = 0;
        for (let j = 0; j < 240; j++) {
          const val = Math.abs(pcm.readInt16LE((s + j) * 2));
          if (val > peak) peak = val;
        }
        const loud = peak > 4000;
        if (loud && !prevL) beeps.push(aStart + s / 48000);
        prevL = loud;
      }
      assert.ok(flashes.length >= 2 && beeps.length >= 2, `expected flashes/beeps, got ${flashes.length}/${beeps.length}`);
      return flashes.filter((f) => f > 1.0).map((f) => {
        const nearest = beeps.reduce((best, b) => (Math.abs(b - f) < Math.abs(best - f) ? b : best), beeps[0]);
        return Math.round((nearest - f) * 1000 * 10) / 10;
      });
    }

    for (const ss of [0, 4.1, 5.5]) {
      const args = relayMod.buildArgs({ url: tsIn, hevc: false }, ss, 0, { aac: true, viaProxy: false }, "mp4");
      const outPath = path.join(dir, `out_${ss}.mp4`);
      const mp4Buf = execFileSync(ffmpegExe, args, { maxBuffer: 20 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
      fs.writeFileSync(outPath, mp4Buf);
      const errs = measureSyncMs(outPath);
      assert.ok(errs.length >= 2, `need >=2 measured flashes at ss=${ss}`);
      for (const eMs of errs) {
        assert.ok(Math.abs(eMs) <= 60, `A/V sync error too large at ss=${ss}: ${eMs}ms (errs=${JSON.stringify(errs)})`);
      }
    }
    console.log("[smoke] FFmpeg A/V sync regression tests OK (start=0, seek=4.1s, seek=5.5s all within <=60ms)");
  } finally {
    try { relayMod.close(); } catch (_) {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  }
}

run().catch((err) => {
  console.error("[smoke] FAIL:", err && err.stack || err);
  process.exit(1);
});
