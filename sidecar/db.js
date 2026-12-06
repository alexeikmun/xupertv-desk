"use strict";
const fs = require("node:fs");
const path = require("node:path");

const COMPLETION_RATIO = 0.92;
const COMPLETION_TAIL_SEC = 30;
const MIN_DURATION_FOR_AUTO_COMPLETE = 60;
const MIN_POSITION_TO_SAVE = 5;

function openSqliteDriver(dbPath) {
  if (typeof Bun !== "undefined") {
    const { Database } = require("bun:sqlite");
    const db = new Database(dbPath, { create: true });
    return {
      driver: "bun:sqlite",
      exec: (sql) => db.exec(sql),
      prepare: (sql) => {
        const stmt = db.query(sql);
        return {
          run: (...params) => stmt.run(...params),
          get: (...params) => stmt.get(...params) || null,
          all: (...params) => stmt.all(...params),
        };
      },
      transaction: (fn) => db.transaction(fn),
      close: () => db.close(false),
    };
  }
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(dbPath);
  return {
    driver: "node:sqlite",
    exec: (sql) => db.exec(sql),
    prepare: (sql) => {
      const stmt = db.prepare(sql);
      return {
        run: (...params) => stmt.run(...params),
        get: (...params) => stmt.get(...params) || null,
        all: (...params) => stmt.all(...params),
      };
    },
    transaction: (fn) => (...args) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const res = fn(...args);
        db.exec("COMMIT");
        return res;
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch (_) {}
        throw err;
      }
    },
    close: () => db.close(),
  };
}

const MIGRATIONS = [
  {
    version: 1,
    name: "001_initial_library_schema",
    sql: `
      CREATE TABLE IF NOT EXISTS media_items (
        content_id TEXT PRIMARY KEY,
        content_type TEXT NOT NULL DEFAULT 'movie',
        title TEXT NOT NULL,
        poster TEXT NOT NULL DEFAULT '',
        backdrop TEXT NOT NULL DEFAULT '',
        year TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'catalog',
        duration_sec INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS watch_progress (
        watch_key TEXT PRIMARY KEY,
        content_id TEXT NOT NULL REFERENCES media_items(content_id) ON DELETE CASCADE,
        series_id TEXT NULL,
        episode_id TEXT NOT NULL DEFAULT '',
        season_number INTEGER NULL,
        episode_number INTEGER NULL,
        episode_title TEXT NOT NULL DEFAULT '',
        position_sec INTEGER NOT NULL DEFAULT 0,
        duration_sec INTEGER NOT NULL DEFAULT 0,
        progress_pct REAL NOT NULL DEFAULT 0,
        completed INTEGER NOT NULL DEFAULT 0,
        dismissed_from_continue INTEGER NOT NULL DEFAULT 0,
        last_watched_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS favorites (
        content_id TEXT PRIMARY KEY REFERENCES media_items(content_id) ON DELETE CASCADE,
        added_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_watch_progress_continue
        ON watch_progress(completed, dismissed_from_continue, last_watched_at DESC);

      CREATE INDEX IF NOT EXISTS idx_watch_progress_history
        ON watch_progress(last_watched_at DESC);

      CREATE INDEX IF NOT EXISTS idx_watch_progress_content
        ON watch_progress(content_id, episode_id);

      CREATE INDEX IF NOT EXISTS idx_watch_progress_series
        ON watch_progress(series_id, last_watched_at DESC);

      CREATE INDEX IF NOT EXISTS idx_favorites_added
        ON favorites(added_at DESC);
    `,
  },
];

function cleanStr(v, maxLen) {
  const s = String(v == null ? "" : v).trim();
  return maxLen && s.length > maxLen ? s.slice(0, maxLen) : s;
}

function cleanInt(v, min = 0, max = 86400 * 7) {
  const n = Math.floor(Number(v) || 0);
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

function cleanNullableInt(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function normalizeContentType(raw, hasEpisode) {
  const s = cleanStr(raw, 24).toLowerCase();
  if (hasEpisode || s === "episode" || s === "ep") return "episode";
  if (s === "series" || s === "serie" || s === "teleplay" || s === "tvshows" || s === "anime" || s === "animes" || s === "novels") {
    return "series";
  }
  return "movie";
}

function normalizeSource(raw, contentId) {
  const s = cleanStr(raw, 24).toLowerCase();
  if (s === "videoteca" || s === "catalog" || s === "portal") return s;
  if (contentId.startsWith("vt:")) return "videoteca";
  if (contentId.startsWith("mz_")) return "catalog";
  return "portal";
}

function buildWatchKey(contentId, episodeId) {
  return episodeId ? `${contentId}::${episodeId}` : contentId;
}

function computeProgressMetrics(positionSec, durationSec, forceCompleted) {
  const dur = cleanInt(durationSec, 0, 86400 * 2);
  let pos = cleanInt(positionSec, 0, 86400 * 2);
  if (dur > 0 && pos > dur) pos = dur;

  const autoComplete =
    dur >= MIN_DURATION_FOR_AUTO_COMPLETE &&
    (pos / dur >= COMPLETION_RATIO || dur - pos <= COMPLETION_TAIL_SEC);

  // Guard against premature stream-drop ended events early in a long video
  const validForceComplete =
    Boolean(forceCompleted) &&
    (dur < MIN_DURATION_FOR_AUTO_COMPLETE || pos >= Math.min(dur * 0.85, Math.max(0, dur - 45)));

  const completed = autoComplete || validForceComplete;
  if (completed && dur > 0) pos = dur;

  let progressPct = 0;
  if (completed) {
    progressPct = 100;
  } else if (dur > 0 && pos > 0) {
    progressPct = Math.min(99, Math.max(1, Math.round((pos / dur) * 1000) / 10));
  }
  return { positionSec: pos, durationSec: dur, progressPct, completed };
}

function formatWatchRow(row) {
  if (!row) return null;
  return {
    watchKey: row.watch_key,
    contentId: row.content_id,
    seriesId: row.series_id || null,
    episodeId: row.episode_id || "",
    seasonNumber: row.season_number != null ? Number(row.season_number) : null,
    episodeNumber: row.episode_number != null ? Number(row.episode_number) : null,
    episodeTitle: row.episode_title || "",
    contentType: row.episode_id ? "episode" : (row.content_type || "movie"),
    title: row.title || "Contenido",
    poster: row.poster || "",
    backdrop: row.backdrop || "",
    year: row.year || "",
    source: row.source || "catalog",
    positionSec: Number(row.position_sec || 0),
    durationSec: Number(row.duration_sec || 0),
    progressPct: Number(row.progress_pct || 0),
    completed: Boolean(row.completed),
    dismissedFromContinue: Boolean(row.dismissed_from_continue),
    lastWatchedAt: Number(row.last_watched_at || 0),
    isFavorite: Boolean(row.is_favorite),
  };
}

function formatFavoriteRow(row) {
  if (!row) return null;
  return {
    contentId: row.content_id,
    contentType: row.content_type || "movie",
    title: row.title || "Contenido",
    poster: row.poster || "",
    backdrop: row.backdrop || "",
    year: row.year || "",
    source: row.source || "catalog",
    addedAt: Number(row.added_at || 0),
    isFavorite: true,
    watchKey: row.watch_key || null,
    episodeId: row.episode_id || "",
    seasonNumber: row.season_number != null ? Number(row.season_number) : null,
    episodeNumber: row.episode_number != null ? Number(row.episode_number) : null,
    positionSec: Number(row.position_sec || 0),
    durationSec: Number(row.duration_sec || row.media_duration_sec || 0),
    progressPct: Number(row.progress_pct || 0),
    completed: Boolean(row.completed),
    lastWatchedAt: Number(row.last_watched_at || 0),
  };
}

class LibraryDB {
  constructor(dbPath) {
    this.dbPath = dbPath;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = openSqliteDriver(dbPath);
    this.driver = this.db.driver;
    this.closed = false;

    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
    `);
    this._runMigrations();
    this._prepareStatements();
  }

  _runMigrations() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at INTEGER NOT NULL
      );
    `);
    const appliedStmt = this.db.prepare("SELECT version FROM schema_migrations");
    const applied = new Set(appliedStmt.all().map((r) => Number(r.version)));
    const recordStmt = this.db.prepare(
      "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)"
    );

    for (const mig of MIGRATIONS) {
      if (applied.has(mig.version)) continue;
      const runMig = this.db.transaction(() => {
        this.db.exec(mig.sql);
        recordStmt.run(mig.version, mig.name, Date.now());
      });
      runMig();
    }
  }

  _prepareStatements() {
    this.stmtUpsertMedia = this.db.prepare(`
      INSERT INTO media_items (
        content_id, content_type, title, poster, backdrop, year, source, duration_sec, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(content_id) DO UPDATE SET
        content_type = CASE WHEN excluded.content_type != 'movie' OR media_items.content_type = 'movie' THEN excluded.content_type ELSE media_items.content_type END,
        title = CASE WHEN excluded.title != '' AND excluded.title != 'Contenido' THEN excluded.title ELSE media_items.title END,
        poster = CASE WHEN excluded.poster != '' THEN excluded.poster ELSE media_items.poster END,
        backdrop = CASE WHEN excluded.backdrop != '' THEN excluded.backdrop ELSE media_items.backdrop END,
        year = CASE WHEN excluded.year != '' THEN excluded.year ELSE media_items.year END,
        source = CASE WHEN excluded.source != '' THEN excluded.source ELSE media_items.source END,
        duration_sec = CASE WHEN excluded.duration_sec > 0 THEN excluded.duration_sec ELSE media_items.duration_sec END,
        updated_at = excluded.updated_at
    `);

    this.stmtGetProgressRaw = this.db.prepare(`
      SELECT * FROM watch_progress WHERE watch_key = ?
    `);

    this.stmtGetProgressJoined = this.db.prepare(`
      SELECT wp.*, mi.content_type, mi.title, mi.poster, mi.backdrop, mi.year, mi.source,
             CASE WHEN f.content_id IS NOT NULL THEN 1 ELSE 0 END AS is_favorite
      FROM watch_progress wp
      JOIN media_items mi ON mi.content_id = wp.content_id
      LEFT JOIN favorites f ON f.content_id = wp.content_id
      WHERE wp.watch_key = ?
    `);

    this.stmtUpsertProgress = this.db.prepare(`
      INSERT INTO watch_progress (
        watch_key, content_id, series_id, episode_id, season_number, episode_number, episode_title,
        position_sec, duration_sec, progress_pct, completed, dismissed_from_continue, last_watched_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
      ON CONFLICT(watch_key) DO UPDATE SET
        series_id = COALESCE(excluded.series_id, watch_progress.series_id),
        season_number = COALESCE(excluded.season_number, watch_progress.season_number),
        episode_number = COALESCE(excluded.episode_number, watch_progress.episode_number),
        episode_title = CASE WHEN excluded.episode_title != '' THEN excluded.episode_title ELSE watch_progress.episode_title END,
        position_sec = excluded.position_sec,
        duration_sec = CASE WHEN excluded.duration_sec > 0 THEN excluded.duration_sec ELSE watch_progress.duration_sec END,
        progress_pct = excluded.progress_pct,
        completed = excluded.completed,
        dismissed_from_continue = 0,
        last_watched_at = excluded.last_watched_at
    `);

    this.stmtContinueWatching = this.db.prepare(`
      WITH ranked AS (
        SELECT
          wp.*,
          mi.content_type, mi.title, mi.poster, mi.backdrop, mi.year, mi.source,
          CASE WHEN f.content_id IS NOT NULL THEN 1 ELSE 0 END AS is_favorite,
          ROW_NUMBER() OVER (
            PARTITION BY COALESCE(NULLIF(wp.series_id, ''), wp.content_id)
            ORDER BY wp.last_watched_at DESC
          ) AS rn
        FROM watch_progress wp
        JOIN media_items mi ON mi.content_id = wp.content_id
        LEFT JOIN favorites f ON f.content_id = wp.content_id
        WHERE wp.completed = 0
          AND wp.dismissed_from_continue = 0
          AND wp.position_sec >= ?
      )
      SELECT * FROM ranked
      WHERE rn = 1
      ORDER BY last_watched_at DESC
      LIMIT ?
    `);

    this.stmtDismissContinue = this.db.prepare(`
      UPDATE watch_progress SET dismissed_from_continue = 1 WHERE watch_key = ?
    `);

    this.stmtHistory = this.db.prepare(`
      SELECT wp.*, mi.content_type, mi.title, mi.poster, mi.backdrop, mi.year, mi.source,
             CASE WHEN f.content_id IS NOT NULL THEN 1 ELSE 0 END AS is_favorite
      FROM watch_progress wp
      JOIN media_items mi ON mi.content_id = wp.content_id
      LEFT JOIN favorites f ON f.content_id = wp.content_id
      ORDER BY wp.last_watched_at DESC
      LIMIT ? OFFSET ?
    `);

    this.stmtDeleteHistoryItem = this.db.prepare(`
      DELETE FROM watch_progress WHERE watch_key = ?
    `);

    this.stmtClearHistory = this.db.prepare(`
      DELETE FROM watch_progress
    `);

    this.stmtPruneOrphanMedia = this.db.prepare(`
      DELETE FROM media_items
      WHERE content_id NOT IN (SELECT content_id FROM favorites)
        AND content_id NOT IN (SELECT content_id FROM watch_progress)
    `);

    this.stmtResumeBySeries = this.db.prepare(`
      SELECT wp.*, mi.content_type, mi.title, mi.poster, mi.backdrop, mi.year, mi.source,
             CASE WHEN f.content_id IS NOT NULL THEN 1 ELSE 0 END AS is_favorite
      FROM watch_progress wp
      JOIN media_items mi ON mi.content_id = wp.content_id
      LEFT JOIN favorites f ON f.content_id = wp.content_id
      WHERE (wp.series_id = ? OR wp.content_id = ?) AND wp.completed = 0
      ORDER BY wp.last_watched_at DESC
      LIMIT 1
    `);

    this.stmtGetFavorite = this.db.prepare(`
      SELECT content_id, added_at FROM favorites WHERE content_id = ?
    `);

    this.stmtInsertFavorite = this.db.prepare(`
      INSERT OR REPLACE INTO favorites (content_id, added_at) VALUES (?, ?)
    `);

    this.stmtDeleteFavorite = this.db.prepare(`
      DELETE FROM favorites WHERE content_id = ?
    `);

    this.stmtListFavorites = this.db.prepare(`
      SELECT
        mi.content_id, mi.content_type, mi.title, mi.poster, mi.backdrop, mi.year, mi.source,
        mi.duration_sec AS media_duration_sec,
        f.added_at,
        wp.watch_key, wp.episode_id, wp.season_number, wp.episode_number,
        wp.position_sec, wp.duration_sec, wp.progress_pct, wp.completed, wp.last_watched_at
      FROM favorites f
      JOIN media_items mi ON mi.content_id = f.content_id
      LEFT JOIN watch_progress wp ON wp.watch_key = (
        SELECT wp2.watch_key
        FROM watch_progress wp2
        WHERE wp2.content_id = f.content_id OR wp2.series_id = f.content_id
        ORDER BY wp2.last_watched_at DESC
        LIMIT 1
      )
      ORDER BY f.added_at DESC
      LIMIT ?
    `);

    this.stmtFavoriteIds = this.db.prepare(`
      SELECT content_id FROM favorites
    `);

    this.stmtMigrations = this.db.prepare(`
      SELECT version, name, applied_at FROM schema_migrations ORDER BY version ASC
    `);
  }

  getSchemaVersion() {
    const rows = this.stmtMigrations.all();
    return rows.length ? Number(rows[rows.length - 1].version) : 0;
  }

  saveProgress(payload) {
    const p = payload || {};
    const rawEpisodeId = cleanStr(p.episodeId, 256);
    const rawSeriesId = cleanStr(p.seriesId, 256);
    const contentId = cleanStr(rawSeriesId || p.contentId, 256);
    if (!contentId) throw new Error("contentId requerido");

    const episodeId = rawEpisodeId && rawEpisodeId !== contentId ? rawEpisodeId : "";
    const seriesId = episodeId ? (rawSeriesId || contentId) : (rawSeriesId || null);
    const watchKey = buildWatchKey(contentId, episodeId);

    const existing = this.stmtGetProgressRaw.get(watchKey);
    const incomingDur = cleanInt(p.durationSec ?? p.duration, 0, 86400 * 2);
    const effectiveDur = incomingDur > 0 ? incomingDur : Number((existing && existing.duration_sec) || 0);
    const metrics = computeProgressMetrics(p.positionSec ?? p.position, effectiveDur, Boolean(p.completed));

    if (metrics.positionSec < MIN_POSITION_TO_SAVE && !metrics.completed) {
      return {
        saved: false,
        skipped: true,
        reason: "below_threshold",
        item: existing ? formatWatchRow(this.stmtGetProgressJoined.get(watchKey)) : null,
      };
    }

    const now = cleanInt(p.lastWatchedAt || p.updatedAt, 0, Number.MAX_SAFE_INTEGER) || Date.now();
    const completedInt = metrics.completed ? 1 : 0;

    // Skip redundant DB writes when position/duration/completion have not meaningfully changed
    if (
      existing &&
      !p.force &&
      Math.abs(Number(existing.position_sec) - metrics.positionSec) <= 1 &&
      Number(existing.duration_sec) === metrics.durationSec &&
      Number(existing.completed) === completedInt &&
      Number(existing.dismissed_from_continue) === 0
    ) {
      return {
        saved: false,
        skipped: true,
        reason: "unchanged",
        item: formatWatchRow(this.stmtGetProgressJoined.get(watchKey)),
      };
    }

    const title = cleanStr(p.title, 300) || "Contenido";
    const poster = cleanStr(p.poster, 1024);
    const backdrop = cleanStr(p.backdrop, 1024);
    const year = cleanStr(p.year, 16);
    const source = normalizeSource(p.source, contentId);
    const mediaType = episodeId ? "series" : normalizeContentType(p.contentType || (p.series ? "series" : "movie"), false);
    const seasonNumber = cleanNullableInt(p.seasonNumber ?? p.season);
    const episodeNumber = cleanNullableInt(p.episodeNumber);
    const episodeTitle = cleanStr(p.episodeTitle, 300);

    const tx = this.db.transaction(() => {
      this.stmtUpsertMedia.run(
        contentId,
        mediaType,
        title,
        poster,
        backdrop,
        year,
        source,
        episodeId ? 0 : metrics.durationSec,
        now,
        now
      );
      this.stmtUpsertProgress.run(
        watchKey,
        contentId,
        seriesId,
        episodeId,
        seasonNumber,
        episodeNumber,
        episodeTitle,
        metrics.positionSec,
        metrics.durationSec,
        metrics.progressPct,
        completedInt,
        now,
        now
      );
    });
    tx();

    return {
      saved: true,
      skipped: false,
      item: formatWatchRow(this.stmtGetProgressJoined.get(watchKey)),
    };
  }

  getContinueWatching(limit = 30) {
    const safeLimit = cleanInt(limit || 30, 1, 100);
    return this.stmtContinueWatching.all(MIN_POSITION_TO_SAVE, safeLimit).map(formatWatchRow);
  }

  dismissContinueWatching(watchKey) {
    const key = cleanStr(watchKey, 520);
    if (!key) throw new Error("watchKey requerido");
    const res = this.stmtDismissContinue.run(key);
    return { removed: (res && Number(res.changes)) > 0, watchKey: key };
  }

  getWatchHistory(limit = 100, offset = 0) {
    const safeLimit = cleanInt(limit || 100, 1, 500);
    const safeOffset = cleanInt(offset || 0, 0, 100000);
    return this.stmtHistory.all(safeLimit, safeOffset).map(formatWatchRow);
  }

  removeHistoryItem(watchKey) {
    const key = cleanStr(watchKey, 520);
    if (!key) throw new Error("watchKey requerido");
    let changes = 0;
    const tx = this.db.transaction(() => {
      const res = this.stmtDeleteHistoryItem.run(key);
      changes = res ? Number(res.changes || 0) : 0;
      this.stmtPruneOrphanMedia.run();
    });
    tx();
    return { removed: changes > 0, watchKey: key };
  }

  clearWatchHistory() {
    let changes = 0;
    const tx = this.db.transaction(() => {
      const res = this.stmtClearHistory.run();
      changes = res ? Number(res.changes || 0) : 0;
      this.stmtPruneOrphanMedia.run();
    });
    tx();
    return { cleared: changes };
  }

  getResumePosition(contentId, episodeId = "") {
    const cid = cleanStr(contentId, 256);
    if (!cid) return null;
    const eid = cleanStr(episodeId, 256);
    if (eid) {
      const row = this.stmtGetProgressJoined.get(buildWatchKey(cid, eid));
      if (!row || row.completed) return null;
      return formatWatchRow(row);
    }
    const direct = this.stmtGetProgressJoined.get(cid);
    if (direct && !direct.completed) return formatWatchRow(direct);
    const seriesRow = this.stmtResumeBySeries.get(cid, cid);
    return seriesRow ? formatWatchRow(seriesRow) : null;
  }

  setFavorite(payload, desiredState) {
    const p = payload || {};
    const contentId = cleanStr(p.seriesId || p.contentId || p.id, 256);
    if (!contentId) throw new Error("contentId requerido");
    const existing = this.stmtGetFavorite.get(contentId);
    const next = typeof desiredState === "boolean" ? desiredState : !existing;
    const now = Date.now();

    const tx = this.db.transaction(() => {
      if (next) {
        const title = cleanStr(p.title, 300) || "Contenido";
        const poster = cleanStr(p.poster, 1024);
        const backdrop = cleanStr(p.backdrop, 1024);
        const year = cleanStr(p.year, 16);
        const source = normalizeSource(p.source, contentId);
        const contentType = normalizeContentType(p.contentType || (p.series ? "series" : "movie"), false);
        const durationSec = cleanInt(p.durationSec ?? p.duration, 0, 86400 * 2);
        this.stmtUpsertMedia.run(contentId, contentType, title, poster, backdrop, year, source, durationSec, now, now);
        this.stmtInsertFavorite.run(contentId, now);
      } else {
        this.stmtDeleteFavorite.run(contentId);
        this.stmtPruneOrphanMedia.run();
      }
    });
    tx();

    return {
      contentId,
      isFavorite: next,
    };
  }

  toggleFavorite(payload) {
    return this.setFavorite(payload, undefined);
  }

  getFavorites(limit = 200) {
    const safeLimit = cleanInt(limit || 200, 1, 1000);
    return this.stmtListFavorites.all(safeLimit).map(formatFavoriteRow);
  }

  getSnapshot() {
    const continueWatching = this.getContinueWatching(30);
    const history = this.getWatchHistory(120, 0);
    const favorites = this.getFavorites(300);
    const favoriteIds = this.stmtFavoriteIds.all().map((r) => r.content_id);
    return {
      schemaVersion: this.getSchemaVersion(),
      continueWatching,
      history,
      favorites,
      favoriteIds,
    };
  }

  migrateLegacy(payload) {
    const p = payload || {};
    const history = Array.isArray(p.history) ? p.history : [];
    const favorites = Array.isArray(p.favorites) ? p.favorites : [];
    let importedHistory = 0;
    let importedFavorites = 0;

    const tx = this.db.transaction(() => {
      for (const h of history) {
        if (!h || !h.id) continue;
        const cid = cleanStr(h.id, 256);
        const eid = cleanStr(h.episodeId, 256);
        const wk = buildWatchKey(cid, eid && eid !== cid ? eid : "");
        if (this.stmtGetProgressRaw.get(wk)) continue;
        const metrics = computeProgressMetrics(h.position, h.duration, false);
        if (metrics.positionSec < MIN_POSITION_TO_SAVE && !metrics.completed) continue;
        const ts = cleanInt(h.updatedAt, 0, Number.MAX_SAFE_INTEGER) || Date.now();
        this.stmtUpsertMedia.run(
          cid,
          h.series ? "series" : "movie",
          cleanStr(h.title, 300) || "Contenido",
          cleanStr(h.poster, 1024),
          "",
          "",
          normalizeSource(h.source, cid),
          eid ? 0 : metrics.durationSec,
          ts,
          ts
        );
        this.stmtUpsertProgress.run(
          wk,
          cid,
          eid && eid !== cid ? cid : null,
          eid && eid !== cid ? eid : "",
          cleanNullableInt(h.seasonNumber ?? h.season),
          cleanNullableInt(h.episodeNumber),
          cleanStr(h.episodeTitle, 300),
          metrics.positionSec,
          metrics.durationSec,
          metrics.progressPct,
          metrics.completed ? 1 : 0,
          ts,
          ts
        );
        importedHistory++;
      }

      for (const f of favorites) {
        const cid = cleanStr(typeof f === "string" ? f : (f && (f.contentId || f.id)), 256);
        if (!cid) continue;
        if (this.stmtGetFavorite.get(cid)) continue;
        const now = Date.now();
        const obj = typeof f === "object" && f ? f : {};
        this.stmtUpsertMedia.run(
          cid,
          normalizeContentType(obj.contentType || (obj.series ? "series" : "movie"), false),
          cleanStr(obj.title, 300) || "Contenido",
          cleanStr(obj.poster, 1024),
          "",
          cleanStr(obj.year, 16),
          normalizeSource(obj.source, cid),
          0,
          now,
          now
        );
        this.stmtInsertFavorite.run(cid, now);
        importedFavorites++;
      }
    });
    tx();

    return { importedHistory, importedFavorites };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try { this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);"); } catch (_) {}
    try { this.db.close(); } catch (_) {}
  }
}

module.exports = {
  LibraryDB,
  buildWatchKey,
  computeProgressMetrics,
  COMPLETION_RATIO,
  COMPLETION_TAIL_SEC,
  MIN_POSITION_TO_SAVE,
};
