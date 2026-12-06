"use strict";
/* Cliente Xtream Codes API (compatible con 10.apk: player_api.php, live, vod, series).
 * Las credenciales se reciben por petición desde el usuario local; nunca se guardan
 * en el código fuente ni se suben al repositorio.
 */

var http = require("http");
var https = require("https");
var zlib = require("zlib");
var crypto = require("crypto");
var urlmod = require("url");
var fs = require("fs");
var path = require("path");
var dnsx = require("./dnsx");
var proxy = require("./proxy");

var DEFAULT_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
var CACHE_MS = 15 * 60 * 1000;
var CAT_CACHE_MS = 10 * 60 * 1000;
var catalogCache = Object.create(null);
var catalogRefreshes = Object.create(null);
var catalogWaiters = Object.create(null);
var liveCategoriesCache = Object.create(null);
var liveCategoriesWaiters = Object.create(null);
var categoryChannelsCache = Object.create(null);
var categoryChannelsWaiters = Object.create(null);
var activeLiveProfile = null;
// Keep resolver cache keys distinct when the active account changes.
var activeLiveToken = "";
var xtreamHttpAgent = new http.Agent({
  keepAlive: true,
  maxSockets: 24,
  maxFreeSockets: 8,
  keepAliveMsecs: 20000
});
var xtreamHttpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 24,
  maxFreeSockets: 8,
  keepAliveMsecs: 20000,
  rejectUnauthorized: false
});

function setActiveLiveProfile(profile) {
  var sameProfile = activeLiveProfile &&
    activeLiveProfile.server === profile.server &&
    activeLiveProfile.username === profile.username &&
    activeLiveProfile.password === profile.password;
  if (!sameProfile) activeLiveToken = crypto.randomBytes(8).toString("hex");
  activeLiveProfile = profile;
}

function diskCachePath(server, username, kind) {
  var root = process.env.XUPER_DATA_DIR || process.env.XUPER_USERDATA_DIR || process.cwd();
  var dir = path.join(root, "catalog-cache");
  var key = 0;
  var text = String(server + "|" + username + "|" + kind);
  for (var i = 0; i < text.length; i++) key = ((key << 5) - key + text.charCodeAt(i)) | 0;
  return path.join(dir, "xtream-" + Math.abs(key).toString(36) + ".json");
}

function readDiskCache(server, username, kind) {
  try {
    var parsed = JSON.parse(fs.readFileSync(diskCachePath(server, username, kind), "utf8"));
    if (!parsed || !Array.isArray(parsed.categories) || !Array.isArray(parsed.items)) return null;
    return parsed;
  } catch (_) {
    return null;
  }
}

function writeDiskCache(server, username, kind, entry) {
  try {
    var file = diskCachePath(server, username, kind);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    var payload = JSON.stringify({
      at: entry.at,
      categories: entry.categories,
      items: entry.items
    });
    fs.writeFile(file, payload, "utf8", function (err) {
      if (err) {
        console.warn("[xtream] No se pudo guardar la copia local del catálogo:", err && err.message || err);
      }
    });
  } catch (err) {
    console.warn("[xtream] No se pudo guardar la copia local del catálogo:", err && err.message || err);
  }
}

function normalizeServer(raw) {
  var s = String(raw || "").trim();
  if (!s) return "";
  if (!/^https?:\/\//i.test(s)) s = "http://" + s;
  s = s.replace(/\/+$/, "");
  // Acepta que el usuario pegue la URL completa del API o del M3U.
  s = s.replace(/\/(?:player_api\.php|get\.php)(?:\?.*)?$/i, "");
  return s.replace(/\/+$/, "");
}

function decodeBody(buf, encoding, cb) {
  var enc = String(encoding || "").toLowerCase();
  if (enc.indexOf("gzip") >= 0) return zlib.gunzip(buf, cb);
  if (enc.indexOf("deflate") >= 0) return zlib.inflate(buf, cb);
  cb(null, buf);
}

function httpGetJson(targetUrl, done) {
  var hops = 0;
  function step(u) {
    var parsed;
    try { parsed = urlmod.parse(u); } catch (e) { return done(e); }
    var isHttp = parsed.protocol === "http:";
    var client = isHttp ? http : https;
    var defaultPort = isHttp ? 80 : 443;
    var port = parsed.port || defaultPort;
    var baseOpts = {
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: port,
      path: parsed.path,
      method: "GET",
      headers: {
        "User-Agent": DEFAULT_UA,
        Accept: "application/json, text/plain, */*",
        "Accept-Encoding": "gzip, deflate",
        Connection: "keep-alive",
        Host: parsed.host || (parsed.hostname + (Number(port) !== defaultPort ? ":" + port : ""))
      },
      agent: isHttp ? xtreamHttpAgent : xtreamHttpsAgent,
      rejectUnauthorized: false
    };
    var run = function (opts) {
      opts.rejectUnauthorized = false;
      opts.agent = opts.agent || (isHttp ? xtreamHttpAgent : xtreamHttpsAgent);
      var finished = false;
      function finish(err, data) {
        if (finished) return;
        finished = true;
        done(err, data);
      }
      var req = client.request(opts, function (res) {
        var code = res.statusCode || 0;
        if (code >= 300 && code < 400 && res.headers.location) {
          var nextUrl = urlmod.resolve(u, res.headers.location);
          res.resume();
          hops++;
          if (hops > 5) return finish(new Error("Demasiadas redirecciones del servidor Xtream"));
          return step(nextUrl);
        }
        var chunks = [];
        res.on("data", function (c) { chunks.push(c); });
        res.on("end", function () {
          var rawBuf = Buffer.concat(chunks);
          decodeBody(rawBuf, res.headers["content-encoding"], function (zerr, outBuf) {
            var text = (zerr ? rawBuf : outBuf).toString("utf8");
            if (code < 200 || code >= 300) {
              var detail = "";
              try {
                var errJson = JSON.parse(text);
                detail = String(errJson && (errJson.message || errJson.error) || "").trim();
              } catch (_) {}
              return finish(new Error("El servidor Xtream respondió HTTP " + code + (detail ? ": " + detail : "")));
            }
            try {
              finish(null, JSON.parse(text));
            } catch (eJson) {
              finish(new Error("Respuesta inválida del servidor Xtream (no es JSON)"));
            }
          });
        });
        res.on("error", function (e) { finish(e); });
      });
      req.setTimeout(40000, function () {
        try { req.abort(); } catch (_) {}
        finish(new Error("Tiempo de espera agotado conectando con el servidor Xtream"));
      });
      req.on("error", function (e) {
        finish(new Error("No se pudo conectar con el servidor Xtream: " + (e && e.message || e)));
      });
      req.end();
    };
    var cachedDns = parsed.hostname && dnsx && typeof dnsx.cached === "function" ? dnsx.cached(parsed.hostname) : null;
    if (cachedDns && cachedDns.ips && cachedDns.ips.length) {
      var ip = dnsx.dial(parsed.hostname, cachedDns.ips);
      var fastOpts = Object.assign({}, baseOpts, {
        hostname: ip,
        host: ip,
        servername: parsed.hostname
      });
      run(fastOpts);
    } else if (dnsx && typeof dnsx.prepare === "function") {
      dnsx.prepare(baseOpts, function (perr, prepared) {
        run(perr || !prepared ? baseOpts : prepared);
      });
    } else {
      run(baseOpts);
    }
  }
  step(targetUrl);
}

function apiUrl(server, username, password, action, extra) {
  var base = normalizeServer(server);
  var q = "username=" + encodeURIComponent(String(username || "").trim()) +
    "&password=" + encodeURIComponent(String(password || "").trim());
  if (action) q += "&action=" + encodeURIComponent(action);
  if (extra) q += "&" + extra;
  return base + "/player_api.php?" + q;
}

function login(params, done) {
  var p = params || {};
  var server = normalizeServer(p.server);
  var username = String(p.username || "").trim();
  var password = String(p.password || "").trim();
  if (!server || !username || !password) {
    return done(new Error("Completa URL del servidor, usuario y contraseña."));
  }
  httpGetJson(apiUrl(server, username, password), function (err, data) {
    if (!err && data && data.user_info) {
      var ui = data.user_info;
      if (Number(ui.auth) === 0) {
        return done(new Error("Usuario o contraseña incorrectos en el servidor Xtream."));
      }
      return done(null, {
        server: server,
        status: String(ui.status || "Active"),
        expDate: ui.exp_date ? Number(ui.exp_date) : 0,
        activeCons: Number(ui.active_cons || 0),
        maxConnections: Number(ui.max_connections || 1),
        message: String(ui.message || "")
      });
    }
    // Algunos paneles (p. ej. tv.m3uts.xyz) no aceptan player_api.php sin acción.
    // Validamos con get_live_categories, que sí es estándar.
    httpGetJson(apiUrl(server, username, password, "get_live_categories"), function (err2, cats) {
      if (err2) return done(err || err2);
      if (!Array.isArray(cats)) {
        return done(new Error("El servidor Xtream no devolvió un catálogo válido."));
      }
      done(null, {
        server: server,
        status: "Active",
        expDate: 0,
        activeCons: 0,
        maxConnections: 1,
        message: ""
      });
    });
  });
}

function loadKindData(server, username, password, kind, forceRefresh, done) {
  var key = server + "|" + username + "|" + kind;
  var hit = catalogCache[key];
  if (!forceRefresh && hit && (Date.now() - hit.at) < CACHE_MS) {
    return done(null, hit);
  }
  if (!hit) {
    var diskHit = readDiskCache(server, username, kind);
    if (diskHit) {
      diskHit.at = Number(diskHit.at || 0);
      catalogCache[key] = diskHit;
      hit = diskHit;
    }
  }
  if (!forceRefresh && hit && (Date.now() - hit.at) < CACHE_MS) {
    return done(null, hit);
  }
  var staleEntry = forceRefresh ? null : hit;
  if (staleEntry && catalogRefreshes[key]) return done(null, staleEntry);
  if (!staleEntry && !forceRefresh && catalogWaiters[key]) {
    catalogWaiters[key].push(done);
    return;
  }
  if (!staleEntry && !forceRefresh) catalogWaiters[key] = [done];
  var responseSent = false;
  var refreshingStale = !!staleEntry;
  function finish(err, entry) {
    if (refreshingStale) delete catalogRefreshes[key];
    var waiters = !refreshingStale ? catalogWaiters[key] : null;
    if (waiters) {
      delete catalogWaiters[key];
      for (var w = 0; w < waiters.length; w++) {
        try { waiters[w](err, entry); } catch (_) {}
      }
      responseSent = true;
      return;
    }
    if (responseSent) return;
    responseSent = true;
    done(err, entry);
  }
  if (staleEntry) {
    catalogRefreshes[key] = true;
    responseSent = true;
    done(null, staleEntry);
  }
  var catAction = kind === "vod" ? "get_vod_categories" : (kind === "series" ? "get_series_categories" : "get_live_categories");
  var listAction = kind === "vod" ? "get_vod_streams" : (kind === "series" ? "get_series" : "get_live_streams");

  var cats = null, items = null, failed = false;
  function maybeDone() {
    if (failed || cats === null || items === null) return;
    var catList = Array.isArray(cats) ? cats.map(function (c) {
      return {
        id: String(c && c.category_id || ""),
        name: String(c && c.category_name || "Sin categoría")
      };
    }) : [];
    var catNameById = Object.create(null);
    for (var i = 0; i < catList.length; i++) catNameById[catList[i].id] = catList[i].name;

    var normItems = Array.isArray(items) ? items.map(function (it) {
      var catId = String(it && it.category_id || "");
      var name = String((it && (it.name || it.title)) || "Sin título").trim();
      var id = String(it && (it.stream_id || it.series_id) || "");
      var logo = String(it && (it.stream_icon || it.cover) || "").trim();
      var ext = String(it && it.container_extension || (kind === "live" ? "m3u8" : "mp4")).replace(/^\./, "");
      var directSource = String(it && (it.direct_source || it.url) || "").trim();
      return {
        id: id,
        name: name,
        categoryId: catId,
        categoryName: catNameById[catId] || "",
        logo: logo,
        ext: ext,
        directSource: directSource,
        rating: it && it.rating ? String(it.rating) : "",
        _search: (name + " " + (catNameById[catId] || "")).toLowerCase()
      };
    }).filter(function (x) { return !!x.id; }) : [];

    var entry = { at: Date.now(), categories: catList, items: normItems };
    catalogCache[key] = entry;
    writeDiskCache(server, username, kind, entry);
    finish(null, entry);
  }

  httpGetJson(apiUrl(server, username, password, catAction), function (err, data) {
    if (failed) return;
    if (err) { cats = hit && Array.isArray(hit.categories) ? hit.categories : []; } else { cats = data || []; }
    maybeDone();
  });
  function fetchList(attempt) {
    httpGetJson(apiUrl(server, username, password, listAction), function (err, data) {
      if (failed) return;
      if (err && attempt < 1) {
        return setTimeout(function () { fetchList(attempt + 1); }, 500);
      }
      if (err) {
        var fallback = readDiskCache(server, username, kind);
        if (fallback) {
          fallback.at = Number(fallback.at || 0);
          catalogCache[key] = fallback;
          failed = true;
          return finish(null, fallback);
        }
        failed = true;
        return finish(err);
      }
      items = data || [];
      maybeDone();
    });
  }
  fetchList(0);
}

function catalog(params, done) {
  var p = params || {};
  var server = normalizeServer(p.server);
  var username = String(p.username || "").trim();
  var password = String(p.password || "").trim();
  if (!server || !username || !password) {
    return done(new Error("Faltan credenciales del servidor Xtream."));
  }
  setActiveLiveProfile({ server: server, username: username, password: password });
  var kind = (p.kind === "vod" || p.kind === "series") ? p.kind : "live";
  var categoryId = String(p.categoryId || "ALL").trim();
  var query = String(p.query || p.q || "").trim().toLowerCase();
  var offset = Math.max(0, parseInt(p.offset, 10) || 0);
  var limit = Math.max(10, Math.min(4000, parseInt(p.limit, 10) || 60));

  loadKindData(server, username, password, kind, !!p.refresh, function (err, entry) {
    if (err) return done(err);
    var filtered = [];
    var all = entry.items;
    for (var i = 0; i < all.length; i++) {
      var it = all[i];
      if (categoryId && categoryId !== "ALL" && it.categoryId !== categoryId) continue;
      if (query && it._search.indexOf(query) < 0) continue;
      filtered.push(it);
    }
    var page = filtered.slice(offset, offset + limit).map(function (it) {
      return {
        id: it.id,
        name: it.name,
        categoryId: it.categoryId,
        categoryName: it.categoryName,
        logo: it.logo,
        ext: it.ext,
        directSource: it.directSource,
        rating: it.rating
      };
    });
    done(null, {
      kind: kind,
      total: filtered.length,
      totalAll: all.length,
      offset: offset,
      limit: limit,
      hasMore: offset + page.length < filtered.length,
      categories: entry.categories,
      items: page
    });
  });
}

function langCategoryScore(name) {
  var s = String(name || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  if (!s) return 0;
  if (/latino|latina|\blat\b|\bla\b/.test(s)) return 3;
  if (/spanish|espanol|castellano|\besp\b|\bes\b|argentina|mexico|colombia|chile|peru|uruguay|ecuador|venezuela/.test(s)) return 2;
  return 0;
}

function normalizeCategoryList(cats) {
  var list = Array.isArray(cats) ? cats.map(function (c, idx) {
    return {
      id: String(c && c.category_id || ""),
      name: String(c && c.category_name || "Sin categoría"),
      _idx: idx
    };
  }).filter(function (c) { return !!c.id; }) : [];
  list.sort(function (a, b) {
    return (langCategoryScore(b.name) - langCategoryScore(a.name)) || (a._idx - b._idx);
  });
  return list.map(function (c) { return { id: c.id, name: c.name }; });
}

function liveCategories(done) {
  var profile = activeLiveProfile;
  var token = activeLiveToken;
  if (!profile) return done(null, []);
  var key = profile.server + "|" + profile.username + "|live";
  function mapCats(list) {
    return (list || []).filter(function (category) {
      return category && category.id;
    }).map(function (category) {
      return {
        id: "xtream:" + token + ":" + category.id,
        name: category.name,
        code: "",
        source: "Xtream"
      };
    });
  }
  /* 1) Si el catálogo completo o el caché rápido de categorías ya está en memoria, responder en 0ms */
  var memFull = catalogCache[key];
  if (memFull && Array.isArray(memFull.categories) && memFull.categories.length) {
    return done(null, mapCats(memFull.categories));
  }
  var memCats = liveCategoriesCache[key];
  if (memCats && (Date.now() - memCats.at) < CAT_CACHE_MS && memCats.categories.length) {
    return done(null, mapCats(memCats.categories));
  }
  /* 2) Si existe caché en disco de live, usarlo al instante y refrescar en segundo plano */
  var diskHit = readDiskCache(profile.server, profile.username, "live");
  if (diskHit && Array.isArray(diskHit.categories) && diskHit.categories.length) {
    diskHit.at = Number(diskHit.at || 0);
    catalogCache[key] = diskHit;
    if ((Date.now() - diskHit.at) >= CACHE_MS && !catalogRefreshes[key]) {
      loadKindData(profile.server, profile.username, profile.password, "live", false, function () {});
    }
    return done(null, mapCats(diskHit.categories));
  }
  /* 3) Pedir SOLO get_live_categories (~15 KB, ~100ms) en lugar de bloquear con los 25,000+ canales */
  if (liveCategoriesWaiters[key]) {
    liveCategoriesWaiters[key].push(done);
    return;
  }
  liveCategoriesWaiters[key] = [done];
  httpGetJson(apiUrl(profile.server, profile.username, profile.password, "get_live_categories"), function (err, data) {
    var waiters = liveCategoriesWaiters[key] || [];
    delete liveCategoriesWaiters[key];
    if (err) {
      for (var i = 0; i < waiters.length; i++) waiters[i](err);
      return;
    }
    var catList = normalizeCategoryList(data);
    liveCategoriesCache[key] = { at: Date.now(), categories: catList };
    var mapped = mapCats(catList);
    for (var j = 0; j < waiters.length; j++) waiters[j](null, mapped);
  });
}

function liveChannels(categoryId, pageNum, pageSize, done) {
  var profile = activeLiveProfile;
  var token = activeLiveToken;
  var id = String(categoryId || "");
  if (!profile || id.indexOf("xtream:") !== 0) {
    return done(new Error("La categoría Xtream de TV en vivo no está disponible."));
  }
  var parts = id.slice("xtream:".length).split(":");
  if (parts.shift() !== token) {
    return done(new Error("La categoría Xtream ya no pertenece a la fuente activa."));
  }
  var actualCategoryId = parts.join(":");
  var page = Math.max(1, parseInt(pageNum, 10) || 1);
  var limit = Math.max(10, Math.min(120, parseInt(pageSize, 10) || 20));
  var offset = (page - 1) * limit;
  var key = profile.server + "|" + profile.username + "|live";

  function sendItems(allItems) {
    var slice = allItems.slice(offset, offset + limit);
    var channels = slice.map(function (item, index) {
      return {
        channelCode: "xtream:" + token + ":" + item.id,
        channelNumber: offset + index + 1,
        index: offset + index + 1,
        name: item.name,
        logo: item.logo || "",
        now: "En vivo",
        next: "",
        time: "",
        group: item.categoryName || ""
      };
    });
    done(null, {
      channels: channels,
      pageNum: page,
      hasMore: offset + channels.length < allItems.length
    });
  }

  /* 1) Si el catálogo completo ya está en memoria (o disco fresco), filtrar en 0ms */
  var memFull = catalogCache[key];
  if (!memFull) {
    var diskHit = readDiskCache(profile.server, profile.username, "live");
    if (diskHit && Array.isArray(diskHit.items) && diskHit.items.length) {
      diskHit.at = Number(diskHit.at || 0);
      catalogCache[key] = diskHit;
      memFull = diskHit;
    }
  }
  if (memFull && Array.isArray(memFull.items) && memFull.items.length) {
    var matched = [];
    for (var i = 0; i < memFull.items.length; i++) {
      var it = memFull.items[i];
      if (!actualCategoryId || actualCategoryId === "ALL" || it.categoryId === actualCategoryId) {
        matched.push(it);
      }
    }
    return sendItems(matched);
  }

  /* 2) Pedir directamente solo los canales de ESTA categoría (category_id=...) en lugar de bajar 25,000+ */
  var catKey = key + "|cat|" + actualCategoryId;
  var catHit = categoryChannelsCache[catKey];
  if (catHit && (Date.now() - catHit.at) < CAT_CACHE_MS) {
    return sendItems(catHit.items);
  }
  if (categoryChannelsWaiters[catKey]) {
    categoryChannelsWaiters[catKey].push(function (err, items) {
      if (err) return done(err);
      sendItems(items);
    });
    return;
  }
  categoryChannelsWaiters[catKey] = [function (err, items) {
    if (err) return done(err);
    sendItems(items);
  }];
  var extra = (actualCategoryId && actualCategoryId !== "ALL")
    ? ("category_id=" + encodeURIComponent(actualCategoryId))
    : "";
  httpGetJson(apiUrl(profile.server, profile.username, profile.password, "get_live_streams", extra), function (err, data) {
    var waiters = categoryChannelsWaiters[catKey] || [];
    delete categoryChannelsWaiters[catKey];
    if (err) {
      for (var w = 0; w < waiters.length; w++) waiters[w](err);
      return;
    }
    var catName = "";
    var catCache = liveCategoriesCache[key];
    if (catCache && Array.isArray(catCache.categories)) {
      for (var c = 0; c < catCache.categories.length; c++) {
        if (catCache.categories[c].id === actualCategoryId) {
          catName = catCache.categories[c].name;
          break;
        }
      }
    }
    var norm = Array.isArray(data) ? data.map(function (it) {
      return {
        id: String(it && (it.stream_id || it.series_id) || ""),
        name: String((it && (it.name || it.title)) || "Sin título").trim(),
        categoryId: String(it && it.category_id || actualCategoryId),
        categoryName: catName,
        logo: String(it && (it.stream_icon || it.cover) || "").trim()
      };
    }).filter(function (x) { return !!x.id; }) : [];
    categoryChannelsCache[catKey] = { at: Date.now(), items: norm };
    for (var k = 0; k < waiters.length; k++) waiters[k](null, norm);
  });
}

function resolveLive(channelCode, name, done) {
  var profile = activeLiveProfile;
  var code = String(channelCode || "");
  if (!profile || code.indexOf("xtream:") !== 0) {
    return done(new Error("No se encontró el canal Xtream solicitado."));
  }
  var parts = code.slice("xtream:".length).split(":");
  if (parts.shift() !== activeLiveToken) {
    return done(new Error("El canal Xtream ya no pertenece a la fuente activa."));
  }
  var streamId = parts.join(":");
  play({
    server: profile.server,
    username: profile.username,
    password: profile.password,
    kind: "live",
    streamId: streamId,
    name: name || ""
  }, function (err, result) {
    if (err) return done(err);
    done(null, {
      url: result.url,
      proxyPath: result.url,
      isHls: !/^\/stream\.ts$/.test(String(result.suffix || "")),
      name: name || ""
    });
  });
}

function clearLiveProfile() {
  activeLiveProfile = null;
  activeLiveToken = "";
}

function seriesInfo(params, done) {
  var p = params || {};
  var server = normalizeServer(p.server);
  var username = String(p.username || "").trim();
  var password = String(p.password || "").trim();
  var seriesId = String(p.seriesId || "").trim();
  if (!server || !username || !password || !seriesId) {
    return done(new Error("Faltan datos para consultar la serie."));
  }
  httpGetJson(apiUrl(server, username, password, "get_series_info", "series_id=" + encodeURIComponent(seriesId)), function (err, data) {
    if (err) return done(err);
    var rawEp = (data && data.episodes) || {};
    var epMap = Object.create(null);
    if (Array.isArray(rawEp)) {
      if (rawEp.length && rawEp[0] && typeof rawEp[0] === "object" && !Array.isArray(rawEp[0]) && (rawEp[0].id || rawEp[0].stream_id)) {
        /* Array plano de episodios */
        for (var pi = 0; pi < rawEp.length; pi++) {
          var pe = rawEp[pi];
          var sk = String((pe && (pe.season || pe.season_num)) || "1");
          if (!epMap[sk]) epMap[sk] = [];
          epMap[sk].push(pe);
        }
      } else {
        /* Array indexado por número de temporada */
        for (var ai = 0; ai < rawEp.length; ai++) {
          if (rawEp[ai]) epMap[String(ai + 1)] = rawEp[ai];
        }
      }
    } else if (rawEp && typeof rawEp === "object") {
      epMap = rawEp;
    }
    var seasons = Object.keys(epMap).sort(function (a, b) { return Number(a) - Number(b); }).map(function (sKey) {
      var bucket = epMap[sKey];
      var list = Array.isArray(bucket)
        ? bucket
        : (bucket && typeof bucket === "object"
          ? Object.keys(bucket).sort(function (a, b) { return Number(a) - Number(b); }).map(function (k) { return bucket[k]; })
          : []);
      return {
        season: sKey,
        episodes: list.map(function (ep, idx) {
          return {
            id: String(ep && (ep.id || ep.stream_id) || ""),
            episodeNum: String(ep && (ep.episode_num || ep.episode) || (idx + 1)),
            title: String(ep && (ep.title || ("Capítulo " + (ep.episode_num || (idx + 1)))) || ("Capítulo " + (idx + 1))),
            ext: String(ep && ep.container_extension || "mp4").replace(/^\./, ""),
            logo: String(ep && ep.info && ep.info.movie_image || ""),
            duration: ep && ep.info && (ep.info.duration_secs || ep.info.duration) || ep && ep.duration || 0
          };
        }).filter(function (e) { return !!e.id; })
      };
    }).filter(function (s) { return s.episodes && s.episodes.length > 0; });
    done(null, {
      info: (data && data.info) || {},
      seasons: seasons
    });
  });
}

function probeXtreamUrl(targetUrl, done, options) {
  var hops = 0;
  var timeoutMs = Number(options && options.timeoutMs) || 8000;
  function step(u) {
    var parsed;
    try { parsed = urlmod.parse(u); } catch (e) { return done(e); }
    var isHttp = parsed.protocol === "http:";
    var client = isHttp ? http : https;
    var baseOpts = {
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port || (isHttp ? 80 : 443),
      path: parsed.path,
      method: "GET",
      headers: { "User-Agent": DEFAULT_UA, Accept: "*/*" },
      rejectUnauthorized: false
    };
    var run = function (opts) {
      opts.rejectUnauthorized = false;
      var finished = false;
      function finish(err, finalUrl) {
        if (finished) return;
        finished = true;
        done(err, finalUrl);
      }
      var req = client.request(opts, function (res) {
        var code = res.statusCode || 0;
        if (code >= 300 && code < 400 && res.headers.location) {
          var nextUrl = urlmod.resolve(u, res.headers.location);
          res.destroy();
          hops++;
          if (hops > 5) return finish(new Error("Demasiadas redirecciones del servidor Xtream"));
          return step(nextUrl);
        }
        if (code < 200 || code >= 300) {
          res.destroy();
          return finish(new Error("HTTP " + code));
        }
        var ctype = String(res.headers["content-type"] || "").toLowerCase();
        /* Algunos paneles responden 200 con una página HTML (canal caído,
           aviso del proveedor) y antes se tomaba como stream válido. */
        if (/text\/html|application\/xhtml/.test(ctype)) {
          res.destroy();
          return finish(new Error("El servidor devolvió una página HTML en lugar del stream"));
        }
        if (/mpegurl|mp2t|video\/|octet-stream|binary/.test(ctype)) {
          res.destroy();
          return finish(null, u);
        }
        /* Tipo ambiguo (text/plain, vacío): confirmar con los primeros bytes
           que sea un manifiesto HLS o un paquete MPEG-TS. */
        var first = Buffer.alloc(0);
        var settled = false;
        var settle = function (err) {
          if (settled) return;
          settled = true;
          clearTimeout(sniffTimer);
          try { res.destroy(); } catch (_) {}
          finish(err || null, err ? undefined : u);
        };
        var sniffTimer = setTimeout(function () {
          settle(new Error("El servidor no entregó datos de vídeo"));
        }, 4000);
        res.on("data", function (chunk) {
          if (first.length < 512) first = Buffer.concat([first, chunk.slice(0, 512 - first.length)]);
          if (first[0] === 0x47 || /^\s*#EXTM3U/i.test(first.toString("latin1"))) return settle(null);
          if (first.length >= 64) settle(new Error("El servidor no entregó un stream HLS/TS"));
        });
        res.on("end", function () {
          if (first[0] === 0x47 || /^\s*#EXTM3U/i.test(first.toString("latin1"))) return settle(null);
          settle(new Error("Respuesta vacía o no válida del stream"));
        });
        res.on("error", function (e) { settle(e); });
      });
      req.setTimeout(timeoutMs, function () {
        try { req.abort(); } catch (_) {}
        finish(new Error("Timeout al conectar con el stream"));
      });
      req.on("error", function (e) { finish(e); });
      req.end();
    };
    if (dnsx && typeof dnsx.prepare === "function") {
      dnsx.prepare(baseOpts, function (perr, prepared) {
        run(perr || !prepared ? baseOpts : prepared);
      });
    } else {
      run(baseOpts);
    }
  }
  step(targetUrl);
}

function play(params, done) {
  var p = params || {};
  var server = normalizeServer(p.server);
  var username = String(p.username || "").trim();
  var password = String(p.password || "").trim();
  var kind = (p.kind === "vod" || p.kind === "series") ? p.kind : "live";
  var streamId = String(p.streamId || p.id || "").trim();
  var ext = String(p.ext || (kind === "live" ? "m3u8" : "mp4")).replace(/[^a-z0-9]/gi, "") || (kind === "live" ? "m3u8" : "mp4");
  var directSource = String(p.directSource || p.direct_source || p.url || "").trim();
  var label = String(p.name || p.title || "").trim();
  if (!server || !username || !password || !streamId) {
    return done(new Error("Faltan datos para reproducir este contenido Xtream."));
  }
  var uEnc = encodeURIComponent(username);
  var pEnc = encodeURIComponent(password);
  var idEnc = encodeURIComponent(streamId);
  var candidates = [];
  function hlsTimeout() { return 25000; }
  function tsTimeout() { return 15000; }
  if (/^https?:\/\//i.test(directSource)) {
    var directExt = "";
    try {
      directExt = String(urlmod.parse(directSource).pathname || "").split(".").pop().toLowerCase();
    } catch (_) {}
    var directIsHls = /\.m3u8(?:$|[?#])/i.test(directSource) || /\/playlist\.m3u8/i.test(directSource);
    var knownExt = /^(?:m3u8|ts|m2ts|mp4|m4v|mkv|webm|mpd)$/i.test(directExt) ? directExt : "";
    var directSuffix = directIsHls ? "/playlist.m3u8" :
      (directExt === "ts" || directExt === "m2ts" ? "/stream.ts" :
      (knownExt ? "/video." + knownExt : (kind === "live" ? "/playlist.m3u8" : "/video." + ext)));
    candidates.push({
      url: directSource,
      suffix: directSuffix,
      timeoutMs: /^\/stream\.ts$/.test(directSuffix) ? tsTimeout() : hlsTimeout()
    });
  }
  if (kind === "live") {
    candidates.push({ url: server + "/live/" + uEnc + "/" + pEnc + "/" + idEnc + ".m3u8", suffix: "/playlist.m3u8", timeoutMs: hlsTimeout() });
    candidates.push({ url: server + "/live/" + uEnc + "/" + pEnc + "/" + idEnc + ".ts", suffix: "/stream.ts", timeoutMs: tsTimeout() });
  } else if (kind === "vod") {
    candidates.push({ url: server + "/movie/" + uEnc + "/" + pEnc + "/" + idEnc + "." + ext, suffix: "/video." + ext, timeoutMs: hlsTimeout() });
  } else {
    candidates.push({ url: server + "/series/" + uEnc + "/" + pEnc + "/" + idEnc + "." + ext, suffix: "/video." + ext, timeoutMs: hlsTimeout() });
  }

  /* Para TV en vivo: evitar doble conexión lenta (probe + proxy) que demora 10-18s
     y dispara límites MaxConn:1. Entregamos directo a proxy.js con DNS pre-resuelto
     y respaldo .ts automático sobre el mismo token. */
  if (kind === "live" && candidates.length) {
    return proxy.start(function (perr) {
      if (perr) return done(perr);
      var primary = candidates[0];
      var backups = candidates.slice(1).map(function (c) {
        return { url: c.url, headers: { "User-Agent": DEFAULT_UA } };
      });
      var resolvedIp = "";
      try {
        var phost = urlmod.parse(primary.url).hostname;
        var cachedDns = phost && dnsx && typeof dnsx.cached === "function" ? dnsx.cached(phost) : null;
        if (cachedDns && cachedDns.ips && cachedDns.ips.length) {
          resolvedIp = dnsx.dial(phost, cachedDns.ips);
        }
      } catch (_) {}
      var tok = proxy.add(primary.url, { "User-Agent": DEFAULT_UA }, 0, resolvedIp, backups, true, false);
      var playUrl = proxy.baseUrl() + "/media/" + tok + primary.suffix;
      done(null, {
        url: playUrl,
        directUrl: primary.url,
        isLive: true,
        suffix: primary.suffix
      });
    });
  }

  var idx = 0;
  var lastErr = null;
  /* Presupuesto total de resolución. El puente local de la app corta la
     petición a los 20 s y el CDN puede tardar 12-13 s en un canal válido,
     así que la suma de intentos debe quedar por debajo de ese límite. */
  var deadline = Date.now() + (kind === "live" ? 18000 : 16000);
  function tryNext() {
    if (idx >= candidates.length) {
      return done(new Error("No se pudo reproducir " + (label ? '"' + label + '"' : "este contenido") + ": el panel no entregó una URL reproducible (" + (lastErr && lastErr.message || "sin respuesta") + "). Si tu línea es una demo, pide al proveedor una línea con reproducción habilitada."));
    }
    var cand = candidates[idx++];
    var remaining = deadline - Date.now();
    if (remaining < 1500) {
      lastErr = lastErr || new Error("Tiempo de espera agotado resolviendo el stream");
      return tryNext();
    }
    probeXtreamUrl(cand.url, function (err, finalUrl) {
      if (err) {
        lastErr = err;
        return tryNext();
      }
      proxy.start(function (perr) {
        if (perr) return done(perr);
        var isLive = kind === "live";
        var useUrl = finalUrl || cand.url;
        var tok = proxy.add(useUrl, { "User-Agent": DEFAULT_UA }, 0, "", [], isLive, false);
        var playUrl = proxy.baseUrl() + "/media/" + tok + cand.suffix;
        done(null, {
          url: playUrl,
          directUrl: useUrl,
          isLive: isLive,
          suffix: cand.suffix
        });
      });
    }, { timeoutMs: Math.min(cand.timeoutMs, remaining) });
  }
  tryNext();
}

module.exports = {
  login: login,
  catalog: catalog,
  liveCategories: liveCategories,
  liveChannels: liveChannels,
  resolveLive: resolveLive,
  clearLiveProfile: clearLiveProfile,
  seriesInfo: seriesInfo,
  play: play
};
