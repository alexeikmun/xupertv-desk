"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const appDir = path.join(root, "data", "resources", "app");
const uiSrc = path.join(appDir, "ui");
const distDir = path.join(root, "dist");
const tauriDir = path.join(root, "src-tauri");
const binDir = path.join(tauriDir, "binaries");
const iconDir = path.join(tauriDir, "icons");

const args = new Set(process.argv.slice(2));
const onlyFrontend = args.has("--frontend-only");
const onlySidecar = args.has("--sidecar-only");

const isWin = process.platform === "win32";
const exeExt = isWin ? ".exe" : "";

function getBunTarget() {
  if (process.platform === "darwin") {
    return process.arch === "arm64" ? "bun-darwin-arm64" : "bun-darwin-x64";
  }
  if (process.platform === "linux") {
    return process.arch === "arm64" ? "bun-linux-arm64" : "bun-linux-x64";
  }
  return "bun-windows-x64";
}

function ensureAppDeps() {
  const hls = path.join(appDir, "node_modules", "hls.js", "dist", "hls.min.js");
  const shaka = path.join(appDir, "node_modules", "shaka-player", "dist", "shaka-player.compiled.js");
  const ffmpeg = path.join(appDir, "node_modules", "ffmpeg-static", `ffmpeg${exeExt}`);
  if (!fs.existsSync(hls) || !fs.existsSync(shaka) || !fs.existsSync(ffmpeg)) {
    console.log("[prepare] installing app runtime deps with pnpm...");
    execFileSync(
      isWin ? "pnpm.cmd" : "pnpm",
      ["install", "--no-lockfile", "--config.node-linker=hoisted", "--config.dangerously-allow-all-builds=true"],
      { cwd: appDir, stdio: "inherit", shell: isWin }
    );
  }
}

const SKIP_DIST_BASENAMES = new Set([
  "webOSTV.js",
  "icon_app.png",
  "icon_purchase_magis_logo.png",
  "icon-large-xuper-cristiancodev.png",
  "icon-large.png",
  "icon-xuper-cristiancodev.png",
]);

function buildFrontend() {
  fs.rmSync(distDir, { recursive: true, force: true });
  fs.cpSync(uiSrc, distDir, {
    recursive: true,
    filter: (src) => {
      const base = path.basename(src);
      if (base.endsWith(".bak") || SKIP_DIST_BASENAMES.has(base)) return false;
      return true;
    },
  });
  const vendorDir = path.join(distDir, "vendor");
  fs.mkdirSync(vendorDir, { recursive: true });
  fs.copyFileSync(
    path.join(appDir, "node_modules", "shaka-player", "dist", "shaka-player.compiled.js"),
    path.join(vendorDir, "shaka-player.compiled.js")
  );
  fs.copyFileSync(
    path.join(appDir, "node_modules", "hls.js", "dist", "hls.min.js"),
    path.join(vendorDir, "hls.min.js")
  );
  fs.copyFileSync(
    path.join(appDir, "node_modules", "mpegts.js", "dist", "mpegts.js"),
    path.join(vendorDir, "mpegts.js")
  );
  fs.mkdirSync(iconDir, { recursive: true });
  const icoSrc = path.join(appDir, "build", "icon.ico");
  if (fs.existsSync(icoSrc)) {
    fs.copyFileSync(icoSrc, path.join(iconDir, "icon.ico"));
  }
  console.log("[prepare] frontend staged -> dist/");
}

function buildSidecar() {
  fs.rmSync(binDir, { recursive: true, force: true });
  fs.mkdirSync(binDir, { recursive: true });
  const outExe = path.join(binDir, `xuper-service${exeExt}`);
  const bunTarget = getBunTarget();
  console.log(`[prepare] compiling sidecar with bun (${bunTarget})...`);
  execFileSync(
    "bun",
    ["build", "--compile", "--minify", `--target=${bunTarget}`, path.join(root, "sidecar", "entry.js"), "--outfile", outExe],
    { cwd: root, stdio: "inherit" }
  );
  if (!isWin) {
    fs.chmodSync(outExe, 0o755);
  }
  const ffmpegSrc = path.join(appDir, "node_modules", "ffmpeg-static", `ffmpeg${exeExt}`);
  if (fs.existsSync(ffmpegSrc)) {
    const ffmpegDst = path.join(binDir, `ffmpeg${exeExt}`);
    fs.copyFileSync(ffmpegSrc, ffmpegDst);
    if (!isWin) {
      fs.chmodSync(ffmpegDst, 0o755);
    }
  }
  console.log("[prepare] sidecar + ffmpeg staged -> src-tauri/binaries/");
}

ensureAppDeps();
if (!onlySidecar) buildFrontend();
if (!onlyFrontend) buildSidecar();
