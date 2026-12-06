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
const svc = require("../data/resources/app/service/index.js");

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
}

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try { dlna && dlna.shutdown && dlna.shutdown(); } catch (_) {}
  try { svc && svc.shutdown && svc.shutdown(); } catch (_) {}
  realExit(0);
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
// Exit cleanly if parent Tauri process closes stdin pipe
process.stdin.resume();
process.stdin.on("end", shutdown);
process.stdin.on("close", shutdown);

Promise.resolve(svc && svc.ready).then(() => {
  process.stdout.write("XUPER_SIDECAR_READY\n");
}).catch(err => {
  log("sidecar ready error", err);
  realExit(1);
});
