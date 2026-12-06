"use strict";
/* TvPlus optimizado: conexiones HTTP/HTTPS Keep-Alive, caché DNS síncrona,
   sin 3.ª descarga redundante del manifiesto y carrera paralela de puentes
   cuando el puente principal falla. */
var tv = { _bestBridge: "live" };
var http = require("http");
var https = require("https");
var urlmod = require("url");
var dnsx = null;
try { dnsx = require("./dnsx"); } catch (e) { dnsx = null; }

var httpAgent = new http.Agent({ keepAlive: true, maxSockets: 16, keepAliveMsecs: 20000 });
var httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 16, keepAliveMsecs: 20000, rejectUnauthorized: false });

var MAX_BODY = 4e6;
var REQUEST_TIMEOUT = 2600;
var STREAM_TIMEOUT = 3500;
var FORCE_KEEP_MS = 6e5;

var CHANNELS = [
  { name: "DSports / DirecTV Sports", code: "directvsports", page: "https://www.tvplusgratis.org/directv-sports-en-vivo.php" },
  { name: "DSports 2", code: "directvsports2", page: "https://www.tvplusgratis.org/directv-sports-2-en-vivo.php" },
  { name: "DSports +", code: "directvsportsplus", page: "https://www.tvplusgratis.org/directv-sports-plus-en-vivo.php" },
  { name: "ESPN", code: "espn", page: "https://www.tvplusgratis.org/espn-en-vivo.php" },
  { name: "ESPN 2", code: "espn2", page: "https://www.tvplusgratis.org/espn-2-en-vivo.php" },
  { name: "ESPN 3", code: "espn3", page: "https://www.tvplusgratis.org/espn-3-en-vivo.php" },
  { name: "ESPN 4", code: "espn4", page: "https://www.tvplusgratis.org/espn-4-en-vivo.php" },
  { name: "ESPN 5", code: "espn5", page: "https://www.tvplusgratis.org/espn-5-en-vivo.php" },
  { name: "ESPN 6", code: "espn6", page: "https://www.tvplusgratis.org/espn-6-en-vivo.php" },
  { name: "ESPN 7", code: "espn7", page: "https://www.tvplusgratis.org/espn-7-en-vivo.php" },
  { name: "ESPN Premium", code: "espnpremiumlat", page: "https://www.tvplusgratis.org/espn-premium-en-vivo.php" },
  { name: "ESPN México", code: "espnmexico", page: "https://www.tvplusgratis.org/espn-mexico-en-vivo.php" },
  { name: "ESPN 2 México", code: "espn2mexico", page: "https://www.tvplusgratis.org/espn-2-mexico-en-vivo.php" },
  { name: "ESPN 3 México", code: "espn3mexico", page: "https://www.tvplusgratis.org/espn-3-mexico-en-vivo.php" },
  { name: "ESPN 4 México", code: "espn4mexico", page: "https://www.tvplusgratis.org/espn-4-mexico-en-vivo.php" },
  { name: "ESPN 5 México", code: "espn5mexico", page: "https://www.tvplusgratis.org/espn-5-mexico-en-vivo.php" },
  { name: "TyC Sports", code: "tycsports", page: "https://www.tvplusgratis.org/tyc-sports-en-vivo.php" },
  { name: "TUDN", code: "tudn", page: "https://www.tvplusgratis.org/tudn-en-vivo.php" },
  { name: "Sky Sports La Liga", code: "skysportslaliga", page: "https://www.tvplusgratis.org/sky-sports-la-liga-en-vivo.php" },
  { name: "Movistar Liga de Campeones", code: "movistarligadecampeones", page: "https://www.tvplusgratis.org/movistar-liga-campeones-en-vivo.php" },
  { name: "Fox Sports", code: "foxsports", page: "https://www.tvplusgratis.org/fox-sports-en-vivo.php" },
  { name: "Liga 1", code: "liga1", page: "https://www.tvplusgratis.org/liga-1-en-vivo.php" },
  { name: "Liga 1 Max", code: "liga1max", page: "https://www.tvplusgratis.org/liga-1-max-en-vivo.php" },
  { name: "Azteca Deportes", code: "aztecadeportes", page: "https://www.tvplusgratis.org/azteca-deportes-en-vivo.php" },
  { name: "Bein Sports Xtra", code: "beinsportsxtra", page: "https://www.tvplusgratis.org/bein-sports-xtra-en-vivo.php" }
];

var cache = {};
var deadUntil = {};
var inFlight = {};
var hostDeadUntil = 0;
var lastError = "";

function now() { return Date.now(); }

function decodeHtml(e) {
  return e ? String(e)
    .replace(/\\x2F/g, "/")
    .replace(/\\\//g, "/")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">") : "";
}

function httpGet(targetUrl, headers, timeoutMs, done) {
  var parsed = urlmod.parse(targetUrl);
  var isHttps = parsed.protocol === "https:";
  var host = parsed.hostname || "";
  var mod = isHttps ? https : http;
  var port = parsed.port || (isHttps ? 443 : 80);
  var finished = false;
  function finish(err, body, status) {
    if (finished) return;
    finished = true;
    done(err, body, status);
  }
  function send(ip) {
    var reqHeaders = {};
    for (var k in headers || {}) {
      if (Object.prototype.hasOwnProperty.call(headers, k)) reqHeaders[k] = headers[k];
    }
    reqHeaders.Host = parsed.host || host;
    var opts = {
      hostname: ip || host,
      port: port,
      path: parsed.path || "/",
      method: "GET",
      headers: reqHeaders,
      agent: isHttps ? httpsAgent : httpAgent,
      rejectUnauthorized: false
    };
    if (ip && isHttps) opts.servername = host;
    var req = mod.request(opts, function (res) {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        var next = urlmod.resolve(targetUrl, res.headers.location);
        res.resume();
        return httpGet(next, headers, timeoutMs, done);
      }
      var chunks = [], total = 0;
      res.on("data", function (c) {
        total += c.length;
        if (total <= MAX_BODY) chunks.push(c);
        else res.destroy();
      });
      res.on("end", function () {
        finish(null, Buffer.concat(chunks).toString("utf8"), res.statusCode);
      });
      res.on("error", function (err) { finish(err); });
    });
    req.setTimeout(timeoutMs || REQUEST_TIMEOUT, function () {
      try { req.abort(); } catch (_) {}
      finish(new Error("tiempo agotado en " + host));
    });
    req.on("error", function (err) { finish(err); });
    req.end();
  }

  if (isHttps && dnsx && host && !dnsx.isIpv4(host)) {
    var hit = typeof dnsx.cached === "function" ? dnsx.cached(host) : null;
    if (hit && hit.ips && hit.ips.length) return send(hit.ips[0]);
    return dnsx.resolve(host, function (err, res) {
      var ip = !err && res && res.ips && res.ips[0] || "";
      send(ip);
    });
  }
  send("");
}

function findPlaylist(e) {
  var t = /https?:\/\/[^\s'"<>`\\]*\/playlist\/[0-9]+\/index\.m3u8\?token=[a-zA-Z0-9_-]+/.exec(e || "");
  return t ? t[0] : "";
}
function findStreamBridge(e) {
  var t = /https?:\/\/[^\s'"<>`\\]*\/stream\.php\?[^\s'"<>`\\]+/.exec(e || "");
  return t ? t[0] : "";
}
function expiryFromToken(e) {
  var t = /token=([^&]+)/.exec(e || "");
  if (!t) return 0;
  var parts = String(t[1]).split("-");
  for (var r = 0; r < parts.length; r++) {
    var s = parseInt(parts[r], 10);
    if (s && s > 1e9 && s < 4e9) return 1000 * s;
  }
  return 0;
}
function cacheGet(code) {
  var hit = cache[code];
  return hit && now() < hit.expiresAt ? hit : null;
}
function store(code, url, referer) {
  var exp = expiryFromToken(url);
  var expiresAt = exp && exp > now() ? exp - 6e4 : now() + 27e5;
  cache[code] = {
    url: url,
    headers: { "User-Agent": "Mozilla/5.0", Referer: referer || "" },
    expiresAt: expiresAt,
    at: now()
  };
  return cache[code];
}

function tryBridge(bridgeName, code, pageRef, done) {
  var bridgeUrl = "https://www.tvplusgratis.org/" + bridgeName + "/core.php?canal=" + code;
  httpGet(bridgeUrl, { "User-Agent": "Mozilla/5.0", Referer: pageRef, Accept: "text/html,*/*" }, REQUEST_TIMEOUT, function (err, body, status) {
    if (err || status !== 200 || !body) {
      return done(err ? err.message : ("bridge HTTP " + status));
    }
    var decoded = decodeHtml(body);
    var directPl = findPlaylist(decoded);
    if (directPl) return done(null, { url: directPl, referer: bridgeUrl, bridge: bridgeName });
    var streamPhp = findStreamBridge(decoded);
    if (!streamPhp) return done("sin stream.php");
    httpGet(streamPhp, { "User-Agent": "Mozilla/5.0", Referer: pageRef, Accept: "text/html,*/*" }, STREAM_TIMEOUT, function (err2, body2, status2) {
      if (err2 || status2 !== 200 || !body2) {
        return done(err2 ? err2.message : ("stream.php HTTP " + status2));
      }
      var pl = findPlaylist(decodeHtml(body2));
      if (!pl) return done("sin playlist");
      done(null, { url: pl, referer: streamPhp, bridge: bridgeName });
    });
  });
}

function resolve(rawCode, callback, opts) {
  var code = String(rawCode || "").replace(/^tvplus:/i, "").toLowerCase();
  var force = !!(opts && opts.force);
  var hit = cacheGet(code);
  if (hit && (!force || now() - (hit.at || 0) < FORCE_KEEP_MS)) {
    return callback(null, { url: hit.url, headers: hit.headers, isHls: true });
  }
  if (!force && hostDeadUntil && now() < hostDeadUntil) {
    return callback(new Error("Fuente TvPlus temporalmente fuera de línea"));
  }
  if (!force && deadUntil[code] && now() < deadUntil[code]) {
    return callback(new Error("Señal TvPlus no disponible en la fuente (" + code + "); se reintenta en 1 minuto"));
  }
  if (inFlight[code]) {
    inFlight[code].push(callback);
    return;
  }
  inFlight[code] = [callback];

  function finishAll(err, result) {
    var list = inFlight[code] || [];
    delete inFlight[code];
    for (var i = 0; i < list.length; i++) list[i](err, result);
  }

  var pageRef = "https://www.tvplusgratis.org/" + code + "-en-vivo.php";
  for (var p = 0; p < CHANNELS.length; p++) {
    if (CHANNELS[p].code === code) { pageRef = CHANNELS[p].page; break; }
  }

  var allBridges = ["live", "live2", "live3", "live4"];
  var best = tv._bestBridge || "live";
  var others = allBridges.filter(function (b) { return b !== best; });

  function onSuccess(res) {
    tv._bestBridge = res.bridge;
    var entry = store(code, res.url, res.referer);
    finishAll(null, { url: entry.url, headers: entry.headers, isHls: true });
  }
  function onFail(msg) {
    lastError = String(msg || "").slice(0, 160);
    deadUntil[code] = now() + 45e3;
    finishAll(new Error(lastError || ("No se pudo resolver señal TvPlus (" + code + ")")));
  }

  /* 1. Intentar primero el mejor puente conocido; si falla, correr los demás en paralelo */
  tryBridge(best, code, pageRef, function (err1, res1) {
    if (!err1 && res1) return onSuccess(res1);
    if (err1 && /tiempo agotado|timed out|ECONNREFUSED|ETIMEDOUT/i.test(err1)) {
      hostDeadUntil = now() + 45e3;
      return onFail("Servidor TvPlus no responde (" + err1 + ")");
    }
    var settled = false, pending = others.length, lastMsg = err1 || "";
    if (!pending) return onFail(lastMsg);
    others.forEach(function (bName) {
      tryBridge(bName, code, pageRef, function (errB, resB) {
        if (settled) return;
        if (!errB && resB) {
          settled = true;
          return onSuccess(resB);
        }
        lastMsg = errB || lastMsg;
        pending--;
        if (pending <= 0) {
          settled = true;
          onFail("Señal TvPlus no disponible (" + code + ")" + (lastMsg ? " [" + lastMsg + "]" : ""));
        }
      });
    });
  });
}

function diag() {
  var cached = [];
  for (var k in cache) {
    if (Object.prototype.hasOwnProperty.call(cache, k)) {
      var t = cache[k];
      cached.push({ code: k, url: String(t.url || "").slice(0, 60), leftMs: Math.max(0, t.expiresAt - now()) });
    }
  }
  return { cached: cached, lastError: lastError };
}

module.exports = { resolve: resolve, channels: CHANNELS, diag: diag };
