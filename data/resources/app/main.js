"use strict";
const { app, BrowserWindow, dialog, shell, ipcMain, screen, nativeImage } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const crypto = require("node:crypto");

const VALID_VIDEO_PROFILES = ["auto", "nvidia", "amd_intel", "opengl", "low_end"];
const gpuProfilePath = path.join(app.getPath("userData"), "gpu-profile.json");
function readVideoProfile() {
  try {
    const raw = JSON.parse(fs.readFileSync(gpuProfilePath, "utf8"));
    const p = String(raw && raw.profile || "auto").trim();
    if (VALID_VIDEO_PROFILES.includes(p)) return p;
  } catch (_) {}
  return "auto";
}
function writeVideoProfile(profile) {
  const safe = VALID_VIDEO_PROFILES.includes(profile) ? profile : "auto";
  try {
    fs.mkdirSync(path.dirname(gpuProfilePath), { recursive: true });
    fs.writeFileSync(gpuProfilePath, JSON.stringify({ profile: safe, updatedAt: Date.now() }, null, 2), "utf8");
  } catch (_) {}
  return safe;
}

const activeVideoProfile = readVideoProfile();
if (activeVideoProfile === "nvidia") {
  app.commandLine.appendSwitch("use-angle", "d3d11");
  app.commandLine.appendSwitch("enable-gpu-compositing");
  app.commandLine.appendSwitch("enable-accelerated-video-decode");
  app.commandLine.appendSwitch("enable-features", "D3D11VideoDecoder");
} else if (activeVideoProfile === "amd_intel") {
  app.commandLine.appendSwitch("use-angle", "d3d11");
  app.commandLine.appendSwitch("enable-gpu-compositing");
  app.commandLine.appendSwitch("enable-accelerated-video-decode");
  app.commandLine.appendSwitch("enable-features", "D3D11VideoDecoder");
} else if (activeVideoProfile === "opengl") {
  app.commandLine.appendSwitch("use-angle", "gl");
  app.commandLine.appendSwitch("enable-gpu-compositing");
  app.commandLine.appendSwitch("enable-accelerated-video-decode");
} else if (activeVideoProfile === "low_end") {
  app.commandLine.appendSwitch("disable-accelerated-video-decode");
  app.commandLine.appendSwitch("disable-gpu-vsync");
  app.commandLine.appendSwitch("use-angle", "swiftshader");
} else {
  app.commandLine.appendSwitch("use-angle", "d3d11");
  app.commandLine.appendSwitch("enable-gpu-compositing");
  app.commandLine.appendSwitch("enable-accelerated-video-decode");
  app.commandLine.appendSwitch("enable-features", "D3D11VideoDecoder,MediaFoundationVideoDecoder");
}
app.commandLine.appendSwitch("disk-cache-size", "268435456");
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-background-timer-throttling");

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();
else {
  let mainWindow = null;
  let desktopService = null;
  let quitting = false;
  let dlnaController = null;
  const userDataDir = app.getPath("userData");
  fs.mkdirSync(userDataDir, { recursive: true });
  const logPath = path.join(userDataDir, "desktop.log");
  const windowConfigPath = path.join(userDataDir, "window-settings.json");
  let windowSaveTimer = null;

  function readWindowConfig() {
    try {
      const value = JSON.parse(fs.readFileSync(windowConfigPath, "utf8"));
      return {
        width: Number(value.width) || 1600,
        height: Number(value.height) || 900,
        maximized: value.maximized !== false
      };
    } catch (_) {
      return { width: 1600, height: 900, maximized: true };
    }
  }
  let windowConfig = readWindowConfig();
  function saveWindowConfig(patch) {
    windowConfig = Object.assign({}, windowConfig, patch || {});
    try { fs.writeFileSync(windowConfigPath, JSON.stringify(windowConfig, null, 2), "utf8"); }
    catch (e) { log("No se pudo guardar ventana:", e.message); }
  }
  function saveCurrentWindowBounds() {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMaximized() || mainWindow.isFullScreen()) return;
    const bounds = mainWindow.getBounds();
    saveWindowConfig({ width: bounds.width, height: bounds.height, maximized: false });
  }
  function log() {
    const line = "[XuperTV-3.1.96-PC] " + Array.from(arguments).map(x => String(x && x.stack || x)).join(" ") + "\n";
    try { fs.appendFile(logPath, line, "utf8", () => {}); } catch (_) {}
    try { console.log(line.trim()); } catch (_) {}
  }

  process.env.XUPER_USERDATA_DIR = userDataDir;
  process.env.XUPER_VIDEO_PROFILE = activeVideoProfile;
  process.env.XUPER_SERVICE_PORT = process.env.XUPER_SERVICE_PORT || "8915";
  process.env.XUPER_RELAY_PORT = process.env.XUPER_RELAY_PORT || "8795";
  // Clave nueva en cada arranque: sin ella la API local rechaza cualquier petición.
  const apiToken = crypto.randomBytes(32).toString("hex");
  process.env.XUPER_API_TOKEN = apiToken;
  const serviceUrl = "http://127.0.0.1:" + process.env.XUPER_SERVICE_PORT + "/" + apiToken;
  if (!process.env.XUPER_FFMPEG_PATH) {
    try {
      const ffmpegPath = require("ffmpeg-static");
      if (ffmpegPath && fs.existsSync(ffmpegPath)) process.env.XUPER_FFMPEG_PATH = ffmpegPath;
    } catch (_) {}
  }
  process.on("uncaughtException", err => log("uncaughtException", err));
  process.on("unhandledRejection", err => log("unhandledRejection", err));

  function waitForService(timeoutMs) {
    const started = Date.now();
    return new Promise((resolve, reject) => {
      function check() {
        const req = http.get(serviceUrl + "/ping?q=%7B%7D", res => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", chunk => (body += chunk));
          res.on("end", () => {
            try {
              const value = JSON.parse(body);
              if (value && value.returnValue) return resolve(value);
            } catch (_) {}
            retry();
          });
        });
        req.on("error", retry);
        req.setTimeout(900, () => req.destroy());
      }
      function retry() {
        if (Date.now() - started > timeoutMs) {
          return reject(new Error("El servicio local 3.1.96 no inició en el puerto " + process.env.XUPER_SERVICE_PORT));
        }
        setTimeout(check, 250);
      }
      check();
    });
  }

  async function createWindow() {
    const savedWidth = Math.max(960, Math.min(7680, Number(windowConfig.width) || 1600));
    const savedHeight = Math.max(540, Math.min(4320, Number(windowConfig.height) || 900));
    mainWindow = new BrowserWindow({
      width: savedWidth,
      height: savedHeight,
      minWidth: 960,
      minHeight: 540,
      resizable: true,
      maximizable: true,
      show: false,
      backgroundColor: "#000000",
      title: "Super TV para Windows",
      autoHideMenuBar: true,
      icon: nativeImage.createEmpty(),
      webPreferences: {
        preload: path.join(__dirname, "preload.js"),
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true
      }
    });
    mainWindow.webContents.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown") return;
      const ctrlEnter = !!input.control && input.key === "Enter";
      if (input.key === "F11" || ctrlEnter) {
        event.preventDefault();
        mainWindow.setFullScreen(!mainWindow.isFullScreen());
      }
    });
    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:/i.test(url)) shell.openExternal(url).catch(err => log("openExternal", err));
      return { action: "deny" };
    });
    mainWindow.webContents.on("will-navigate", (event, url) => {
      if (!url.startsWith("file://")) event.preventDefault();
    });
    let shown = false;
    function revealWindow(reason) {
      if (shown || !mainWindow || mainWindow.isDestroyed()) return;
      shown = true;
      log("mostrando ventana (" + reason + ")");
      if (windowConfig.maximized !== false) mainWindow.maximize();
      else mainWindow.center();
      mainWindow.show();
      mainWindow.focus();
    }
    mainWindow.once("ready-to-show", () => revealWindow("ready-to-show"));
    mainWindow.webContents.once("dom-ready", () => {
      log("dom-ready");
      revealWindow("dom-ready");
    });
    mainWindow.webContents.on("did-finish-load", () => {
      log("did-finish-load");
      revealWindow("did-finish-load");
    });
    mainWindow.webContents.on("did-fail-load", (_e, code, desc, url) => {
      log("did-fail-load", code, desc, url);
      revealWindow("did-fail-load");
    });
    mainWindow.webContents.on("render-process-gone", (_e, details) => log("render-process-gone", details && details.reason));
    mainWindow.webContents.on("console-message", (_e, level, message, line, sourceId) => {
      if (level >= 2 && !/passive event listener/i.test(String(message || ""))) {
        log("renderer[" + level + "]", message, sourceId + ":" + line);
      }
    });
    mainWindow.on("resize", () => {
      if (windowSaveTimer) clearTimeout(windowSaveTimer);
      windowSaveTimer = setTimeout(saveCurrentWindowBounds, 350);
    });
    mainWindow.on("maximize", () => saveWindowConfig({ maximized: true }));
    mainWindow.on("unmaximize", () => saveWindowConfig({ maximized: false }));
    mainWindow.on("close", saveCurrentWindowBounds);
    mainWindow.on("closed", () => { mainWindow = null; });
    const fallbackReveal = setTimeout(() => revealWindow("timeout-fallback"), 2500);
    mainWindow.once("show", () => clearTimeout(fallbackReveal));
    mainWindow.loadFile(path.join(__dirname, "ui", "index.html")).catch(err => {
      log("loadFile error", err);
      revealWindow("loadFile-error");
    });
  }

  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    try {
      const ffmpegPath = process.env.XUPER_FFMPEG_PATH || "";
      dlnaController = new (require("./desktop-dlna"))({ log, ffmpegPath });
      ipcMain.on("xuper:service-url", event => {
        event.returnValue = mainWindow && event.sender === mainWindow.webContents ? serviceUrl : "";
      });
      ipcMain.handle("xuper:dlna:discover", async event => {
        if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("No autorizado");
        return dlnaController.discover();
      });
      ipcMain.handle("xuper:dlna:cast", async (event, payload) => {
        if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("No autorizado");
        return dlnaController.castWithDevice(payload || {});
      });
      ipcMain.handle("xuper:dlna:stop", async event => {
        if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("No autorizado");
        return dlnaController.stop(true);
      });
      ipcMain.handle("xuper:window:toggle-fullscreen", event => {
        if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("No autorizado");
        mainWindow.setFullScreen(!mainWindow.isFullScreen());
        return mainWindow.isFullScreen();
      });
      ipcMain.handle("xuper:window:is-fullscreen", event => {
        if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("No autorizado");
        return !!mainWindow.isFullScreen();
      });
      ipcMain.handle("xuper:window:get-info", event => {
        if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("No autorizado");
        const bounds = mainWindow.getBounds();
        const work = screen.getDisplayMatching(bounds).workAreaSize;
        return {
          width: bounds.width, height: bounds.height,
          maximized: mainWindow.isMaximized(), fullscreen: mainWindow.isFullScreen(),
          workAreaWidth: work.width, workAreaHeight: work.height,
          maxWidth: Math.max(960, work.width - 24), maxHeight: Math.max(540, work.height - 32)
        };
      });
      ipcMain.handle("xuper:window:set-size", (event, payload) => {
        if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("No autorizado");
        const width = Math.round(Number(payload && payload.width));
        const height = Math.round(Number(payload && payload.height));
        if (!Number.isFinite(width) || !Number.isFinite(height) || width < 960 || height < 540) return { ok: false };
        if (mainWindow.isFullScreen()) mainWindow.setFullScreen(false);
        if (mainWindow.isMaximized()) mainWindow.unmaximize();
        mainWindow.setSize(width, height);
        mainWindow.center();
        saveWindowConfig({ width, height, maximized: false });
        return { ok: true, width, height };
      });
      ipcMain.handle("xuper:window:maximize", event => {
        if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("No autorizado");
        if (mainWindow.isFullScreen()) mainWindow.setFullScreen(false);
        mainWindow.maximize();
        saveWindowConfig({ maximized: true });
        return { ok: true };
      });
      ipcMain.handle("xuper:video-profile:get", event => {
        if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("No autorizado");
        return { active: activeVideoProfile, saved: readVideoProfile() };
      });
      ipcMain.handle("xuper:video-profile:set", (event, payload) => {
        if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("No autorizado");
        const saved = writeVideoProfile(payload && payload.profile);
        return { ok: true, active: activeVideoProfile, saved, needsRestart: saved !== activeVideoProfile };
      });
      let tvLanServer = null;
      let tvLanPort = 0;
      function getLanIps() {
        const out = [];
        const ifaces = os.networkInterfaces();
        for (const entries of Object.values(ifaces)) {
          for (const it of entries || []) {
            if (!it || it.internal || (it.family !== "IPv4" && it.family !== 4)) continue;
            if (/^192\.168\.|^10\.|^172\.(1[6-9]|2\d|3[01])\./.test(it.address)) out.push(it.address);
          }
        }
        return out;
      }
      function ensureTvLanServer() {
        if (tvLanServer && tvLanPort) return Promise.resolve(tvLanPort);
        const uiRoot = path.join(__dirname, "ui");
        const nmRoot = path.join(__dirname, "node_modules");
        const MIME = {
          ".html": "text/html; charset=utf-8",
          ".js": "application/javascript; charset=utf-8",
          ".css": "text/css; charset=utf-8",
          ".json": "application/json; charset=utf-8",
          ".png": "image/png",
          ".jpg": "image/jpeg",
          ".jpeg": "image/jpeg",
          ".svg": "image/svg+xml",
          ".ico": "image/x-icon",
          ".woff2": "font/woff2"
        };
        return new Promise((resolve, reject) => {
          const srv = http.createServer((req, res) => {
            const remoteIp = String((req.socket && req.socket.remoteAddress) || "").replace(/^::ffff:/, "");
            const isLanClient = !remoteIp || remoteIp === "127.0.0.1" || remoteIp === "::1" || /^192\.168\.|^10\.|^172\.(1[6-9]|2\d|3[01])\./.test(remoteIp);
            if (!isLanClient) { res.writeHead(403); return res.end("LAN only"); }
            const rawUrl = String(req.url || "/");
            const pathname = rawUrl.split("?")[0];
            if (pathname.startsWith("/_api/")) {
              const targetPath = rawUrl.slice(5);
              const hostHdr = String(req.headers.host || "").split(":")[0] || (getLanIps()[0] || "127.0.0.1");
              const up = http.request({ hostname: "127.0.0.1", port: Number(process.env.XUPER_SERVICE_PORT) || 8915, path: targetPath, method: req.method, headers: { Accept: "*/*" } }, r => {
                const chunks = [];
                r.on("data", c => chunks.push(c));
                r.on("end", () => {
                  let body = Buffer.concat(chunks);
                  const ct = String(r.headers["content-type"] || "");
                  if (/json|text/i.test(ct)) {
                    let txt = body.toString("utf8");
                    txt = txt.replace(/http:\/\/127\.0\.0\.1:8795/g, "http://" + hostHdr + ":" + tvLanPort + "/_relay");
                    txt = txt.replace(/http:\/\/127\.0\.0\.1:(\d+)\//g, "http://" + hostHdr + ":" + tvLanPort + "/_port/$1/");
                    body = Buffer.from(txt, "utf8");
                  }
                  res.writeHead(r.statusCode || 200, { "Content-Type": ct || "application/json", "Access-Control-Allow-Origin": "*" });
                  res.end(body);
                });
              });
              up.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end("service error"); });
              up.end();
              return;
            }
            if (pathname.startsWith("/_relay/")) {
              const targetPath = rawUrl.slice(7);
              const up = http.request({ hostname: "127.0.0.1", port: Number(process.env.XUPER_RELAY_PORT) || 8795, path: targetPath, method: req.method, headers: req.headers.range ? { Range: req.headers.range } : {} }, r => {
                res.writeHead(r.statusCode || 200, r.headers);
                r.pipe(res);
              });
              up.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
              req.on("close", () => { try { up.abort(); } catch (_) {} });
              up.end();
              return;
            }
            const portM = /^\/_port\/(\d+)(\/.*)$/.exec(rawUrl);
            if (portM) {
              const pNum = Number(portM[1]);
              if (pNum >= 1024 && pNum <= 65535) {
                const up = http.request({ hostname: "127.0.0.1", port: pNum, path: portM[2], method: req.method, headers: req.headers.range ? { Range: req.headers.range } : {} }, r => {
                  res.writeHead(r.statusCode || 200, r.headers);
                  r.pipe(res);
                });
                up.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
                req.on("close", () => { try { up.abort(); } catch (_) {} });
                up.end();
                return;
              }
            }
            let filePath;
            if (pathname.startsWith("/node_modules/")) {
              filePath = path.resolve(nmRoot, pathname.slice("/node_modules/".length));
              if (!filePath.startsWith(nmRoot + path.sep)) { res.writeHead(403); return res.end(); }
            } else {
              const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
              filePath = path.resolve(uiRoot, rel);
              if (!filePath.startsWith(uiRoot + path.sep)) { res.writeHead(403); return res.end(); }
            }
            fs.readFile(filePath, (err, buf) => {
              if (err) { res.writeHead(404); return res.end("Not found"); }
              const ext = path.extname(filePath).toLowerCase();
              if (ext === ".html") {
                const hostHdr = String(req.headers.host || "").split(":")[0] || (getLanIps()[0] || "127.0.0.1");
                const inject = '<script>window.xuperDesktopInfo=window.xuperDesktopInfo||{platform:"tv-web",serviceUrl:"http://' + hostHdr + ':' + tvLanPort + '/_api",appVersion:"3.1.96"};window.XUPERTV_API=window.XUPERTV_API||{};window.XUPERTV_API.devServiceUrl="http://' + hostHdr + ':' + tvLanPort + '/_api";</script>';
                const html = buf.toString("utf8").replace("<head>", "<head>" + inject).replace(/\.\.\/node_modules\//g, "/node_modules/");
                res.writeHead(200, { "Content-Type": MIME[ext] || "text/html; charset=utf-8" });
                return res.end(html);
              }
              res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
              res.end(buf);
            });
          });
          srv.on("error", reject);
          srv.listen(8920, "0.0.0.0", () => {
            tvLanServer = srv;
            tvLanPort = srv.address().port;
            resolve(tvLanPort);
          });
        });
      }
      ipcMain.handle("xuper:tv-lan:info", async event => {
        if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("No autorizado");
        const port = await ensureTvLanServer();
        const ips = getLanIps();
        return { ok: true, port, ips, url: ips.length ? ("http://" + ips[0] + ":" + port) : ("http://127.0.0.1:" + port) };
      });
      ipcMain.handle("xuper:app:relaunch", event => {
        if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("No autorizado");
        app.relaunch();
        app.exit(0);
        return { ok: true };
      });

      desktopService = require("./service/index.js");
      if (desktopService && desktopService.ready) {
        await Promise.race([
          desktopService.ready,
          new Promise((_, rej) => setTimeout(() => rej(new Error("El servicio local 3.1.96 no inició en el puerto " + process.env.XUPER_SERVICE_PORT)), 12000))
        ]);
      } else {
        await waitForService(12000);
      }
      log("servicio local 3.1.96 listo en puerto " + process.env.XUPER_SERVICE_PORT);
      await createWindow();
    } catch (err) {
      log("startup", err);
      await dialog.showMessageBox({
        type: "error",
        title: "XuperTV 3.1.96 no pudo iniciar",
        message: err.message || String(err),
        detail: "Comprueba que el puerto 8915 no esté ocupado. Log: " + logPath,
        buttons: ["Cerrar"]
      });
      app.quit();
    }
  });

  app.on("before-quit", () => {
    if (quitting) return;
    quitting = true;
    try { dlnaController && dlnaController.shutdown && dlnaController.shutdown(); } catch (_) {}
    try { desktopService && desktopService.shutdown && desktopService.shutdown(); } catch (_) {}
  });
  app.on("window-all-closed", () => app.quit());
}
