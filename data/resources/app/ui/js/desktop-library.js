(function () {
  "use strict";

  var SAVE_INTERVAL_MS = 10000;
  var MIN_POS_DELTA_SEC = 3;
  var MIN_SAVE_POS_SEC = 5;
  var COMPLETION_RATIO = 0.92;
  var COMPLETION_TAIL_SEC = 30;
  var PLACEHOLDER_POSTER = "assets/original/common/bg_placehoder_vertical.png";

  function escHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmtDuration(sec) {
    var s = Math.max(0, Math.floor(Number(sec) || 0));
    var h = Math.floor(s / 3600);
    var m = Math.floor((s % 3600) / 60);
    var r = s % 60;
    var pad = function (n) { return n < 10 ? "0" + n : String(n); };
    return h > 0 ? (h + ":" + pad(m) + ":" + pad(r)) : (pad(m) + ":" + pad(r));
  }

  function fmtRemaining(pos, dur) {
    var d = Math.max(0, Math.floor(Number(dur) || 0));
    var p = Math.max(0, Math.floor(Number(pos) || 0));
    if (d <= 0 || p >= d) return "";
    var rem = d - p;
    if (rem < 60) return "Menos de 1 min";
    var mins = Math.ceil(rem / 60);
    if (mins < 60) return "Quedan " + mins + " min";
    var h = Math.floor(mins / 60);
    var m = mins % 60;
    return "Quedan " + h + " h" + (m ? " " + m + " min" : "");
  }

  function fmtRelativeTime(ts) {
    var t = Number(ts) || 0;
    if (!t) return "";
    var diffSec = Math.max(0, Math.floor((Date.now() - t) / 1000));
    if (diffSec < 60) return "Hace un momento";
    if (diffSec < 3600) return "Hace " + Math.floor(diffSec / 60) + " min";
    if (diffSec < 86400) return "Hace " + Math.floor(diffSec / 3600) + " h";
    var days = Math.floor(diffSec / 86400);
    if (days === 1) return "Ayer";
    if (days < 30) return "Hace " + days + " días";
    try {
      return new Date(t).toLocaleDateString("es-AR", { day: "numeric", month: "short" });
    } catch (_) {
      return "";
    }
  }

  function getServiceBase() {
    if (window.xuperDesktopInfo && window.xuperDesktopInfo.serviceUrl) {
      return window.xuperDesktopInfo.serviceUrl;
    }
    if (window.XUPERTV_API && window.XUPERTV_API.devServiceUrl) {
      return window.XUPERTV_API.devServiceUrl;
    }
    return "http://127.0.0.1:8915";
  }

  function apiCall(method, payload, opts) {
    var url = getServiceBase() + "/" + method;
    var body = JSON.stringify(payload || {});
    var fetchOpts = {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: body,
    };
    if (opts && opts.keepalive) fetchOpts.keepalive = true;
    return fetch(url, fetchOpts)
      .then(function (r) {
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.json();
      })
      .then(function (data) {
        if (!data || data.returnValue === false) {
          throw new Error((data && data.errorText) || "Error en base de datos local");
        }
        return data;
      });
  }

  function apiBeacon(method, payload) {
    var url = getServiceBase() + "/" + method;
    var body = JSON.stringify(payload || {});
    try {
      if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
        var blob = new Blob([body], { type: "text/plain;charset=UTF-8" });
        if (navigator.sendBeacon(url, blob)) return true;
      }
    } catch (_) {}
    try {
      fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: body,
        keepalive: true,
      }).catch(function () {});
    } catch (_) {}
    return false;
  }

  function buildWatchKey(contentId, episodeId) {
    var c = String(contentId || "").trim();
    var e = String(episodeId || "").trim();
    return (e && e !== c) ? (c + "::" + e) : c;
  }

  function isCompletedMetrics(pos, dur, force) {
    var d = Math.max(0, Math.floor(Number(dur) || 0));
    var p = Math.max(0, Math.floor(Number(pos) || 0));
    if (d >= 60 && (p / d >= COMPLETION_RATIO || d - p <= COMPLETION_TAIL_SEC)) return true;
    if (force && (d < 60 || p >= Math.min(d * 0.85, Math.max(0, d - 45)))) return true;
    return false;
  }

  // =========================================================================
  // Reactive Library Store
  // =========================================================================
  var store = {
    loading: true,
    loaded: false,
    error: null,
    continueWatching: [],
    history: [],
    favorites: [],
    favoriteIds: new Set(),
    progressMap: new Map(),
    listeners: [],
    activeSession: null,
    lastSaved: { key: "", pos: -1, dur: 0, completed: false, at: 0 },
  };

  function rebuildIndexes() {
    store.favoriteIds = new Set();
    for (var i = 0; i < store.favorites.length; i++) {
      if (store.favorites[i] && store.favorites[i].contentId) {
        store.favoriteIds.add(String(store.favorites[i].contentId));
      }
    }
    store.progressMap = new Map();
    for (var j = 0; j < store.history.length; j++) {
      var h = store.history[j];
      if (!h) continue;
      if (h.watchKey) store.progressMap.set(h.watchKey, h);
      if (h.contentId && !store.progressMap.has(String(h.contentId))) {
        store.progressMap.set(String(h.contentId), h);
      }
    }
    syncLegacyMirror();
  }

  function syncLegacyMirror() {
    // Keep app.js runtime state (window.X.favs) and legacy profile mirror in sync
    try {
      var favObj = {};
      store.favoriteIds.forEach(function (id) { favObj[id] = true; });
      if (window.X) {
        window.X.favs = favObj;
      }
      var raw = localStorage.getItem("xuper_local_profile_v1");
      var prof = raw ? JSON.parse(raw) : { id: "PC-" + String(Date.now()).slice(-8), createdAt: Date.now() };
      prof.favs = favObj;
      prof.history = store.continueWatching.slice(0, 30).map(function (it) {
        return {
          id: it.contentId,
          title: it.title,
          poster: it.poster,
          series: it.contentType === "episode" || it.contentType === "series" || Boolean(it.episodeId),
          episodeId: it.episodeId || "",
          episodeNumber: it.episodeNumber != null ? String(it.episodeNumber) : "",
          position: it.positionSec,
          duration: it.durationSec,
          updatedAt: it.lastWatchedAt,
        };
      });
      localStorage.setItem("xuper_local_profile_v1", JSON.stringify(prof));
    } catch (_) {}
  }

  function emitChange() {
    for (var i = 0; i < store.listeners.length; i++) {
      try { store.listeners[i](store); } catch (_) {}
    }
  }

  function subscribe(fn) {
    if (typeof fn !== "function") return function () {};
    store.listeners.push(fn);
    return function () {
      store.listeners = store.listeners.filter(function (f) { return f !== fn; });
    };
  }

  function applySnapshot(snap) {
    store.continueWatching = Array.isArray(snap.continueWatching) ? snap.continueWatching : [];
    store.history = Array.isArray(snap.history) ? snap.history : [];
    store.favorites = Array.isArray(snap.favorites) ? snap.favorites : [];
    store.loading = false;
    store.loaded = true;
    store.error = null;
    rebuildIndexes();
    emitChange();
  }

  function refreshSnapshot() {
    store.loading = !store.loaded;
    store.error = null;
    emitChange();
    return apiCall("librarySnapshot", {})
      .then(function (snap) {
        applySnapshot(snap);
        return snap;
      })
      .catch(function (err) {
        store.loading = false;
        store.error = (err && err.message) || "No se pudo cargar tu biblioteca local";
        emitChange();
        return null;
      });
  }

  function migrateLegacyOnce() {
    try {
      if (localStorage.getItem("xuper_sqlite_migrated_v1")) return Promise.resolve();
      var raw = localStorage.getItem("xuper_local_profile_v1");
      if (!raw) {
        localStorage.setItem("xuper_sqlite_migrated_v1", "1");
        return Promise.resolve();
      }
      var prof = JSON.parse(raw);
      var legacyHistory = Array.isArray(prof && prof.history) ? prof.history : [];
      var favKeys = prof && prof.favs && typeof prof.favs === "object"
        ? Object.keys(prof.favs).filter(function (k) { return !!prof.favs[k]; })
        : [];
      if (!legacyHistory.length && !favKeys.length) {
        localStorage.setItem("xuper_sqlite_migrated_v1", "1");
        return Promise.resolve();
      }
      return apiCall("libraryMigrateLegacy", {
        history: legacyHistory,
        favorites: favKeys,
      }).then(function () {
        try { localStorage.setItem("xuper_sqlite_migrated_v1", "1"); } catch (_) {}
      }).catch(function () {});
    } catch (_) {
      return Promise.resolve();
    }
  }

  function isFavorite(contentId) {
    if (!contentId) return false;
    return store.favoriteIds.has(String(contentId));
  }

  function getProgress(contentId, episodeId) {
    if (!contentId) return null;
    var cid = String(contentId);
    if (episodeId) {
      var byEp = store.progressMap.get(buildWatchKey(cid, episodeId));
      if (byEp) return byEp;
    }
    return store.progressMap.get(cid) || null;
  }

  function getResumeSec(contentId, episodeId) {
    var rec = getProgress(contentId, episodeId);
    if (!rec || rec.completed) return 0;
    return Math.max(0, Math.floor(Number(rec.positionSec) || 0));
  }

  function upsertLocalProgressItem(item) {
    if (!item || !item.watchKey) return;
    // Update history (most recent first)
    store.history = [item].concat(store.history.filter(function (x) { return x.watchKey !== item.watchKey; }));

    // Update continueWatching (only incomplete & non-dismissed & >= 5s; dedupe per series)
    var seriesGroup = item.seriesId || item.contentId;
    var filtered = store.continueWatching.filter(function (x) {
      var grp = x.seriesId || x.contentId;
      return x.watchKey !== item.watchKey && grp !== seriesGroup;
    });
    if (!item.completed && !item.dismissedFromContinue && item.positionSec >= MIN_SAVE_POS_SEC) {
      store.continueWatching = [item].concat(filtered);
    } else {
      store.continueWatching = filtered;
    }

    // Update favorite card progress if favorited
    for (var i = 0; i < store.favorites.length; i++) {
      if (store.favorites[i].contentId === item.contentId) {
        store.favorites[i] = Object.assign({}, store.favorites[i], {
          watchKey: item.watchKey,
          episodeId: item.episodeId,
          seasonNumber: item.seasonNumber,
          episodeNumber: item.episodeNumber,
          positionSec: item.positionSec,
          durationSec: item.durationSec,
          progressPct: item.progressPct,
          completed: item.completed,
          lastWatchedAt: item.lastWatchedAt,
        });
      }
    }
    rebuildIndexes();
    emitChange();
  }

  function toggleFavorite(meta) {
    if (!meta) return Promise.resolve(false);
    var cid = String(meta.seriesId || meta.contentId || meta.id || "").trim();
    if (!cid) return Promise.resolve(false);
    var wasFav = store.favoriteIds.has(cid);
    var nextFav = !wasFav;

    // Optimistic immediate UI update
    var prevFavs = store.favorites.slice();
    if (nextFav) {
      var prog = getProgress(cid);
      var favRow = {
        contentId: cid,
        contentType: meta.contentType || (meta.series ? "series" : "movie"),
        title: meta.title || "Contenido",
        poster: meta.poster || "",
        backdrop: meta.backdrop || "",
        year: meta.year || "",
        source: meta.source || (cid.indexOf("vt:") === 0 ? "videoteca" : (cid.indexOf("mz_") === 0 ? "catalog" : "portal")),
        addedAt: Date.now(),
        isFavorite: true,
        watchKey: prog ? prog.watchKey : null,
        episodeId: prog ? prog.episodeId : "",
        seasonNumber: prog ? prog.seasonNumber : null,
        episodeNumber: prog ? prog.episodeNumber : null,
        positionSec: prog ? prog.positionSec : 0,
        durationSec: prog ? prog.durationSec : 0,
        progressPct: prog ? prog.progressPct : 0,
        completed: prog ? prog.completed : false,
        lastWatchedAt: prog ? prog.lastWatchedAt : 0,
      };
      store.favorites = [favRow].concat(store.favorites.filter(function (x) { return x.contentId !== cid; }));
    } else {
      store.favorites = store.favorites.filter(function (x) { return x.contentId !== cid; });
    }
    store.continueWatching.forEach(function (it) { if (it.contentId === cid) it.isFavorite = nextFav; });
    store.history.forEach(function (it) { if (it.contentId === cid) it.isFavorite = nextFav; });
    rebuildIndexes();
    emitChange();

    return apiCall("librarySetFavorite", {
      contentId: cid,
      title: meta.title || "Contenido",
      poster: meta.poster || "",
      backdrop: meta.backdrop || "",
      year: meta.year || "",
      contentType: meta.contentType || (meta.series ? "series" : "movie"),
      source: meta.source || "",
      isFavorite: nextFav,
    }).then(function () {
      return nextFav;
    }).catch(function (err) {
      // Rollback on failure
      store.favorites = prevFavs;
      store.continueWatching.forEach(function (it) { if (it.contentId === cid) it.isFavorite = wasFav; });
      store.history.forEach(function (it) { if (it.contentId === cid) it.isFavorite = wasFav; });
      store.error = (err && err.message) || "No se pudo actualizar favoritos";
      rebuildIndexes();
      emitChange();
      return wasFav;
    });
  }

  function dismissContinueWatching(watchKey) {
    if (!watchKey) return Promise.resolve(false);
    var prevContinue = store.continueWatching.slice();
    store.continueWatching = store.continueWatching.filter(function (x) { return x.watchKey !== watchKey; });
    store.history.forEach(function (x) { if (x.watchKey === watchKey) x.dismissedFromContinue = true; });
    rebuildIndexes();
    emitChange();

    return apiCall("libraryDismissContinue", { watchKey: watchKey })
      .then(function () { return true; })
      .catch(function (err) {
        store.continueWatching = prevContinue;
        store.error = (err && err.message) || "No se pudo quitar de Continuar viendo";
        rebuildIndexes();
        emitChange();
        return false;
      });
  }

  function removeHistoryItem(watchKey) {
    if (!watchKey) return Promise.resolve(false);
    var prevContinue = store.continueWatching.slice();
    var prevHistory = store.history.slice();
    store.continueWatching = store.continueWatching.filter(function (x) { return x.watchKey !== watchKey; });
    store.history = store.history.filter(function (x) { return x.watchKey !== watchKey; });
    rebuildIndexes();
    emitChange();

    return apiCall("libraryRemoveHistory", { watchKey: watchKey })
      .then(function () { return true; })
      .catch(function (err) {
        store.continueWatching = prevContinue;
        store.history = prevHistory;
        store.error = (err && err.message) || "No se pudo eliminar del historial";
        rebuildIndexes();
        emitChange();
        return false;
      });
  }

  function clearHistory() {
    var prevContinue = store.continueWatching.slice();
    var prevHistory = store.history.slice();
    store.continueWatching = [];
    store.history = [];
    store.favorites.forEach(function (f) {
      f.positionSec = 0; f.progressPct = 0; f.completed = false; f.watchKey = null;
    });
    rebuildIndexes();
    emitChange();

    return apiCall("libraryClearHistory", {})
      .then(function () { return true; })
      .catch(function (err) {
        store.continueWatching = prevContinue;
        store.history = prevHistory;
        store.error = (err && err.message) || "No se pudo borrar el historial";
        rebuildIndexes();
        emitChange();
        return false;
      });
  }

  // =========================================================================
  // Unified Playback Lifecycle Tracker (All 3 VOD paths)
  // =========================================================================
  function getCurrentPlaybackMeta() {
    if (store.activeSession && store.activeSession.contentId) {
      return store.activeSession;
    }
    var X = window.X;
    if (X && X.playerMode === "vod" && X.playerItem && X.playerItem.id) {
      var item = X.playerItem;
      var ep = X.playerEpisode;
      var cid = String(item.id);
      var hasMultiEp = (Array.isArray(item.episodes) && item.episodes.length > 1) || (Array.isArray(item.seasons) && item.seasons.length > 1);
      var isSeries = Boolean(item.type === "teleplay" || hasMultiEp || /^mz_(?:tvshows|animes|novels)_/i.test(cid));
      var eid = isSeries && ep && ep.id && String(ep.id) !== cid ? String(ep.id) : "";
      return {
        contentId: cid,
        seriesId: isSeries ? cid : null,
        episodeId: eid,
        seasonNumber: isSeries ? (ep && ep.season != null ? Number(ep.season) : (X.playerSeasonIndex != null ? Number(X.playerSeasonIndex) + 1 : null)) : null,
        episodeNumber: isSeries && ep && (ep.number || ep.seriesNumber) ? Number(ep.number || ep.seriesNumber) : null,
        episodeTitle: isSeries && ep && (ep.title || ep.name) ? String(ep.title || ep.name) : "",
        title: String(item.title || item.name || "Contenido"),
        poster: String(item.poster || item.cover || ""),
        backdrop: String(item.landscape || ""),
        year: item.year ? String(item.year) : "",
        contentType: eid ? "episode" : (isSeries ? "series" : "movie"),
        source: cid.indexOf("vt:") === 0 ? "videoteca" : (cid.indexOf("mz_") === 0 ? "catalog" : "portal"),
      };
    }
    return null;
  }

  function isVodPlayerActive() {
    var sp = document.getElementById("screen-player");
    if (!sp || !sp.classList.contains("is-active")) return false;
    var liveBar = document.getElementById("player-infobar");
    var vodBar = document.getElementById("player-vod-infobar");
    if (window.X && window.X.playerMode === "live" && !store.activeSession) return false;
    if (liveBar && liveBar.classList.contains("is-active") && !(vodBar && vodBar.classList.contains("is-active")) && !store.activeSession) {
      return false;
    }
    if (window.__xuperDesktopPlayback && window.__xuperDesktopPlayback.isLive && !store.activeSession) return false;
    return true;
  }

  function readVodClock() {
    if (typeof window.__xuperGetVodProgress === "function") {
      try {
        var r = window.__xuperGetVodProgress();
        if (r && r.isSeekable !== false) {
          return {
            positionSec: Math.max(0, Math.floor(Number(r.currentTime) || 0)),
            durationSec: Math.max(0, Math.floor(Number(r.duration) || 0)),
          };
        }
      } catch (_) {}
    }
    var video = document.getElementById("player-video");
    if (!video) return { positionSec: 0, durationSec: 0 };
    var pos = isFinite(video.currentTime) ? Math.max(0, Math.floor(video.currentTime)) : 0;
    var dur = isFinite(video.duration) && video.duration > 10 ? Math.floor(video.duration) : 0;
    return { positionSec: pos, durationSec: dur };
  }

  function buildProgressPayload(force, markCompleted) {
    if (!isVodPlayerActive() && !force) return null;
    var meta = getCurrentPlaybackMeta();
    if (!meta || !meta.contentId) return null;
    var clock = readVodClock();
    var pos = clock.positionSec;
    var dur = clock.durationSec;
    var completed = isCompletedMetrics(pos, dur, Boolean(markCompleted));

    if (pos < MIN_SAVE_POS_SEC && !completed) return null;
    var wk = buildWatchKey(meta.seriesId || meta.contentId, meta.episodeId);
    var now = Date.now();
    if (
      !force &&
      !completed &&
      store.lastSaved.key === wk &&
      Math.abs(pos - store.lastSaved.pos) < MIN_POS_DELTA_SEC &&
      store.lastSaved.dur === dur &&
      store.lastSaved.completed === completed
    ) {
      return null;
    }
    return {
      watchKey: wk,
      payload: {
        contentId: meta.contentId,
        seriesId: meta.seriesId || null,
        episodeId: meta.episodeId || "",
        seasonNumber: meta.seasonNumber != null ? meta.seasonNumber : null,
        episodeNumber: meta.episodeNumber != null ? meta.episodeNumber : null,
        episodeTitle: meta.episodeTitle || "",
        title: meta.title || "Contenido",
        poster: meta.poster || "",
        backdrop: meta.backdrop || "",
        year: meta.year || "",
        contentType: meta.contentType || "movie",
        source: meta.source || "catalog",
        positionSec: completed && dur > 0 ? dur : pos,
        durationSec: dur,
        completed: completed,
        lastWatchedAt: now,
        force: Boolean(force),
      },
    };
  }

  function flushProgress(force, markCompleted, useBeacon) {
    var built = buildProgressPayload(Boolean(force), Boolean(markCompleted));
    if (!built) return Promise.resolve(null);
    var p = built.payload;
    store.lastSaved = {
      key: built.watchKey,
      pos: p.positionSec,
      dur: p.durationSec,
      completed: p.completed,
      at: p.lastWatchedAt,
    };

    // Immediate local UI sync so Home rail / History / Favorites update without lag
    var pct = p.completed ? 100 : (p.durationSec > 0 ? Math.min(99, Math.max(1, Math.round((p.positionSec / p.durationSec) * 1000) / 10)) : 0);
    upsertLocalProgressItem({
      watchKey: built.watchKey,
      contentId: p.seriesId || p.contentId,
      seriesId: p.seriesId,
      episodeId: p.episodeId,
      seasonNumber: p.seasonNumber,
      episodeNumber: p.episodeNumber,
      episodeTitle: p.episodeTitle,
      contentType: p.episodeId ? "episode" : p.contentType,
      title: p.title,
      poster: p.poster,
      backdrop: p.backdrop,
      year: p.year,
      source: p.source,
      positionSec: p.positionSec,
      durationSec: p.durationSec,
      progressPct: pct,
      completed: p.completed,
      dismissedFromContinue: false,
      lastWatchedAt: p.lastWatchedAt,
      isFavorite: isFavorite(p.seriesId || p.contentId),
    });

    if (useBeacon) {
      apiBeacon("librarySaveProgress", p);
      return Promise.resolve({ saved: true, beacon: true });
    }
    return apiCall("librarySaveProgress", p).then(function (res) {
      if (res && res.item) upsertLocalProgressItem(res.item);
      return res;
    }).catch(function () { return null; });
  }

  function setActiveSession(meta) {
    if (store.activeSession && meta &&
        (store.activeSession.contentId !== meta.contentId || store.activeSession.episodeId !== meta.episodeId)) {
      flushProgress(true, false, false);
    }
    store.activeSession = meta || null;
    store.lastSaved = { key: "", pos: -1, dur: 0, completed: false, at: 0 };
    syncPlayerFavButton();
  }

  function clearActiveSession() {
    store.activeSession = null;
    syncPlayerFavButton();
  }

  // =========================================================================
  // Playback Resume Launcher
  // =========================================================================
  function resumeOrOpenItem(item, opts) {
    if (!item) return;
    var options = opts || {};
    var resumeSec = options.fromStart ? 0 : (item.completed ? 0 : Math.max(0, Math.floor(Number(item.positionSec) || 0)));
    closeLibraryModal();

    // If clicked from Settings/History screen, leave settings screen cleanly
    var settingsScreen = document.getElementById("screen-settings");
    if (settingsScreen && settingsScreen.classList.contains("is-active")) {
      settingsScreen.classList.remove("is-active", "is-history-view");
    }

    var cid = String(item.contentId || item.id || "");
    var isVideoteca = item.source === "videoteca" || cid.indexOf("vt:") === 0;
    if (isVideoteca && window.XuperDesktopVideoteca && typeof window.XuperDesktopVideoteca.playItem === "function") {
      window.XuperDesktopVideoteca.playItem({
        id: cid,
        title: item.title,
        poster: item.poster,
        year: item.year,
      }, { resumeSec: resumeSec });
      return;
    }

    // Series favorite without specific episode -> open episode browser
    var isSeriesCard = !item.episodeId && (item.contentType === "series" || cid.indexOf("mz_tvshows_") === 0 || cid.indexOf("mz_animes_") === 0 || cid.indexOf("mz_novels_") === 0);
    if (isSeriesCard && window.XuperDesktopCatalog && typeof window.XuperDesktopCatalog.openSeriesEpisodes === "function") {
      window.XuperDesktopCatalog.openSeriesEpisodes({
        id: cid,
        title: item.title,
        poster: item.poster,
        year: item.year,
        kind: "serie",
      });
      return;
    }

    // Play movie or specific episode via unified Catalog Player with exact resumeSec
    if (window.XuperDesktopCatalog && typeof window.XuperDesktopCatalog.playItem === "function") {
      var isEpItem = Boolean(item.episodeId) || item.contentType === "episode";
      var epTag = (isEpItem && (item.seasonNumber || item.episodeNumber))
        ? (" - " + (item.seasonNumber ? "T" + item.seasonNumber : "") + (item.episodeNumber ? "E" + item.episodeNumber : ""))
        : "";
      window.XuperDesktopCatalog.playItem({
        contentId: cid,
        seriesId: item.seriesId || (item.episodeId ? cid : null),
        seriesTitle: item.title,
        episodeId: item.episodeId || "",
        seasonNumber: item.seasonNumber,
        episodeNumber: item.episodeNumber,
        episodeTitle: item.episodeTitle || "",
        title: item.title,
        displayTitle: (item.title || "Contenido") + epTag,
        poster: item.poster || "",
        year: item.year || "",
        contentType: item.episodeId ? "episode" : (item.contentType || "movie"),
        source: item.source || "catalog",
        resumeSec: resumeSec,
      });
    }
  }

  // =========================================================================
  // UI 1: Live Home "Continuar viendo" Rail (Destacados page)
  // =========================================================================
  function findDestacadosPage() {
    var pages = document.querySelectorAll("#home-pages .home-page");
    return pages && pages.length > 1 ? pages[1] : null;
  }

  function hideLegacyContinueRail(page) {
    if (!page) return;
    var subs = page.querySelectorAll(".kids-subtitle");
    for (var i = 0; i < subs.length; i++) {
      var el = subs[i];
      if (el.id === "cw-home-title") continue;
      if (String(el.textContent || "").trim().toLowerCase() === "continuar viendo") {
        el.style.display = "none";
        var next = el.nextElementSibling;
        if (next && next.classList.contains("catalog-rail") && next.id !== "cw-home-rail") {
          next.style.display = "none";
        }
      }
    }
  }

  function renderHomeContinueRail() {
    var page = findDestacadosPage();
    if (!page || !page.children || !page.children.length) return;
    hideLegacyContinueRail(page);

    var items = store.continueWatching || [];
    var wrap = document.getElementById("cw-home-rail-wrap");
    var railShiftPx = 468;

    // Detect the top coordinate of the first real catalog rail below the hero banner (e.g. 496px in redesign)
    var children = Array.prototype.slice.call(page.children);
    var insertTop = Infinity;
    for (var k = 0; k < children.length; k++) {
      var el = children[k];
      if (el.id === "cw-home-rail-wrap" || el.style.display === "none") continue;
      if (el.classList.contains("kids-subtitle") || el.classList.contains("catalog-rail")) {
        var baseT = el.dataset.cwBaseTop !== undefined ? parseFloat(el.dataset.cwBaseTop) : parseFloat(el.style.top);
        if (isFinite(baseT) && baseT < insertTop) insertTop = baseT;
      }
    }
    if (!isFinite(insertTop)) insertTop = 496;

    // Record original top positions of all rails/subtitles at or below insertTop
    for (var i = 0; i < children.length; i++) {
      var ch = children[i];
      if (ch.id === "cw-home-rail-wrap" || ch.style.display === "none") continue;
      if (ch.dataset.cwBaseTop === undefined) {
        var topVal = parseFloat(ch.style.top);
        if (isFinite(topVal) && topVal >= insertTop - 4) {
          ch.dataset.cwBaseTop = String(topVal);
        }
      }
    }

    if (!items.length) {
      if (wrap && wrap.parentNode) wrap.parentNode.removeChild(wrap);
      for (var r = 0; r < children.length; r++) {
        if (children[r].dataset.cwBaseTop !== undefined) {
          children[r].style.top = children[r].dataset.cwBaseTop + "px";
        }
      }
      return;
    }

    // Shift subsequent rails downward cleanly so nothing overlaps
    for (var s = 0; s < children.length; s++) {
      if (children[s].dataset.cwBaseTop !== undefined) {
        children[s].style.top = (parseFloat(children[s].dataset.cwBaseTop) + railShiftPx) + "px";
      }
    }

    if (!wrap) {
      wrap = document.createElement("div");
      wrap.id = "cw-home-rail-wrap";
      wrap.className = "cw-home-rail-wrap";
      wrap.style.position = "absolute";
      wrap.style.left = "48px";
      wrap.style.width = "1824px";
      wrap.style.height = "436px";
      page.insertBefore(wrap, page.firstChild);
    }
    wrap.style.top = insertTop + "px";

    var html =
      '<div class="cw-rail-header">' +
        '<div class="kids-subtitle cw-rail-title" id="cw-home-title">Continuar viendo</div>' +
        '<button type="button" class="cw-rail-all-btn" id="cw-home-all-btn">Ver mi biblioteca →</button>' +
      '</div>' +
      '<div class="cw-rail-scroller" id="cw-home-rail">';

    items.slice(0, 12).forEach(function (it) {
      var pct = Math.min(99, Math.max(4, Math.round(it.progressPct || 0)));
      var epLabel = (it.seasonNumber || it.episodeNumber)
        ? ((it.seasonNumber ? "T" + it.seasonNumber + " · " : "") + (it.episodeNumber ? "E" + it.episodeNumber : "Ep."))
        : "";
      var timeMeta = it.durationSec > 0
        ? (fmtDuration(it.positionSec) + " / " + fmtDuration(it.durationSec))
        : fmtDuration(it.positionSec);
      var subMeta = epLabel ? (epLabel + " · " + timeMeta) : timeMeta;
      var fav = isFavorite(it.contentId);
      html +=
        '<div class="cw-rail-card" tabindex="0" role="button" data-watch-key="' + escHtml(it.watchKey) + '" data-content-id="' + escHtml(it.contentId) + '">' +
          '<div class="cw-rail-poster-wrap">' +
            '<img class="cw-rail-poster" loading="eager" decoding="async" alt="" src="' + escHtml(it.poster || PLACEHOLDER_POSTER) + '">' +
            '<div class="cw-rail-shade"></div>' +
            '<div class="cw-rail-play-pill">▶ Reanudar</div>' +
            '<div class="cw-rail-actions">' +
              '<button type="button" class="cw-card-fav' + (fav ? ' is-fav' : '') + '" data-fav-id="' + escHtml(it.contentId) + '" data-cw-fav="' + escHtml(it.watchKey) + '" title="' + (fav ? 'Quitar de favoritos' : 'Añadir a favoritos') + '" aria-label="Favorito">' + (fav ? '★' : '☆') + '</button>' +
              '<button type="button" class="cw-card-remove" data-cw-remove="' + escHtml(it.watchKey) + '" title="Quitar de Continuar viendo" aria-label="Quitar">×</button>' +
            '</div>' +
            '<div class="cw-rail-badge">' + escHtml(subMeta) + '</div>' +
            '<div class="cw-rail-prog"><div class="cw-rail-prog-fill" style="width:' + pct + '%"></div></div>' +
          '</div>' +
          '<div class="cw-rail-card-title">' + escHtml(it.title) + '</div>' +
        '</div>';
    });
    html += '</div>';
    wrap.innerHTML = html;

    var allBtn = wrap.querySelector("#cw-home-all-btn");
    if (allBtn) {
      allBtn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        openLibraryModal("continue");
      });
    }

    var cards = wrap.querySelectorAll(".cw-rail-card");
    for (var c = 0; c < cards.length; c++) {
      (function (card) {
        var wk = card.getAttribute("data-watch-key");
        var item = items.find(function (x) { return x.watchKey === wk; });
        if (!item) return;
        card.addEventListener("click", function () { resumeOrOpenItem(item); });
        card.addEventListener("keydown", function (ev) {
          if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); resumeOrOpenItem(item); }
        });
        var remBtn = card.querySelector("[data-cw-remove]");
        if (remBtn) {
          remBtn.addEventListener("click", function (ev) {
            ev.stopPropagation();
            dismissContinueWatching(wk);
          });
        }
        var favBtn = card.querySelector("[data-cw-fav]");
        if (favBtn) {
          favBtn.addEventListener("click", function (ev) {
            ev.stopPropagation();
            toggleFavorite(item);
          });
        }
      })(cards[c]);
    }
  }

  // =========================================================================
  // UI 2: Dedicated "Mi Biblioteca" Hub (Modal + Sidebar HISTORIAL integration)
  // =========================================================================
  var uiState = {
    activeTab: "continue", // 'continue' | 'history' | 'favorites'
    confirmClearHistory: false,
    confirmTimer: null,
  };

  function buildLibraryHubMarkup(tab, containerKind) {
    var cwCount = store.continueWatching.length;
    var histCount = store.history.length;
    var favCount = store.favorites.length;

    var headerHtml =
      '<div class="xlib-header">' +
        '<div class="xlib-title-wrap">' +
          '<div class="xlib-title">Mi Biblioteca</div>' +
          '<div class="xlib-sub">Progreso, historial y favoritos guardados localmente</div>' +
        '</div>' +
        '<div class="xlib-tabs" role="tablist">' +
          '<button type="button" class="xlib-tab' + (tab === "continue" ? " is-active" : "") + '" data-xlib-tab="continue" role="tab" aria-selected="' + (tab === "continue") + '">▶ Continuar viendo <span class="xlib-pill">' + cwCount + '</span></button>' +
          '<button type="button" class="xlib-tab' + (tab === "history" ? " is-active" : "") + '" data-xlib-tab="history" role="tab" aria-selected="' + (tab === "history") + '">🕒 Historial <span class="xlib-pill">' + histCount + '</span></button>' +
          '<button type="button" class="xlib-tab' + (tab === "favorites" ? " is-active" : "") + '" data-xlib-tab="favorites" role="tab" aria-selected="' + (tab === "favorites") + '">★ Favoritos <span class="xlib-pill">' + favCount + '</span></button>' +
        '</div>' +
        '<div class="xlib-header-actions">' +
          (tab === "history" && histCount > 0
            ? '<button type="button" class="xlib-danger-btn' + (uiState.confirmClearHistory ? ' is-armed' : '') + '" data-xlib-clear-history>' + (uiState.confirmClearHistory ? '¿Confirmar borrado?' : '🗑 Borrar historial') + '</button>'
            : '') +
          (containerKind === "modal"
            ? '<button type="button" class="xlib-close" id="xlib-close" title="Cerrar (Esc)" aria-label="Cerrar">×</button>'
            : '') +
        '</div>' +
      '</div>';

    var bodyHtml = '<div class="xlib-body">';
    if (store.error) {
      bodyHtml +=
        '<div class="xlib-error">' +
          '<span>⚠ ' + escHtml(store.error) + '</span>' +
          '<button type="button" class="xlib-retry-btn" data-xlib-retry>Reintentar</button>' +
        '</div>';
    }

    if (store.loading && !store.loaded) {
      bodyHtml += '<div class="xlib-grid">';
      for (var sk = 0; sk < 6; sk++) {
        bodyHtml += '<div class="xlib-card xlib-skeleton"><div class="xlib-poster-box"></div><div class="xlib-skel-line"></div><div class="xlib-skel-line short"></div></div>';
      }
      bodyHtml += '</div>';
    } else if (tab === "continue") {
      if (!cwCount) {
        bodyHtml +=
          '<div class="xlib-empty">' +
            '<div class="xlib-empty-icon">▶</div>' +
            '<div class="xlib-empty-title">Nada pendiente por ahora</div>' +
            '<div class="xlib-empty-desc">Cuando pauses una película o episodio, aparecerá aquí con tu progreso exacto para reanudar al instante.</div>' +
          '</div>';
      } else {
        bodyHtml += '<div class="xlib-grid">';
        store.continueWatching.forEach(function (it) {
          var pct = Math.min(99, Math.max(4, Math.round(it.progressPct || 0)));
          var epTag = (it.seasonNumber || it.episodeNumber)
            ? ((it.seasonNumber ? "T" + it.seasonNumber + " · " : "") + (it.episodeNumber ? "E" + it.episodeNumber : "Ep."))
            : (it.contentType === "movie" ? "Película" : "");
          var rem = fmtRemaining(it.positionSec, it.durationSec);
          var timeTxt = it.durationSec > 0 ? (fmtDuration(it.positionSec) + " / " + fmtDuration(it.durationSec)) : fmtDuration(it.positionSec);
          var fav = isFavorite(it.contentId);
          bodyHtml +=
            '<div class="xlib-card" tabindex="0" role="button" data-xlib-play="continue" data-watch-key="' + escHtml(it.watchKey) + '">' +
              '<div class="xlib-poster-box">' +
                '<img class="xlib-poster" loading="lazy" decoding="async" alt="" src="' + escHtml(it.poster || PLACEHOLDER_POSTER) + '">' +
                '<div class="xlib-poster-shade"></div>' +
                '<span class="xlib-play-chip">▶ Reanudar</span>' +
                '<div class="xlib-card-tools">' +
                  '<button type="button" class="cw-card-fav' + (fav ? ' is-fav' : '') + '" data-fav-id="' + escHtml(it.contentId) + '" data-xlib-fav="' + escHtml(it.watchKey) + '" title="' + (fav ? 'Quitar de favoritos' : 'Añadir a favoritos') + '" aria-label="Favorito">' + (fav ? '★' : '☆') + '</button>' +
                  '<button type="button" class="cw-card-remove" data-xlib-dismiss="' + escHtml(it.watchKey) + '" title="Quitar de Continuar viendo" aria-label="Quitar">×</button>' +
                '</div>' +
                '<div class="xlib-prog"><div class="xlib-prog-fill" style="width:' + pct + '%"></div></div>' +
              '</div>' +
              '<div class="xlib-card-body">' +
                '<div class="xlib-card-title">' + escHtml(it.title) + '</div>' +
                '<div class="xlib-card-meta">' + escHtml([epTag, timeTxt].filter(Boolean).join(" · ")) + '</div>' +
                '<div class="xlib-card-sub">' + escHtml([rem, fmtRelativeTime(it.lastWatchedAt)].filter(Boolean).join(" · ")) + '</div>' +
              '</div>' +
            '</div>';
        });
        bodyHtml += '</div>';
      }
    } else if (tab === "history") {
      if (!histCount) {
        bodyHtml +=
          '<div class="xlib-empty">' +
            '<div class="xlib-empty-icon">🕒</div>' +
            '<div class="xlib-empty-title">Tu historial está vacío</div>' +
            '<div class="xlib-empty-desc">Las películas y episodios que reproduzcas se registrarán aquí con su progreso y estado de finalización.</div>' +
          '</div>';
      } else {
        bodyHtml += '<div class="xlib-grid">';
        store.history.forEach(function (it) {
          var pct = it.completed ? 100 : Math.min(99, Math.max(0, Math.round(it.progressPct || 0)));
          var epTag = (it.seasonNumber || it.episodeNumber)
            ? ((it.seasonNumber ? "T" + it.seasonNumber + " · " : "") + (it.episodeNumber ? "E" + it.episodeNumber : "Ep."))
            : (it.contentType === "movie" ? "Película" : "");
          var timeTxt = it.durationSec > 0 ? (fmtDuration(it.positionSec) + " / " + fmtDuration(it.durationSec)) : fmtDuration(it.positionSec);
          var statusBadge = it.completed
            ? '<span class="xlib-status-badge is-done">✓ Visto</span>'
            : '<span class="xlib-status-badge">' + pct + '% visto</span>';
          var fav = isFavorite(it.contentId);
          bodyHtml +=
            '<div class="xlib-card" tabindex="0" role="button" data-xlib-play="history" data-watch-key="' + escHtml(it.watchKey) + '">' +
              '<div class="xlib-poster-box">' +
                '<img class="xlib-poster" loading="lazy" decoding="async" alt="" src="' + escHtml(it.poster || PLACEHOLDER_POSTER) + '">' +
                '<div class="xlib-poster-shade"></div>' +
                statusBadge +
                '<div class="xlib-card-tools">' +
                  '<button type="button" class="cw-card-fav' + (fav ? ' is-fav' : '') + '" data-fav-id="' + escHtml(it.contentId) + '" data-xlib-fav-hist="' + escHtml(it.watchKey) + '" title="' + (fav ? 'Quitar de favoritos' : 'Añadir a favoritos') + '" aria-label="Favorito">' + (fav ? '★' : '☆') + '</button>' +
                  '<button type="button" class="cw-card-remove" data-xlib-del-hist="' + escHtml(it.watchKey) + '" title="Eliminar del historial" aria-label="Eliminar">🗑</button>' +
                '</div>' +
                '<div class="xlib-prog"><div class="xlib-prog-fill' + (it.completed ? ' is-done' : '') + '" style="width:' + pct + '%"></div></div>' +
              '</div>' +
              '<div class="xlib-card-body">' +
                '<div class="xlib-card-title">' + escHtml(it.title) + '</div>' +
                '<div class="xlib-card-meta">' + escHtml([epTag, timeTxt].filter(Boolean).join(" · ")) + '</div>' +
                '<div class="xlib-card-sub">' + escHtml(fmtRelativeTime(it.lastWatchedAt)) + '</div>' +
              '</div>' +
            '</div>';
        });
        bodyHtml += '</div>';
      }
    } else {
      if (!favCount) {
        bodyHtml +=
          '<div class="xlib-empty">' +
            '<div class="xlib-empty-icon">★</div>' +
            '<div class="xlib-empty-title">Aún no tienes favoritos</div>' +
            '<div class="xlib-empty-desc">Pulsa la estrella ☆ en cualquier película, serie o reproductor para guardarla en tu lista de favoritos.</div>' +
          '</div>';
      } else {
        bodyHtml += '<div class="xlib-grid">';
        store.favorites.forEach(function (it) {
          var pct = it.completed ? 100 : Math.min(99, Math.max(0, Math.round(it.progressPct || 0)));
          var typeLabel = it.contentType === "series" ? "Serie" : "Película";
          bodyHtml +=
            '<div class="xlib-card" tabindex="0" role="button" data-xlib-play="favorites" data-content-id="' + escHtml(it.contentId) + '">' +
              '<div class="xlib-poster-box">' +
                '<img class="xlib-poster" loading="lazy" decoding="async" alt="" src="' + escHtml(it.poster || PLACEHOLDER_POSTER) + '">' +
                '<div class="xlib-poster-shade"></div>' +
                '<span class="xlib-type-badge">' + escHtml(typeLabel) + '</span>' +
                '<div class="xlib-card-tools">' +
                  '<button type="button" class="cw-card-fav is-fav" data-fav-id="' + escHtml(it.contentId) + '" data-xlib-unfav="' + escHtml(it.contentId) + '" title="Quitar de favoritos" aria-label="Quitar de favoritos">★</button>' +
                '</div>' +
                (pct > 0 ? '<div class="xlib-prog"><div class="xlib-prog-fill' + (it.completed ? ' is-done' : '') + '" style="width:' + pct + '%"></div></div>' : '') +
              '</div>' +
              '<div class="xlib-card-body">' +
                '<div class="xlib-card-title">' + escHtml(it.title) + '</div>' +
                '<div class="xlib-card-meta">' + escHtml([it.year, it.completed ? "✓ Visto" : (pct > 0 ? pct + "% visto" : "")].filter(Boolean).join(" · ")) + '</div>' +
                '<div class="xlib-card-sub">' + escHtml(fmtRelativeTime(it.addedAt)) + '</div>' +
              '</div>' +
            '</div>';
        });
        bodyHtml += '</div>';
      }
    }

    bodyHtml += '</div>';
    return headerHtml + bodyHtml;
  }

  function bindLibraryHubEvents(container, containerKind) {
    if (!container) return;
    var tabBtns = container.querySelectorAll("[data-xlib-tab]");
    for (var i = 0; i < tabBtns.length; i++) {
      tabBtns[i].addEventListener("click", function (ev) {
        ev.stopPropagation();
        uiState.activeTab = this.getAttribute("data-xlib-tab") || "continue";
        uiState.confirmClearHistory = false;
        renderLibrarySurfaces();
      });
    }

    var closeBtn = container.querySelector("#xlib-close");
    if (closeBtn) {
      closeBtn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        closeLibraryModal();
      });
    }

    var retryBtn = container.querySelector("[data-xlib-retry]");
    if (retryBtn) {
      retryBtn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        refreshSnapshot();
      });
    }

    var clearBtn = container.querySelector("[data-xlib-clear-history]");
    if (clearBtn) {
      clearBtn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        if (!uiState.confirmClearHistory) {
          uiState.confirmClearHistory = true;
          if (uiState.confirmTimer) clearTimeout(uiState.confirmTimer);
          uiState.confirmTimer = setTimeout(function () {
            uiState.confirmClearHistory = false;
            renderLibrarySurfaces();
          }, 4000);
          renderLibrarySurfaces();
          return;
        }
        uiState.confirmClearHistory = false;
        if (uiState.confirmTimer) clearTimeout(uiState.confirmTimer);
        clearHistory();
      });
    }

    var cards = container.querySelectorAll("[data-xlib-play]");
    for (var c = 0; c < cards.length; c++) {
      (function (card) {
        var mode = card.getAttribute("data-xlib-play");
        var wk = card.getAttribute("data-watch-key");
        var cid = card.getAttribute("data-content-id");
        var item = mode === "favorites"
          ? store.favorites.find(function (x) { return x.contentId === cid; })
          : (mode === "continue" ? store.continueWatching : store.history).find(function (x) { return x.watchKey === wk; });
        if (!item) return;

        card.addEventListener("click", function () { resumeOrOpenItem(item); });
        card.addEventListener("keydown", function (ev) {
          if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); resumeOrOpenItem(item); }
        });

        var dismissBtn = card.querySelector("[data-xlib-dismiss]");
        if (dismissBtn) {
          dismissBtn.addEventListener("click", function (ev) {
            ev.stopPropagation();
            dismissContinueWatching(wk);
          });
        }
        var delHistBtn = card.querySelector("[data-xlib-del-hist]");
        if (delHistBtn) {
          delHistBtn.addEventListener("click", function (ev) {
            ev.stopPropagation();
            removeHistoryItem(wk);
          });
        }
        var favBtn = card.querySelector("[data-xlib-fav], [data-xlib-fav-hist], [data-xlib-unfav]");
        if (favBtn) {
          favBtn.addEventListener("click", function (ev) {
            ev.stopPropagation();
            toggleFavorite(item);
          });
        }
      })(cards[c]);
    }
  }

  function mountLibraryModal() {
    var homeScreen = document.getElementById("screen-home");
    var appRoot = document.getElementById("app");
    if (!homeScreen || !appRoot || document.getElementById("xlib-overlay")) return;

    var openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.id = "xlib-open-btn";
    openBtn.className = "xlib-open-btn";
    openBtn.title = "Continuar viendo, Historial y Favoritos";
    openBtn.innerHTML = '<span>★ Mi Biblioteca</span><span class="xlib-open-badge" id="xlib-open-badge" style="display:none">0</span>';
    openBtn.addEventListener("click", function (ev) {
      ev.stopPropagation();
      openLibraryModal(store.continueWatching.length ? "continue" : "favorites");
    });
    homeScreen.appendChild(openBtn);

    var overlay = document.createElement("div");
    overlay.id = "xlib-overlay";
    overlay.className = "xlib-overlay";
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.setAttribute("aria-label", "Mi Biblioteca");
    overlay.innerHTML = '<div class="xlib-shell" id="xlib-shell"></div>';
    overlay.addEventListener("click", function (ev) {
      if (ev.target === overlay) closeLibraryModal();
    });
    appRoot.appendChild(overlay);
  }

  function openLibraryModal(tab) {
    var overlay = document.getElementById("xlib-overlay");
    if (!overlay) return;
    if (tab) uiState.activeTab = tab;
    uiState.confirmClearHistory = false;
    overlay.classList.add("is-open");
    renderLibrarySurfaces();
    refreshSnapshot();
  }

  function closeLibraryModal() {
    var overlay = document.getElementById("xlib-overlay");
    if (overlay) overlay.classList.remove("is-open");
    uiState.confirmClearHistory = false;
  }

  function renderEmbeddedHistoryPanel() {
    var settingsScreen = document.getElementById("screen-settings");
    if (!settingsScreen || !settingsScreen.classList.contains("is-active") || !settingsScreen.classList.contains("is-history-view")) {
      return;
    }
    var panel = settingsScreen.querySelector(".history-panel");
    if (!panel) return;
    panel.classList.add("xlib-embedded-panel");
    panel.innerHTML = '<div class="xlib-embedded-shell">' + buildLibraryHubMarkup(uiState.activeTab, "embedded") + '</div>';
    bindLibraryHubEvents(panel, "embedded");
  }

  function renderLibrarySurfaces() {
    var badge = document.getElementById("xlib-open-badge");
    if (badge) {
      var n = store.continueWatching.length;
      badge.textContent = String(n);
      badge.style.display = n > 0 ? "inline-flex" : "none";
    }
    var overlay = document.getElementById("xlib-overlay");
    var shell = document.getElementById("xlib-shell");
    if (overlay && shell && overlay.classList.contains("is-open")) {
      shell.innerHTML = buildLibraryHubMarkup(uiState.activeTab, "modal");
      bindLibraryHubEvents(shell, "modal");
    }
    renderEmbeddedHistoryPanel();
    renderHomeContinueRail();
    syncAllFavoriteIndicators();
    syncPlayerFavButton();
    syncDetailScreen();
  }

  // =========================================================================
  // UI 3: Synchronized Favorite & Progress Indicators Across Every Screen
  // =========================================================================
  function syncAllFavoriteIndicators() {
    var btns = document.querySelectorAll("[data-fav-id]");
    for (var i = 0; i < btns.length; i++) {
      var b = btns[i];
      var cid = b.getAttribute("data-fav-id");
      if (!cid) continue;
      var fav = isFavorite(cid);
      b.classList.toggle("is-fav", fav);
      if (b.id === "dcat-ep-fav") {
        b.textContent = fav ? "★ En favoritos" : "☆ Favorito";
      } else {
        b.textContent = fav ? "★" : "☆";
      }
      b.title = fav ? "Quitar de favoritos" : "Añadir a favoritos";
    }
  }

  function syncPlayerFavButton() {
    var btn = document.getElementById("dpb-fav");
    if (!btn) return;
    var meta = getCurrentPlaybackMeta();
    if (!meta || !meta.contentId) {
      btn.style.display = "none";
      return;
    }
    btn.style.display = "";
    var fav = isFavorite(meta.seriesId || meta.contentId);
    btn.classList.toggle("is-fav", fav);
    btn.textContent = fav ? "★" : "☆";
    btn.title = fav ? "Quitar de Favoritos" : "Añadir a Favoritos";
  }

  function wirePlayerFavButton() {
    var btn = document.getElementById("dpb-fav");
    if (!btn || btn.__xlibBound) return;
    btn.__xlibBound = true;
    btn.addEventListener("click", function (ev) {
      ev.stopPropagation();
      var meta = getCurrentPlaybackMeta();
      if (!meta || !meta.contentId) return;
      toggleFavorite({
        contentId: meta.seriesId || meta.contentId,
        title: meta.title,
        poster: meta.poster,
        backdrop: meta.backdrop,
        year: meta.year,
        contentType: meta.seriesId ? "series" : meta.contentType,
        source: meta.source,
      });
    });
    syncPlayerFavButton();
  }

  function syncDetailScreen() {
    var detailScreen = document.getElementById("screen-detail");
    var X = window.X;
    if (!detailScreen || !detailScreen.classList.contains("is-active") || !X || !X.detail || !X.detail.id) {
      return;
    }
    var item = X.detail;
    var cid = String(item.id);
    var fav = isFavorite(cid);
    var btnsWrap = document.getElementById("detail-buttons");
    if (!btnsWrap) return;

    var btns = btnsWrap.querySelectorAll(".detail-btn");
    for (var i = 0; i < btns.length; i++) {
      var b = btns[i];
      if (b._kind === "favorite") {
        b.classList.toggle("is-selected", fav);
        var lbl = b.querySelector(".detail-btn-label");
        if (lbl) lbl.textContent = fav ? "En favoritos" : "Favorito";
        if (!b.__xlibPatched) {
          b.__xlibPatched = true;
          var origActivate = typeof b._activate === "function" ? b._activate : null;
          var syncDetailFav = function () {
            var cur = window.X && window.X.detail;
            if (!cur || !cur.id) return;
            var targetId = String(cur.id);
            var isSeries = Boolean(cur.type === "teleplay" || (Array.isArray(cur.episodes) && cur.episodes.length));
            toggleFavorite({
              contentId: targetId,
              title: cur.title || cur.name || "Contenido",
              poster: cur.poster || cur.cover || "",
              backdrop: cur.landscape || "",
              year: cur.year ? String(cur.year) : "",
              contentType: isSeries ? "series" : "movie",
              source: targetId.indexOf("mz_") === 0 ? "catalog" : "portal",
            });
          };
          if (origActivate) {
            b._activate = function () {
              origActivate.call(this);
              syncDetailFav();
            };
          } else {
            b.addEventListener("click", syncDetailFav);
          }
        }
      } else if (b._kind === "fullscreen") {
        var epId = X.detailEpisode && X.detailEpisode.id ? String(X.detailEpisode.id) : "";
        var pos = getResumeSec(cid, epId);
        var playLbl = b.querySelector(".detail-btn-label");
        if (playLbl) {
          if (pos >= MIN_SAVE_POS_SEC) {
            playLbl.textContent = "Continuar · " + fmtDuration(pos);
            if (!X.resumePosition || X.resumePosition < MIN_SAVE_POS_SEC) {
              X.resumePosition = pos;
            }
          } else {
            playLbl.textContent = "Reproducir";
          }
        }
      }
    }
  }

  // =========================================================================
  // Playback Event Listeners & Observers
  // =========================================================================
  function mountPlaybackListeners() {
    var video = document.getElementById("player-video");
    if (!video || video.__xlibTracked) return;
    video.__xlibTracked = true;

    var periodicTimer = null;
    var seekSaveTimer = null;

    function startPeriodicTimer() {
      if (periodicTimer) return;
      periodicTimer = setInterval(function () {
        if (!video.paused && !video.ended && isVodPlayerActive()) {
          flushProgress(false, false, false);
        }
      }, SAVE_INTERVAL_MS);
    }

    function stopPeriodicTimer() {
      if (periodicTimer) {
        clearInterval(periodicTimer);
        periodicTimer = null;
      }
    }

    video.addEventListener("playing", function () {
      syncPlayerFavButton();
      startPeriodicTimer();
    });

    video.addEventListener("pause", function () {
      if (isVodPlayerActive()) {
        flushProgress(true, false, false);
      }
    });

    video.addEventListener("seeked", function () {
      if (!isVodPlayerActive()) return;
      if (seekSaveTimer) clearTimeout(seekSaveTimer);
      seekSaveTimer = setTimeout(function () {
        seekSaveTimer = null;
        if (isVodPlayerActive()) flushProgress(true, false, false);
      }, 1200);
    });

    video.addEventListener("ended", function () {
      stopPeriodicTimer();
      if (isVodPlayerActive()) {
        flushProgress(true, true, false);
      }
    });

    // Save immediately when leaving player screen
    var playerScreen = document.getElementById("screen-player");
    if (playerScreen && typeof MutationObserver !== "undefined") {
      var wasActive = playerScreen.classList.contains("is-active");
      new MutationObserver(function () {
        var nowActive = playerScreen.classList.contains("is-active");
        if (wasActive && !nowActive) {
          stopPeriodicTimer();
          flushProgress(true, false, false);
        } else if (!wasActive && nowActive) {
          syncPlayerFavButton();
        }
        wasActive = nowActive;
      }).observe(playerScreen, { attributes: true, attributeFilter: ["class"] });
    }

    // Save before exiting via Esc or #dpb-exit
    window.addEventListener("keydown", function (ev) {
      if (ev.key === "Escape" && isVodPlayerActive()) {
        flushProgress(true, false, false);
      }
    }, true);

    var dpbExit = document.getElementById("dpb-exit");
    if (dpbExit) {
      dpbExit.addEventListener("click", function () {
        if (isVodPlayerActive()) flushProgress(true, false, false);
      }, true);
    }

    // Flush reliably when window closes or hides
    function onAppClosing() {
      if (isVodPlayerActive()) {
        flushProgress(true, false, true);
      }
    }
    window.addEventListener("pagehide", onAppClosing);
    window.addEventListener("beforeunload", onAppClosing);
    document.addEventListener("visibilitychange", function () {
      if (document.hidden && isVodPlayerActive()) {
        flushProgress(true, false, true);
      }
    });
  }

  function mountDomObservers() {
    if (typeof MutationObserver === "undefined") return;
    var renderTimer = null;
    function scheduleSync() {
      if (renderTimer) return;
      renderTimer = setTimeout(function () {
        renderTimer = null;
        renderHomeContinueRail();
        renderEmbeddedHistoryPanel();
        syncDetailScreen();
        wirePlayerFavButton();
      }, 80);
    }

    var homePages = document.getElementById("home-pages");
    if (homePages) {
      new MutationObserver(function (mutations) {
        for (var mi = 0; mi < mutations.length; mi++) {
          var t = mutations[mi].target;
          if (t && t.id && t.id.indexOf("cw-home-") === 0) return;
        }
        scheduleSync();
      }).observe(homePages, { childList: true, subtree: true });
    }

    var targets = [
      document.getElementById("screen-settings"),
      document.getElementById("screen-detail"),
      document.getElementById("detail-buttons"),
    ];
    for (var i = 0; i < targets.length; i++) {
      if (!targets[i]) continue;
      new MutationObserver(scheduleSync).observe(targets[i], {
        childList: true,
        subtree: false,
        attributes: true,
        attributeFilter: ["class"],
      });
    }

    var settingsRight = document.getElementById("settings-right");
    if (settingsRight) {
      new MutationObserver(scheduleSync).observe(settingsRight, { childList: true });
    }
  }

  function init() {
    mountLibraryModal();
    wirePlayerFavButton();
    mountPlaybackListeners();
    mountDomObservers();
    subscribe(renderLibrarySurfaces);

    migrateLegacyOnce().then(function () {
      return refreshSnapshot();
    });
  }

  window.XuperLibrary = {
    getState: function () { return store; },
    subscribe: subscribe,
    refresh: refreshSnapshot,
    isFavorite: isFavorite,
    getProgress: getProgress,
    getResumeSec: getResumeSec,
    toggleFavorite: toggleFavorite,
    dismissContinueWatching: dismissContinueWatching,
    removeHistoryItem: removeHistoryItem,
    clearHistory: clearHistory,
    setActiveSession: setActiveSession,
    clearActiveSession: clearActiveSession,
    flushProgress: flushProgress,
    openLibrary: openLibraryModal,
    closeLibrary: closeLibraryModal,
    resumeOrOpenItem: resumeOrOpenItem,
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }
})();
