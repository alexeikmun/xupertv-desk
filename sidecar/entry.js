"use strict";
const fs = require("node:fs");
const path = require("node:path");
const realExit = process.exit.bind(process);

const userDataDir = process.env.XUPER_USERDATA_DIR || process.cwd();
fs.mkdirSync(userDataDir, { recursive: true });
const logPath = path.join(userDataDir, "desktop.log");

function log() {
  const line = "[XuperTV-Sidecar] " + Array.from(arguments).map(x => String(x && x.stack || x)).join(" ") + "\n";
  try { fs.appendFile(logPath, line, "utf8", () => {}); } catch (_) {}
  try { console.log(line.trim()); } catch (_) {}
}

process.on("uncaughtException", err => log("uncaughtException", err));
process.on("unhandledRejection", err => log("unhandledRejection", err));

const DesktopDlna = require("../data/resources/app/desktop-dlna");
const dlna = new DesktopDlna({ log, ffmpegPath: process.env.XUPER_FFMPEG_PATH || "" });
const { LibraryDB } = require("./db");
let libraryDb = null;
try {
  libraryDb = new LibraryDB(path.join(userDataDir, "xupertv.db"));
  log("SQLite library ready (" + libraryDb.driver + ", schema v" + libraryDb.getSchemaVersion() + ")");
} catch (err) {
  log("SQLite init failed:", err);
}
const svc = require("../data/resources/app/service/index.js");

function registerDbMethod(name, handler) {
  svc.service.register(name, msg => {
    if (!libraryDb) {
      msg.respond({ returnValue: false, errorText: "Base de datos local no disponible" });
      return;
    }
    try {
      const data = handler((msg && msg.payload) || {});
      msg.respond(Object.assign({ returnValue: true }, data || {}));
    } catch (err) {
      msg.respond({ returnValue: false, errorText: (err && err.message) || String(err) });
    }
  });
}

if (svc && svc.service && typeof svc.service.register === "function") {
  svc.service.register("dlnaDiscover", msg => {
    dlna.discover()
      .then(devices => msg.respond({ returnValue: true, devices: devices || [] }))
      .catch(err => msg.respond({ returnValue: false, errorText: err && err.message || String(err) }));
  });
  svc.service.register("dlnaCast", msg => {
    dlna.castWithDevice((msg && msg.payload) || {})
      .then(res => msg.respond(Object.assign({ returnValue: true }, res || {})))
      .catch(err => msg.respond({ returnValue: false, errorText: err && err.message || String(err) }));
  });
  svc.service.register("dlnaStop", msg => {
    dlna.stop(true)
      .then(res => msg.respond(Object.assign({ returnValue: true }, res || {})))
      .catch(err => msg.respond({ returnValue: false, errorText: err && err.message || String(err) }));
  });

  // SQLite Library: Continue Watching, Watch History, Favorites
  registerDbMethod("librarySnapshot", () => libraryDb.getSnapshot());
  registerDbMethod("librarySaveProgress", p => libraryDb.saveProgress(p));
  registerDbMethod("libraryContinueWatching", p => ({
    items: libraryDb.getContinueWatching(p.limit),
  }));
  registerDbMethod("libraryDismissContinue", p => libraryDb.dismissContinueWatching(p.watchKey));
  registerDbMethod("libraryHistory", p => ({
    items: libraryDb.getWatchHistory(p.limit, p.offset),
  }));
  registerDbMethod("libraryRemoveHistory", p => libraryDb.removeHistoryItem(p.watchKey));
  registerDbMethod("libraryClearHistory", () => libraryDb.clearWatchHistory());
  registerDbMethod("libraryResumePosition", p => ({
    item: libraryDb.getResumePosition(p.contentId, p.episodeId),
  }));
  registerDbMethod("libraryToggleFavorite", p => libraryDb.toggleFavorite(p));
  registerDbMethod("librarySetFavorite", p => libraryDb.setFavorite(p, Boolean(p.isFavorite)));
  registerDbMethod("libraryFavorites", p => ({
    items: libraryDb.getFavorites(p.limit),
  }));
  registerDbMethod("libraryMigrateLegacy", p => libraryDb.migrateLegacy(p));
}

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try { dlna && dlna.shutdown && dlna.shutdown(); } catch (_) {}
  try { svc && svc.shutdown && svc.shutdown(); } catch (_) {}
  try { libraryDb && libraryDb.close && libraryDb.close(); } catch (_) {}
  realExit(0);
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
// Exit cleanly if parent Tauri process closes stdin pipe
process.stdin.resume();
process.stdin.on("end", shutdown);
process.stdin.on("close", shutdown);

Promise.all([
  Promise.resolve(svc && svc.ready),
  Promise.resolve(svc && svc.relayReady)
]).then(([svcPort, relayPort]) => {
  const sp = Number(svcPort) || Number(process.env.XUPER_SERVICE_PORT) || 8915;
  const rp = Number(relayPort) || (svc && svc.relayPort && svc.relayPort()) || Number(process.env.XUPER_RELAY_PORT) || 8795;
  process.stdout.write(`XUPER_SIDECAR_READY servicePort=${sp} relayPort=${rp}\n`);
}).catch(err => {
  log("sidecar ready error", err);
  realExit(1);
});
