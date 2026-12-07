(function () {
  "use strict";
  /* ==========================================================================
     GOOGLE PLAYER (VOD Controller construido de cero para Super TV PC)
     - Dueño único de la barra VOD, tiempo real, seek y auto-avance de capítulos.
     - Funciona con Google Shaka Player (HLS/DASH), MP4 directo y Relay FFmpeg.
     - No interfiere con TV en vivo (#player-infobar) ni con #player-playsetting-view.
     ========================================================================== */

  var SPEEDS = [1, 1.25, 1.5, 1.75, 2];
  var mounted = false;
  var video = null;
  var screenPlayer = null;
  var overlay = null;
  var clickZone = null;
  var titleEl = null;
  var epBadgeEl = null;
  var engineBadgeEl = null;
  var toastEl = null;
  var seekWrap = null;
  var seekBuf = null;
  var seekFill = null;
  var seekThumb = null;
  var seekTooltip = null;
  var playBtn = null;
  var nextBtn = null;
  var autoNextBtn = null;
  var skipIntroWrap = null;
  var skipIntroBtn = null;
  var skipIntroDismissBtn = null;
  var skipIntroDeltaEl = null;
  var upNextCard = null;
  var upNextEyebrow = null;
  var upNextTitleEl = null;
  var upNextSubEl = null;
  var upNextBarFill = null;
  var upNextPlayBtn = null;
  var upNextCancelBtn = null;
  var curTimeEl = null;
  var totTimeEl = null;
  var muteBtn = null;
  var volSlider = null;
  var volPctEl = null;
  var audioBtn = null;
  var audioMenu = null;
  var qualBtn = null;
  var qualMenu = null;
  var speedBtn = null;
  var fsBtn = null;
  var audioCtx = null;
  var audioSrc = null;
  var gainNode = null;
  var lowFilter = null;
  var midFilter = null;
  var highFilter = null;
  var compNode = null;
  var audioFailed = false;
  var savedVolPct = 100;
  var savedPreset = "normal";
  var savedQuality = "auto";
  var savedAutoNext = true;
  try {
    var sv = parseInt(localStorage.getItem("gp_audio_vol_pct") || "100", 10);
    if (isFinite(sv) && sv >= 0 && sv <= 200) savedVolPct = Math.min(100, sv);
    var sp = String(localStorage.getItem("gp_audio_preset") || "normal");
    if (/^(normal|voice|cinema|night)$/.test(sp)) savedPreset = sp;
    var sq = String(localStorage.getItem("gp_quality_pref") || "auto");
    if (/^(auto|1080|720|480|360)$/.test(sq)) savedQuality = sq;
    var sa = localStorage.getItem("gp_auto_next_v1");
    if (sa === "0" || sa === "false") savedAutoNext = false;
  } catch (_) {}

  var state = {
    active: false,
    phase: "LOADING", // "LOADING" | "PLAYING" | "ADVANCING"
    episodeUid: "",
    baseSrc: "",
    relayId: "",
    relayPort: 8795,
    ignoredRelayId: "",
    offsetSec: 0,
    durationSec: 0,
    hasConfirmedDuration: false,
    maxPlayedSec: 0,
    realElapsedSec: 0,
    lastRawVideoTime: -1,
    scrubbing: false,
    scrubRatio: 0,
    speedIdx: 0,
    lastAutoAdvAt: 0,
    introSkipped: false,
    introDismissed: false,
    skipIntroTargetSec: 0,
    skipIntroVisible: false,
    upNextCancelled: false,
    upNextVisible: false,
    upNextShownInCredits: false,
    upNextCountdownSec: 0,
    upNextTimer: null,
    hideTimer: null,
    toastTimer: null,
    durPollTimer: null,
    tickTimer: null
  };

  function fmt(sec) {
    sec = Math.max(0, Math.floor(Number(sec) || 0));
    var h = Math.floor(sec / 3600);
    var m = Math.floor((sec % 3600) / 60);
    var s = sec % 60;
    var mm = (m < 10 ? "0" : "") + m;
    var ss = (s < 10 ? "0" : "") + s;
    if (h > 0) return (h < 10 ? "0" : "") + h + ":" + mm + ":" + ss;
    return "00:" + mm + ":" + ss;
  }

  function resolveAppNextEpisodeMeta() {
    try {
      var X = window.X;
      var it = X && X.playerItem;
      var ep = X && X.playerEpisode;
      if (!it || !ep) return null;
      var list = Array.isArray(it.episodes) ? it.episodes : [];
      var curId = ep.id != null ? String(ep.id) : "";
      var curNum = ep.number || ep.seriesNumber || "";
      for (var i = 0; i < list.length; i++) {
        var row = list[i];
        var same = (curId && row && String(row.id) === curId) || (curNum && row && String(row.number || row.seriesNumber) === String(curNum));
        if (same && i + 1 < list.length && list[i + 1]) {
          var nxt = list[i + 1];
          var nNum = nxt.number || nxt.seriesNumber || (i + 2);
          return {
            nextEpisodeLabel: "Cap. " + nNum,
            nextEpisodeTitle: nxt.title || nxt.name || ("Episodio " + nNum)
          };
        }
      }
      var seas = Array.isArray(it.seasons) ? it.seasons : [];
      var nextSeasonIdx = (Number(X.playerSeasonIndex) || 0) + 1;
      if (seas[nextSeasonIdx]) {
        return {
          nextEpisodeLabel: "Temporada " + (nextSeasonIdx + 1) + " · Cap. 1",
          nextEpisodeTitle: seas[nextSeasonIdx].title || ("Temporada " + (nextSeasonIdx + 1))
        };
      }
    } catch (_) {}
    return null;
  }

  function getAppBridge() {
    var ext = window.__xuperExternalSeriesBridge;
    if (ext && typeof ext.getState === "function") {
      var extSt = ext.getState();
      if (extSt && extSt.screen === "player") return ext;
    }
    var base = window.__xuperPlayerBridge || null;
    if (!base || typeof base.getState !== "function") return base;
    return {
      getState: function () {
        var st = base.getState() || {};
        if (st.hasNextEpisode && !st.nextEpisodeLabel) {
          var nm = resolveAppNextEpisodeMeta();
          if (nm) {
            st.nextEpisodeLabel = nm.nextEpisodeLabel;
            st.nextEpisodeTitle = nm.nextEpisodeTitle;
          }
        }
        return st;
      },
      seekRelay: base.seekRelay,
      setQuality: base.setQuality,
      nextEpisode: base.nextEpisode,
      openSettings: base.openSettings,
      exitPlayer: base.exitPlayer
    };
  }

  function getRawSrc() {
    if (!video) return "";
    return String(video.__xtRawSrc || video.src || "");
  }

  function parseRelayInfo(rawUrl) {
    var m = /127\.0\.0\.1:(\d+)\/[st]\/([a-f0-9]+)/i.exec(rawUrl || "");
    if (!m) return { isRelay: false, id: "", port: 8795, start: 0, base: String(rawUrl || "").split("?")[0] };
    var startM = /[?&]start=(\d+)/i.exec(rawUrl || "");
    return {
      isRelay: true,
      port: parseInt(m[1], 10) || 8795,
      id: m[2],
      start: startM ? parseInt(startM[1], 10) || 0 : 0,
      base: String(rawUrl || "").split("?")[0]
    };
  }

  function isVodScreenActive() {
    if (!screenPlayer || !screenPlayer.classList.contains("is-active")) return false;
    var bridge = getAppBridge();
    if (bridge && typeof bridge.getState === "function") {
      var st = bridge.getState();
      return st.screen === "player" && st.mode === "vod";
    }
    var liveBar = document.getElementById("player-infobar");
    if (liveBar && liveBar.classList.contains("is-active")) return false;
    return window.__xtExternalPlayerActive !== "iptv";
  }

  function isGrowingDuration() {
    var info = parseRelayInfo(getRawSrc());
    if (info.isRelay) return true;
    try {
      var eng = window.XuperDesktopMedia && window.XuperDesktopMedia.current && window.XuperDesktopMedia.current(video);
      if (eng && eng.kind === "shaka" && eng.instance && typeof eng.instance.isLive === "function") {
        if (eng.instance.isLive()) return true;
      }
      if (window.__xuperHls && window.__xuperHls.levels && window.__xuperHls.levels.length) {
        var idx = window.__xuperHls.currentLevel >= 0 ? window.__xuperHls.currentLevel : 0;
        var lvl = window.__xuperHls.levels[idx];
        if (lvl && lvl.details && lvl.details.live) return true;
      }
    } catch (_) {}
    return false;
  }

  function getCurrentSec() {
    if (!video) return 0;
    var rawCur = Number(video.currentTime || 0);
    if (!isFinite(rawCur) || rawCur < 0) rawCur = 0;
    var info = parseRelayInfo(getRawSrc());
    if (info.isRelay) {
      return Math.max(0, state.offsetSec + rawCur);
    }
    return rawCur;
  }

  function getFallbackDuration() {
    var bridge = getAppBridge();
    if (bridge && typeof bridge.getState === "function") {
      var st = bridge.getState();
      if (st.catalogDuration > 60 && st.catalogDuration < 86400) return st.catalogDuration;
      if (st.isAnimeOrKids) return 1440;
      if (st.isSeries) return 2700;
    }
    return 6300;
  }

  function getDisplayDuration() {
    if (state.durationSec > 60 && state.durationSec < 86400) return state.durationSec;
    if (!isGrowingDuration() && video && isFinite(video.duration) && video.duration > 60 && video.duration < 86400) {
      return video.duration;
    }
    var fb = getFallbackDuration();
    var cur = getCurrentSec();
    return cur > fb ? Math.round(cur + 15) : fb;
  }

  function showToast(msg, ms) {
    if (!toastEl) return;
    if (state.toastTimer) { clearTimeout(state.toastTimer); state.toastTimer = null; }
    if (!msg) {
      toastEl.classList.remove("is-shown");
      toastEl.textContent = "";
      return;
    }
    toastEl.textContent = msg;
    toastEl.classList.add("is-shown");
    if (ms !== 0) {
      state.toastTimer = setTimeout(function () {
        toastEl.classList.remove("is-shown");
      }, ms || 2600);
    }
  }

  function setGpHudHidden(hidden) {
    var h = !!hidden && state.active;
    if (overlay) overlay.classList.toggle("gp-hidden", h);
    if (screenPlayer) screenPlayer.classList.toggle("player-hud-hidden", h);
    document.body.classList.toggle("player-hud-hidden", h);
  }

  function showControls() {
    if (!overlay || !state.active) return;
    setGpHudHidden(false);
    if (state.hideTimer) clearTimeout(state.hideTimer);
    if (video && !video.paused && !state.scrubbing) {
      state.hideTimer = setTimeout(function () {
        if (audioMenu && audioMenu.classList.contains("is-open")) return;
        if (qualMenu && qualMenu.classList.contains("is-open")) return;
        if (state.active && video && !video.paused && !state.scrubbing) {
          setGpHudHidden(true);
        }
      }, 3200);
    }
  }

  function clearDurPoll() {
    if (state.durPollTimer) {
      clearTimeout(state.durPollTimer);
      state.durPollTimer = null;
    }
  }

  function pollRelayDuration(relayId, triesLeft) {
    clearDurPoll();
    if (!relayId || !state.active || relayId === state.ignoredRelayId) return;
    fetch("http://127.0.0.1:" + (state.relayPort || 8795) + "/dur/" + relayId)
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (state.relayId !== relayId || !state.active || relayId === state.ignoredRelayId) return;
        var sec = Number(d && d.duration) || 0;
        if (sec > 60 && sec < 86400) {
          state.durationSec = sec;
          state.hasConfirmedDuration = true;
          window.__xuperStreamDuration = sec;
          renderBar();
        } else if (triesLeft > 0) {
          state.durPollTimer = setTimeout(function () {
            pollRelayDuration(relayId, triesLeft - 1);
          }, 1500);
        }
      })
      .catch(function () {
        if (state.relayId === relayId && triesLeft > 0 && state.active) {
          state.durPollTimer = setTimeout(function () {
            pollRelayDuration(relayId, triesLeft - 1);
          }, 1500);
        }
      });
  }

  function clearUpNextTimer() {
    if (state.upNextTimer) {
      clearInterval(state.upNextTimer);
      state.upNextTimer = null;
    }
  }

  function hideSkipIntro() {
    state.skipIntroVisible = false;
    state.skipIntroTargetSec = 0;
    if (skipIntroWrap) skipIntroWrap.classList.remove("is-shown");
  }

  function hideUpNext() {
    clearUpNextTimer();
    state.upNextVisible = false;
    state.upNextCountdownSec = 0;
    if (upNextCard) upNextCard.classList.remove("is-shown");
  }

  function syncAutoNextButton(st) {
    if (!autoNextBtn) return;
    var showBtn = !!(st && (st.isSeries || st.hasNextEpisode));
    autoNextBtn.classList.toggle("is-shown", showBtn);
    autoNextBtn.classList.toggle("is-on", savedAutoNext);
    autoNextBtn.textContent = savedAutoNext ? "Auto ⏭ ON" : "Auto ⏭ OFF";
    autoNextBtn.title = savedAutoNext
      ? "Auto-siguiente episodio activado (clic para desactivar)"
      : "Auto-siguiente episodio desactivado (clic para activar)";
  }

  function toggleAutoNext() {
    savedAutoNext = !savedAutoNext;
    try { localStorage.setItem("gp_auto_next_v1", savedAutoNext ? "1" : "0"); } catch (_) {}
    var bridge = getAppBridge();
    var st = bridge && typeof bridge.getState === "function" ? bridge.getState() : {};
    syncAutoNextButton(st);
    showToast(savedAutoNext ? "Auto-siguiente episodio: Activado" : "Auto-siguiente episodio: Desactivado", 2000);
    if (!savedAutoNext && state.upNextTimer) {
      clearUpNextTimer();
      renderUpNextCard(st, 0, true);
    }
  }

  /* ponytail: heuristic intro jump (+85s anime/kids, +60s series) during opening window [2s..240s];
     honors explicit st.introStart/st.introEnd when available; upgrade to intro-marker DB if upstream adds one. */
  function computeSkipIntro(curSec, durSec, st) {
    if (!st || !(st.isSeries || st.isAnimeOrKids)) return null;
    if (state.introSkipped || state.introDismissed) return null;
    var cur = Math.max(0, Number(curSec) || 0);
    var dur = Math.max(0, Number(durSec) || 0);

    var explicitStart = Number(st.introStart);
    var explicitEnd = Number(st.introEnd);
    if (isFinite(explicitStart) && isFinite(explicitEnd) && explicitEnd > explicitStart + 5) {
      if (cur >= explicitStart && cur < explicitEnd - 3) {
        return {
          targetSec: Math.floor(explicitEnd),
          deltaSec: Math.max(1, Math.floor(explicitEnd - cur))
        };
      }
      return null;
    }

    var jumpSec = st.isAnimeOrKids ? 85 : 60;
    if (cur < 2 || cur > 240) return null;
    if (dur > 0 && dur < 300) return null;
    if (dur > 0 && (cur + jumpSec >= dur - 60)) return null;
    var target = Math.floor(cur + jumpSec);
    if (dur > 60) target = Math.min(target, Math.floor(dur - 30));
    return { targetSec: target, deltaSec: jumpSec };
  }

  function updateSkipIntroUI(st) {
    if (!skipIntroWrap || !state.active || state.phase === "ADVANCING") {
      hideSkipIntro();
      return;
    }
    var cur = getCurrentSec();
    var dur = state.hasConfirmedDuration ? state.durationSec : getDisplayDuration();
    var info = computeSkipIntro(cur, dur, st);
    if (!info) {
      hideSkipIntro();
      return;
    }
    state.skipIntroVisible = true;
    state.skipIntroTargetSec = info.targetSec;
    if (skipIntroDeltaEl) skipIntroDeltaEl.textContent = "+" + info.deltaSec + "s";
    skipIntroWrap.classList.add("is-shown");
  }

  function triggerSkipIntro() {
    if (!state.active || !state.skipIntroVisible || state.skipIntroTargetSec <= 0) return false;
    var target = state.skipIntroTargetSec;
    state.introSkipped = true;
    hideSkipIntro();
    performSeek(target);
    showToast("Intro saltada → " + fmt(target), 2200);
    return true;
  }

  function renderUpNextCard(st, countdownSec, manualOnly) {
    if (!upNextCard) return;
    var epLabel = (st && st.nextEpisodeLabel) || "Siguiente episodio";
    var epTitle = (st && st.nextEpisodeTitle) || (st && st.title) || "";
    if (upNextEyebrow) {
      upNextEyebrow.textContent = manualOnly
        ? "SIGUIENTE EPISODIO"
        : ("SIGUIENTE EPISODIO EN " + Math.max(1, Math.ceil(countdownSec)) + "s");
    }
    if (upNextTitleEl) upNextTitleEl.textContent = epLabel;
    if (upNextSubEl) {
      upNextSubEl.textContent = epTitle && epTitle !== epLabel ? epTitle : "";
      upNextSubEl.style.display = upNextSubEl.textContent ? "" : "none";
    }
    if (upNextPlayBtn) {
      upNextPlayBtn.textContent = manualOnly
        ? "▶ Reproducir siguiente"
        : ("▶ Reproducir ahora (" + Math.max(1, Math.ceil(countdownSec)) + "s)");
    }
    if (upNextCancelBtn) {
      upNextCancelBtn.textContent = manualOnly ? "Cerrar" : "Cancelar";
    }
    if (upNextBarFill) {
      var totalWin = state.upNextTimer ? 5 : 15;
      var pct = manualOnly ? 0 : Math.max(0, Math.min(100, ((totalWin - Math.max(0, countdownSec)) / totalWin) * 100));
      upNextBarFill.style.width = pct.toFixed(1) + "%";
    }
    state.upNextVisible = true;
    upNextCard.classList.add("is-shown");
  }

  function cancelUpNext() {
    state.upNextCancelled = true;
    hideUpNext();
    showToast("Auto-siguiente cancelado", 1800);
  }

  function startPostEndCountdown(st) {
    if (!st || !st.hasNextEpisode || state.upNextCancelled || state.phase === "ADVANCING") return;
    if (!savedAutoNext) {
      renderUpNextCard(st, 0, true);
      return;
    }
    clearUpNextTimer();
    state.upNextCountdownSec = 5;
    renderUpNextCard(st, state.upNextCountdownSec, false);
    state.upNextTimer = setInterval(function () {
      if (!state.active || state.upNextCancelled || state.phase === "ADVANCING") {
        clearUpNextTimer();
        return;
      }
      state.upNextCountdownSec -= 1;
      if (state.upNextCountdownSec <= 0) {
        clearUpNextTimer();
        triggerNextEpisode(false);
      } else {
        renderUpNextCard(st, state.upNextCountdownSec, false);
      }
    }, 1000);
  }

  function updateUpNextUI(st) {
    if (!upNextCard || !state.active || state.phase === "ADVANCING") {
      hideUpNext();
      return;
    }
    if (!st || !st.hasNextEpisode || state.upNextCancelled) {
      if (state.upNextVisible) hideUpNext();
      return;
    }
    if (state.upNextTimer) return; // post-end countdown already driving the card
    if (!state.hasConfirmedDuration || state.durationSec <= 120) return;

    var cur = getCurrentSec();
    var remaining = state.durationSec - cur;
    if (remaining <= 15 && remaining > 0 && state.maxPlayedSec >= 15) {
      state.upNextShownInCredits = true;
      renderUpNextCard(st, remaining, !savedAutoNext);
    } else if (remaining > 20 && state.upNextVisible) {
      state.upNextShownInCredits = false;
      hideUpNext();
    }
  }

  function resetForNewEpisode(uid) {
    clearDurPoll();
    hideSkipIntro();
    hideUpNext();
    if (state.relayId) state.ignoredRelayId = state.relayId;
    state.phase = "LOADING";
    state.episodeUid = uid || "";
    state.baseSrc = "";
    state.relayId = "";
    state.offsetSec = 0;
    state.durationSec = 0;
    state.hasConfirmedDuration = false;
    state.maxPlayedSec = 0;
    state.realElapsedSec = 0;
    state.lastRawVideoTime = -1;
    state.scrubbing = false;
    state.speedIdx = 0;
    state.introSkipped = false;
    state.introDismissed = false;
    state.upNextCancelled = false;
    state.upNextShownInCredits = false;
    window.__xuperStreamDuration = 0;
    window.__xtLastValidVodTime = 0;
    if (video) {
      try { video.playbackRate = 1; } catch (_) {}
    }
    if (speedBtn) speedBtn.textContent = "1x";
    if (seekFill) seekFill.style.width = "0%";
    if (seekThumb) seekThumb.style.left = "0%";
    if (seekBuf) seekBuf.style.width = "0%";
    if (curTimeEl) curTimeEl.textContent = "00:00:00";
    if (totTimeEl) totTimeEl.textContent = "--:--";
    updateHeaderInfo();
    showControls();
  }

  function updateHeaderInfo() {
    var bridge = getAppBridge();
    if (!bridge || typeof bridge.getState !== "function") return;
    var st = bridge.getState();
    if (titleEl) titleEl.textContent = st.title || "Reproduciendo";
    if (epBadgeEl) {
      if (st.episodeLabel) {
        epBadgeEl.textContent = st.episodeLabel;
        epBadgeEl.classList.add("is-shown");
      } else {
        epBadgeEl.classList.remove("is-shown");
      }
    }
    if (nextBtn) {
      nextBtn.classList.toggle("is-shown", !!st.hasNextEpisode);
    }
    syncAutoNextButton(st);
    if (engineBadgeEl) {
      var eng = window.XuperDesktopMedia && window.XuperDesktopMedia.current && window.XuperDesktopMedia.current(video);
      var label = "Google Player";
      if (eng && eng.kind === "shaka") label = "Google Shaka";
      else if (parseRelayInfo(getRawSrc()).isRelay) label = "Google Player · HD";
      if (video && video.videoHeight > 0) label += " · " + video.videoHeight + "p";
      engineBadgeEl.textContent = label;
    }
  }

  function ensureAudioChain() {
    /* ponytail: WebView2 silences cross-origin <video> to 0.0 once bound to
       AudioContext.createMediaElementSource without CORS; keep native audio pipeline
       so local relay, proxy, and external CDN streams always output sound. */
    audioFailed = true;
    return false;
  }

  function applyAudioSettings(volPct, preset, silentToast) {
    savedVolPct = Math.max(0, Math.min(100, Math.round(Number(volPct) || 0)));
    if (preset && /^(normal|voice|cinema|night)$/.test(preset)) savedPreset = preset;
    try {
      localStorage.setItem("gp_audio_vol_pct", String(savedVolPct));
      localStorage.setItem("gp_audio_preset", savedPreset);
    } catch (_) {}

    if (video) {
      video.muted = savedVolPct === 0;
      video.volume = Math.max(0, Math.min(1, savedVolPct / 100));
    }
    if (volSlider) volSlider.value = String(savedVolPct);
    if (volPctEl) {
      volPctEl.textContent = savedVolPct + "%";
      volPctEl.classList.remove("is-boost");
    }
    if (muteBtn) {
      muteBtn.textContent = savedVolPct === 0 ? "🔇" : (savedVolPct < 60 ? "🔉" : "🔊");
    }
    if (audioMenu) {
      var pBtns = audioMenu.querySelectorAll("[data-gp-preset]");
      for (var i = 0; i < pBtns.length; i++) {
        pBtns[i].classList.toggle("is-selected", pBtns[i].getAttribute("data-gp-preset") === savedPreset);
      }
      var vBtns = audioMenu.querySelectorAll("[data-gp-vol]");
      for (var j = 0; j < vBtns.length; j++) {
        vBtns[j].classList.toggle("is-selected", Number(vBtns[j].getAttribute("data-gp-vol")) === savedVolPct);
      }
    }
    if (!silentToast) {
      showToast("Volumen: " + savedVolPct + "%", 1600);
    }
  }

  function renderBar() {
    if (!state.active || !video) return;
    if (playBtn) playBtn.textContent = video.paused ? "▶" : "❚❚";
    if (muteBtn) muteBtn.textContent = (video.muted || savedVolPct === 0) ? "🔇" : (savedVolPct < 60 ? "🔉" : "🔊");
    if (volSlider) volSlider.value = String(video.muted ? 0 : savedVolPct);
    if (volPctEl) {
      var shownVol = video.muted ? 0 : savedVolPct;
      volPctEl.textContent = shownVol + "%";
      volPctEl.classList.toggle("is-boost", shownVol > 100);
    }

    if (state.phase === "ADVANCING") return;
    var dur = getDisplayDuration();
    var cur = (state.phase === "LOADING" && !state.scrubbing) ? 0 : (state.scrubbing ? (state.scrubRatio * dur) : getCurrentSec());
    if (!state.scrubbing && state.phase === "PLAYING" && cur > state.maxPlayedSec) {
      state.maxPlayedSec = cur;
      window.__xtLastValidVodTime = Math.max(Number(window.__xtLastValidVodTime) || 0, cur);
    }
    var clamped = dur > 0 ? Math.max(0, Math.min(dur, cur)) : cur;
    var pct = dur > 0 ? Math.max(0, Math.min(100, (clamped / dur) * 100)) : 0;

    if (seekFill) seekFill.style.width = pct.toFixed(2) + "%";
    if (seekThumb) seekThumb.style.left = pct.toFixed(2) + "%";
    if (curTimeEl) curTimeEl.textContent = fmt(clamped);
    if (totTimeEl) totTimeEl.textContent = dur > 0 ? fmt(dur) : "--:--";

    try {
      if (seekBuf && dur > 0 && video.buffered && video.buffered.length) {
        var bEnd = video.buffered.end(video.buffered.length - 1);
        var info = parseRelayInfo(getRawSrc());
        var absBuf = info.isRelay ? (state.offsetSec + bEnd) : bEnd;
        seekBuf.style.width = Math.max(0, Math.min(100, (absBuf / dur) * 100)).toFixed(2) + "%";
      }
    } catch (_) {}
  }

  function applyQualityPref(q, triggerReload) {
    savedQuality = /^(auto|1080|720|480|360)$/.test(String(q || "")) ? String(q) : "auto";
    try { localStorage.setItem("gp_quality_pref", savedQuality); } catch (_) {}
    var bridge = getAppBridge();
    if (bridge && typeof bridge.setQuality === "function") {
      bridge.setQuality(savedQuality);
    }
    if (qualBtn) {
      qualBtn.textContent = savedQuality === "auto" ? "⚙ Calidad" : ("⚙ " + savedQuality + "p");
    }
    if (qualMenu) {
      var opts = qualMenu.querySelectorAll("[data-gp-qual]");
      for (var i = 0; i < opts.length; i++) {
        opts[i].classList.toggle("is-selected", opts[i].getAttribute("data-gp-qual") === savedQuality);
      }
    }
    if (!triggerReload || !video) return;

    var maxH = savedQuality === "auto" ? Infinity : parseInt(savedQuality, 10);
    var eng = window.XuperDesktopMedia && window.XuperDesktopMedia.current && window.XuperDesktopMedia.current(video);
    var info = parseRelayInfo(getRawSrc());

    if (eng && eng.kind === "shaka" && eng.instance) {
      try {
        eng.instance.configure({
          abr: {
            enabled: true,
            restrictions: { maxHeight: isFinite(maxH) ? maxH : Infinity }
          }
        });
      } catch (_) {}
      showToast("Calidad: " + (savedQuality === "auto" ? "Auto" : savedQuality + "p"), 1800);
      return;
    }

    if (window.__xuperHls && Array.isArray(window.__xuperHls.levels) && window.__xuperHls.levels.length > 1) {
      var hls = window.__xuperHls;
      if (!isFinite(maxH)) {
        hls.autoLevelCapping = -1;
        hls.nextLevel = -1;
      } else {
        var best = 0;
        for (var li = 0; li < hls.levels.length; li++) {
          var lh = Number(hls.levels[li] && hls.levels[li].height || 0);
          if (lh > 0 && lh <= maxH) best = li;
        }
        hls.autoLevelCapping = best;
        hls.nextLevel = best;
      }
      showToast("Calidad: " + (savedQuality === "auto" ? "Auto" : savedQuality + "p"), 1800);
      return;
    }

    if (info.isRelay) {
      var cur = Math.floor(getCurrentSec());
      showToast("Ajustando a " + (savedQuality === "auto" ? "Auto" : savedQuality + "p") + "…", 2200);
      performSeek(cur);
      return;
    }

    showToast("Calidad guardada: " + (savedQuality === "auto" ? "Auto" : savedQuality + "p"), 1800);
  }

  function performSeek(targetSec) {
    if (!video || !state.active) return;
    var dur = getDisplayDuration();
    if (dur > 30) {
      targetSec = Math.max(0, Math.min(Math.floor(dur - 3), Math.floor(targetSec)));
    } else {
      targetSec = Math.max(0, Math.floor(targetSec));
    }
    var info = parseRelayInfo(getRawSrc());
    var qParam = /^(360|480|720)$/.test(savedQuality) ? savedQuality : "";
    if (info.isRelay) {
      state.offsetSec = targetSec;
      var bridge = getAppBridge();
      if (bridge && typeof bridge.seekRelay === "function") {
        bridge.seekRelay(targetSec, qParam);
      } else {
        var u = new URL(getRawSrc());
        u.searchParams.set("start", String(targetSec));
        if (qParam) u.searchParams.set("q", qParam);
        else u.searchParams.delete("q");
        video.src = u.toString();
        video.load();
        var p = video.play();
        if (p && p.catch) p.catch(function () {});
      }
    } else {
      try { video.currentTime = targetSec; } catch (_) {}
    }
    if (targetSec > state.maxPlayedSec) {
      state.maxPlayedSec = targetSec;
      window.__xtLastValidVodTime = Math.max(Number(window.__xtLastValidVodTime) || 0, targetSec);
    }
    renderBar();
    showControls();
  }

  function triggerNextEpisode(isManual) {
    var bridge = getAppBridge();
    if (!bridge || typeof bridge.nextEpisode !== "function") return;
    var st = bridge.getState ? bridge.getState() : {};
    if (!st.hasNextEpisode) return;
    var now = Date.now();
    var curNow = Math.max(getCurrentSec(), state.maxPlayedSec);
    if (!isManual) {
      if (!savedAutoNext || state.upNextCancelled) return;
      if (state.phase !== "PLAYING") return;
      if (state.realElapsedSec < 2) return;
      if ((now - state.lastAutoAdvAt) < 4000) return;
      if (curNow < 15) return;
      /* Si tenemos la duración exacta confirmada (> 2 min) y todavía faltan más de 30s
         para terminar, NO es fin de capítulo: es un corte de red prematuro.
         Reconectamos el capítulo actual en lugar de saltarlo. */
      if (state.hasConfirmedDuration && state.durationSec > 120 && curNow < state.durationSec - 30) {
        if ((now - (state.lastPrematureReconnectAt || 0)) > 6000) {
          state.lastPrematureReconnectAt = now;
          showToast("Reconectando capítulo…", 2500);
          performSeek(Math.floor(curNow));
        }
        return;
      }
    }

    hideSkipIntro();
    hideUpNext();
    if (window.XuperLibrary) {
      try { window.XuperLibrary.flushProgress(true, true, false); } catch (_) {}
    }
    if (state.relayId) state.ignoredRelayId = state.relayId;
    state.phase = "ADVANCING";
    state.lastAutoAdvAt = now;
    window.__xtLastValidVodTime = Math.max(Number(window.__xtLastValidVodTime) || 0, state.maxPlayedSec, getCurrentSec(), 20);

    /* Reset visual inmediato al 00:00:00 (0%) antes de cargar el siguiente capítulo */
    if (seekFill) seekFill.style.width = "0%";
    if (seekThumb) seekThumb.style.left = "0%";
    if (seekBuf) seekBuf.style.width = "0%";
    if (curTimeEl) curTimeEl.textContent = "00:00:00";
    if (totTimeEl) totTimeEl.textContent = "--:--";
    showToast("Cargando siguiente capítulo…", 3500);

    bridge.nextEpisode(!!isManual);
  }

  function syncActiveState() {
    var shouldBeActive = isVodScreenActive();
    if (shouldBeActive !== state.active) {
      state.active = shouldBeActive;
      document.body.classList.toggle("gp-vod-active", shouldBeActive);
      if (overlay) overlay.classList.toggle("gp-active", shouldBeActive);
      if (shouldBeActive) {
        updateHeaderInfo();
        showControls();
      } else {
        setGpHudHidden(false);
        clearDurPoll();
        hideSkipIntro();
        hideUpNext();
        showToast("", 0);
      }
    }
    if (!state.active) return;

    var bridge = getAppBridge();
    var bridgeSt = {};
    if (bridge && typeof bridge.getState === "function") {
      bridgeSt = bridge.getState() || {};
      if (bridgeSt.episodeUid && bridgeSt.episodeUid !== state.episodeUid) {
        resetForNewEpisode(bridgeSt.episodeUid);
      }
    }

    if (state.phase === "ADVANCING") return;

    /* Sincronizar fuente relay / offset / duración ignorando siempre el relayId del capítulo anterior */
    var raw = getRawSrc();
    if (raw) {
      var info = parseRelayInfo(raw);
      if (info.isRelay) {
        if (info.id !== state.ignoredRelayId) {
          if (info.id !== state.relayId) {
            state.relayId = info.id;
            state.relayPort = info.port || 8795;
            state.durationSec = 0;
            state.hasConfirmedDuration = false;
            pollRelayDuration(info.id, 10);
          }
          state.offsetSec = info.start;
        }
      } else if (info.base && info.base !== state.baseSrc) {
        state.baseSrc = info.base;
        state.relayId = "";
        state.offsetSec = 0;
      }
    }

    if (!isGrowingDuration() && video && isFinite(video.duration) && video.duration > 60 && video.duration < 86400) {
      state.durationSec = video.duration;
      state.hasConfirmedDuration = true;
      window.__xuperStreamDuration = video.duration;
    }

    updateSkipIntroUI(bridgeSt);
    updateUpNextUI(bridgeSt);

    /* Detector de fin de capítulo solo cuando el capítulo actual está en PLAYING con duración confirmada */
    if (state.phase === "PLAYING" && !state.scrubbing && video && !video.paused && state.hasConfirmedDuration && state.durationSec > 60) {
      var cur = getCurrentSec();
      if (cur >= state.durationSec - 1.0 && state.realElapsedSec >= 2 && state.maxPlayedSec >= 15) {
        if (savedAutoNext && !state.upNextCancelled) {
          triggerNextEpisode(false);
          return;
        }
      }
    }

    updateHeaderInfo();
    renderBar();
  }

  function mount() {
    if (mounted) return;
    video = document.getElementById("player-video");
    screenPlayer = document.getElementById("screen-player");
    if (!video || !screenPlayer) return;
    mounted = true;

    overlay = document.createElement("div");
    overlay.id = "gp-vod-overlay";
    overlay.innerHTML =
      '<div class="gp-click-zone" id="gp-click-zone"></div>' +
      '<div class="gp-top">' +
        '<button type="button" class="gp-back-btn" id="gp-btn-back">← Salir</button>' +
        '<div class="gp-title-wrap">' +
          '<div class="gp-title" id="gp-title"></div>' +
          '<span class="gp-ep-badge" id="gp-ep-badge"></span>' +
        '</div>' +
        '<span class="gp-engine-badge" id="gp-engine-badge">Google Player</span>' +
      '</div>' +
      '<div class="gp-toast" id="gp-toast"></div>' +
      '<div class="gp-skip-intro" id="gp-skip-intro">' +
        '<button type="button" class="gp-skip-intro-btn" id="gp-skip-intro-btn" title="Saltar intro (S)">' +
          '<span>⏭ Saltar intro</span>' +
          '<span class="gp-skip-intro-delta" id="gp-skip-intro-delta">+60s</span>' +
        '</button>' +
        '<button type="button" class="gp-skip-intro-dismiss" id="gp-skip-intro-dismiss" title="Ocultar" aria-label="Ocultar">×</button>' +
      '</div>' +
      '<div class="gp-upnext" id="gp-upnext-card" role="dialog" aria-label="Siguiente episodio">' +
        '<div class="gp-upnext-eyebrow" id="gp-upnext-eyebrow">SIGUIENTE EPISODIO</div>' +
        '<div class="gp-upnext-title" id="gp-upnext-title"></div>' +
        '<div class="gp-upnext-sub" id="gp-upnext-sub"></div>' +
        '<div class="gp-upnext-bar"><div class="gp-upnext-bar-fill" id="gp-upnext-bar-fill"></div></div>' +
        '<div class="gp-upnext-actions">' +
          '<button type="button" class="gp-upnext-play" id="gp-upnext-play">▶ Reproducir ahora</button>' +
          '<button type="button" class="gp-upnext-cancel" id="gp-upnext-cancel">Cancelar</button>' +
        '</div>' +
      '</div>' +
      '<div class="gp-bottom">' +
        '<div class="gp-seek-wrap" id="gp-seek-wrap">' +
          '<div class="gp-seek-tooltip" id="gp-seek-tooltip">00:00:00</div>' +
          '<div class="gp-seek-track">' +
            '<div class="gp-seek-buf" id="gp-seek-buf"></div>' +
            '<div class="gp-seek-fill" id="gp-seek-fill"></div>' +
            '<div class="gp-seek-thumb" id="gp-seek-thumb"></div>' +
          '</div>' +
        '</div>' +
        '<div class="gp-controls">' +
          '<div class="gp-group">' +
            '<button type="button" class="gp-btn gp-btn-primary" id="gp-btn-play" title="Reproducir / Pausar (Espacio)">▶</button>' +
            '<button type="button" class="gp-btn" id="gp-btn-rew" title="Retroceder 10s (←)">↺ 10s</button>' +
            '<button type="button" class="gp-btn" id="gp-btn-fwd" title="Adelantar 10s (→)">10s ↻</button>' +
            '<button type="button" class="gp-btn gp-btn-next" id="gp-btn-next" title="Siguiente capítulo (N)">⏭ Siguiente</button>' +
            '<button type="button" class="gp-btn gp-btn-autonext" id="gp-btn-autonext" title="Auto-siguiente episodio">Auto ⏭ ON</button>' +
            '<div class="gp-time"><span id="gp-cur-time">00:00:00</span><span class="gp-time-sep">/</span><span id="gp-tot-time">--:--</span></div>' +
          '</div>' +
          '<div class="gp-group">' +
            '<button type="button" class="gp-btn" id="gp-btn-mute" title="Silenciar (M)">🔊</button>' +
            '<input type="range" class="gp-vol-slider" id="gp-vol-slider" min="0" max="100" step="5" value="100" title="Volumen" />' +
            '<span class="gp-vol-pct" id="gp-vol-pct">100%</span>' +
            '<div class="gp-audio-wrap">' +
              '<button type="button" class="gp-btn" id="gp-btn-audio" title="Opciones de sonido y amplificador">🎧 Sonido</button>' +
              '<div class="gp-audio-menu" id="gp-audio-menu">' +
                '<div class="gp-audio-title">Perfil de sonido</div>' +
                '<div class="gp-audio-grid">' +
                  '<button type="button" class="gp-audio-opt" data-gp-preset="normal">Normal</button>' +
                  '<button type="button" class="gp-audio-opt" data-gp-preset="voice">🗣 Voces</button>' +
                  '<button type="button" class="gp-audio-opt" data-gp-preset="cinema">🎬 Cine</button>' +
                  '<button type="button" class="gp-audio-opt" data-gp-preset="night">🌙 Nocturno</button>' +
                '</div>' +
                '<div class="gp-audio-title">Amplificador de volumen</div>' +
                '<div class="gp-audio-grid">' +
                  '<button type="button" class="gp-audio-opt" data-gp-vol="100">100%</button>' +
                  '<button type="button" class="gp-audio-opt" data-gp-vol="130">130%</button>' +
                  '<button type="button" class="gp-audio-opt" data-gp-vol="160">160%</button>' +
                  '<button type="button" class="gp-audio-opt" data-gp-vol="200">200%</button>' +
                '</div>' +
              '</div>' +
            '</div>' +
            '<div class="gp-audio-wrap">' +
              '<button type="button" class="gp-btn" id="gp-btn-qual" title="Elegir calidad según tu internet">⚙ Calidad</button>' +
              '<div class="gp-audio-menu gp-qual-menu" id="gp-qual-menu">' +
                '<div class="gp-audio-title">Calidad de video</div>' +
                '<div class="gp-qual-list">' +
                  '<button type="button" class="gp-qual-opt" data-gp-qual="auto"><span>Auto</span><small>Mejor disponible</small></button>' +
                  '<button type="button" class="gp-qual-opt" data-gp-qual="1080"><span>1080p HD</span><small>Internet rápido</small></button>' +
                  '<button type="button" class="gp-qual-opt" data-gp-qual="720"><span>720p Normal</span><small>Internet medio</small></button>' +
                  '<button type="button" class="gp-qual-opt" data-gp-qual="480"><span>480p Ahorro</span><small>Internet lento</small></button>' +
                  '<button type="button" class="gp-qual-opt" data-gp-qual="360"><span>360p Ligero</span><small>Internet muy lento</small></button>' +
                '</div>' +
              '</div>' +
            '</div>' +
            '<button type="button" class="gp-btn" id="gp-btn-speed" title="Velocidad">1x</button>' +
            '<button type="button" class="gp-btn" id="gp-btn-cc" title="Subtítulos y pista de audio">CC / Subs</button>' +
            '<button type="button" class="gp-btn" id="gp-btn-cast" title="Transmitir a tu TV (DLNA)">📺 Transmitir</button>' +
            '<button type="button" class="gp-btn" id="gp-btn-fs" title="Pantalla completa (F)">⛶</button>' +
          '</div>' +
        '</div>' +
      '</div>';

    screenPlayer.appendChild(overlay);

    clickZone = document.getElementById("gp-click-zone");
    titleEl = document.getElementById("gp-title");
    epBadgeEl = document.getElementById("gp-ep-badge");
    engineBadgeEl = document.getElementById("gp-engine-badge");
    toastEl = document.getElementById("gp-toast");
    seekWrap = document.getElementById("gp-seek-wrap");
    seekBuf = document.getElementById("gp-seek-buf");
    seekFill = document.getElementById("gp-seek-fill");
    seekThumb = document.getElementById("gp-seek-thumb");
    seekTooltip = document.getElementById("gp-seek-tooltip");
    playBtn = document.getElementById("gp-btn-play");
    nextBtn = document.getElementById("gp-btn-next");
    autoNextBtn = document.getElementById("gp-btn-autonext");
    skipIntroWrap = document.getElementById("gp-skip-intro");
    skipIntroBtn = document.getElementById("gp-skip-intro-btn");
    skipIntroDismissBtn = document.getElementById("gp-skip-intro-dismiss");
    skipIntroDeltaEl = document.getElementById("gp-skip-intro-delta");
    upNextCard = document.getElementById("gp-upnext-card");
    upNextEyebrow = document.getElementById("gp-upnext-eyebrow");
    upNextTitleEl = document.getElementById("gp-upnext-title");
    upNextSubEl = document.getElementById("gp-upnext-sub");
    upNextBarFill = document.getElementById("gp-upnext-bar-fill");
    upNextPlayBtn = document.getElementById("gp-upnext-play");
    upNextCancelBtn = document.getElementById("gp-upnext-cancel");
    curTimeEl = document.getElementById("gp-cur-time");
    totTimeEl = document.getElementById("gp-tot-time");
    muteBtn = document.getElementById("gp-btn-mute");
    volSlider = document.getElementById("gp-vol-slider");
    volPctEl = document.getElementById("gp-vol-pct");
    audioBtn = document.getElementById("gp-btn-audio");
    audioMenu = document.getElementById("gp-audio-menu");
    qualBtn = document.getElementById("gp-btn-qual");
    qualMenu = document.getElementById("gp-qual-menu");
    speedBtn = document.getElementById("gp-btn-speed");
    fsBtn = document.getElementById("gp-btn-fs");

    applyAudioSettings(savedVolPct, savedPreset, true);
    applyQualityPref(savedQuality, false);

    function togglePlay() {
      if (!video) return;
      if (audioCtx && audioCtx.state === "suspended") {
        try { audioCtx.resume(); } catch (_) {}
      }
      if (video.paused) {
        window.__xuperUserPaused = false;
        var info = parseRelayInfo(getRawSrc());
        var pausedMs = state.pausedAt ? (Date.now() - state.pausedAt) : 0;
        var resumeSec = Math.floor(state.pausedSec > 0 ? state.pausedSec : getCurrentSec());
        state.pausedAt = 0;
        if (info.isRelay && (video.readyState < 2 || video.ended || pausedMs > 5500)) {
          showToast("Reanudando…", 1600);
          performSeek(resumeSec);
          return;
        }
        var curBefore = Number(video.currentTime || 0);
        var p = video.play();
        if (p && p.catch) p.catch(function () {});
        if (info.isRelay) {
          setTimeout(function () {
            if (state.active && !window.__xuperUserPaused && video && !video.paused && Math.abs(Number(video.currentTime || 0) - curBefore) < 0.15) {
              performSeek(resumeSec);
            }
          }, 1300);
        }
      } else {
        window.__xuperUserPaused = true;
        state.pausedAt = Date.now();
        state.pausedSec = getCurrentSec();
        try { video.pause(); } catch (_) {}
        /* Protección anti-reanudación externa: garantizar que permanezca en pausa */
        setTimeout(function () {
          if (state.active && window.__xuperUserPaused && video && !video.paused) {
            try { video.pause(); } catch (_) {}
            renderBar();
          }
        }, 120);
      }
      renderBar();
      showControls();
    }
    window.__gpTogglePlay = togglePlay;

    function toggleFs() {
      try {
        var api = window.xuperDesktopInfo;
        if (api && typeof api.toggleFullscreen === "function") {
          Promise.resolve(api.toggleFullscreen()).then(function () {
            if (state.active) showControls();
          }).catch(function () {});
          return;
        }
        if (!document.fullscreenElement) {
          (document.documentElement.requestFullscreen || screenPlayer.requestFullscreen).call(document.documentElement);
        } else {
          document.exitFullscreen();
        }
      } catch (_) {}
      if (state.active) showControls();
    }
    function onFsChange() {
      if (!state.active) return;
      if (audioMenu) audioMenu.classList.remove("is-open");
      if (qualMenu) qualMenu.classList.remove("is-open");
      showControls();
    }
    document.addEventListener("fullscreenchange", onFsChange);
    window.addEventListener("xuper-fullscreen-change", onFsChange);

    document.getElementById("gp-btn-back").addEventListener("click", function (ev) {
      ev.stopPropagation();
      var bridge = getAppBridge();
      if (bridge && typeof bridge.exitPlayer === "function") bridge.exitPlayer();
      else document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", keyCode: 27, bubbles: true }));
    });

    playBtn.addEventListener("click", function (ev) { ev.stopPropagation(); togglePlay(); });
    document.getElementById("gp-btn-rew").addEventListener("click", function (ev) { ev.stopPropagation(); performSeek(getCurrentSec() - 10); });
    document.getElementById("gp-btn-fwd").addEventListener("click", function (ev) { ev.stopPropagation(); performSeek(getCurrentSec() + 10); });
    nextBtn.addEventListener("click", function (ev) { ev.stopPropagation(); triggerNextEpisode(true); });
    if (autoNextBtn) autoNextBtn.addEventListener("click", function (ev) { ev.stopPropagation(); toggleAutoNext(); });
    if (skipIntroBtn) skipIntroBtn.addEventListener("click", function (ev) { ev.stopPropagation(); triggerSkipIntro(); });
    if (skipIntroDismissBtn) skipIntroDismissBtn.addEventListener("click", function (ev) { ev.stopPropagation(); state.introDismissed = true; hideSkipIntro(); });
    if (upNextPlayBtn) upNextPlayBtn.addEventListener("click", function (ev) { ev.stopPropagation(); triggerNextEpisode(true); });
    if (upNextCancelBtn) upNextCancelBtn.addEventListener("click", function (ev) { ev.stopPropagation(); cancelUpNext(); });

    muteBtn.addEventListener("click", function (ev) {
      ev.stopPropagation();
      if (video.muted || savedVolPct === 0) {
        video.muted = false;
        applyAudioSettings(savedVolPct > 0 ? savedVolPct : 100, savedPreset, true);
      } else {
        video.muted = true;
        if (gainNode) gainNode.gain.value = 0;
      }
      renderBar();
    });

    volSlider.addEventListener("input", function (ev) {
      ev.stopPropagation();
      applyAudioSettings(Number(volSlider.value), savedPreset, true);
      renderBar();
    });

    if (audioBtn && audioMenu) {
      audioBtn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        audioMenu.classList.toggle("is-open");
        showControls();
      });
      audioMenu.addEventListener("click", function (ev) {
        ev.stopPropagation();
        var t = ev.target;
        if (!t || !t.getAttribute) return;
        var pr = t.getAttribute("data-gp-preset");
        if (pr) {
          applyAudioSettings(savedVolPct, pr, false);
          return;
        }
        var vl = t.getAttribute("data-gp-vol");
        if (vl !== null) {
          applyAudioSettings(Number(vl), savedPreset, false);
        }
      });
      overlay.addEventListener("click", function () {
        audioMenu.classList.remove("is-open");
        if (qualMenu) qualMenu.classList.remove("is-open");
      });
    }

    if (qualBtn && qualMenu) {
      qualBtn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        if (audioMenu) audioMenu.classList.remove("is-open");
        qualMenu.classList.toggle("is-open");
        showControls();
      });
      qualMenu.addEventListener("click", function (ev) {
        ev.stopPropagation();
        var t = ev.target && ev.target.closest ? ev.target.closest("[data-gp-qual]") : null;
        if (!t) return;
        qualMenu.classList.remove("is-open");
        applyQualityPref(t.getAttribute("data-gp-qual"), true);
      });
    }

    speedBtn.addEventListener("click", function (ev) {
      ev.stopPropagation();
      state.speedIdx = (state.speedIdx + 1) % SPEEDS.length;
      var spd = SPEEDS[state.speedIdx];
      try {
        video.preservesPitch = true;
        video.playbackRate = spd;
      } catch (_) {}
      speedBtn.textContent = spd + "x";
      showToast("Velocidad " + spd + "x", 1400);
    });

    document.getElementById("gp-btn-cc").addEventListener("click", function (ev) {
      ev.stopPropagation();
      if (audioMenu) audioMenu.classList.remove("is-open");
      var tracks = video && video.textTracks;
      if (tracks && tracks.length) {
        var esIdx = -1, anyOn = false;
        for (var ti = 0; ti < tracks.length; ti++) {
          if (tracks[ti].mode === "showing") anyOn = true;
          if (esIdx < 0 && /^es|spa|espa/i.test(String(tracks[ti].language || tracks[ti].label || ""))) esIdx = ti;
        }
        if (esIdx < 0) esIdx = 0;
        for (var tj = 0; tj < tracks.length; tj++) {
          tracks[tj].mode = (!anyOn && tj === esIdx) ? "showing" : "disabled";
        }
        showToast(!anyOn ? "Subtítulos activados" : "Subtítulos desactivados", 1500);
        return;
      }
      var dpsDlg = document.getElementById("dialog-playsettings");
      var cfgBtn = document.getElementById("psv-btn-config");
      if (dpsDlg && dpsDlg.classList.contains("is-open")) {
        var exitBtn = document.getElementById("dps-btn-exit");
        if (exitBtn) exitBtn.click();
        return;
      }
      if (cfgBtn) {
        cfgBtn.click();
        return;
      }
      var bridge = getAppBridge();
      if (bridge && typeof bridge.openSettings === "function") bridge.openSettings();
    });

    var castGpBtn = document.getElementById("gp-btn-cast");
    if (castGpBtn) {
      castGpBtn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        if (audioMenu) audioMenu.classList.remove("is-open");
        if (qualMenu) qualMenu.classList.remove("is-open");
        var raw = getRawSrc();
        if (raw) {
          var br = getAppBridge();
          var st = br && br.getState ? br.getState() : {};
          window.__xuperDesktopPlayback = {
            url: raw,
            title: (st.title || "Super TV") + (st.episodeLabel ? " · " + st.episodeLabel : ""),
            isLive: false,
            isHls: /\.m3u8(?:$|[?#])/i.test(raw),
            updatedAt: Date.now()
          };
        }
        var origCast = document.getElementById("desktop-cast-btn") || document.querySelector(".desktop-cast-trigger");
        if (origCast) origCast.click();
        else showToast("Abre el panel de Transmitir desde el reproductor.", 2000);
      });
    }

    fsBtn.addEventListener("click", function (ev) { ev.stopPropagation(); toggleFs(); });

    /* Click / doble clic y gestos táctiles en el área de video */
    var clickDelay = null;
    var lastTapTime = 0;
    clickZone.addEventListener("touchend", function (ev) {
      if (!ev.changedTouches || !ev.changedTouches.length) return;
      ev.preventDefault();
      ev.stopPropagation();
      var touch = ev.changedTouches[0];
      var now = Date.now();
      var rect = clickZone.getBoundingClientRect();
      var relX = rect.width > 0 ? (touch.clientX - rect.left) / rect.width : 0.5;
      if (now - lastTapTime < 300) {
        lastTapTime = 0;
        if (relX < 0.35) {
          performSeek(getCurrentSec() - 10);
          showToast("↺ -10s", 1000);
        } else if (relX > 0.65) {
          performSeek(getCurrentSec() + 10);
          showToast("+10s ↻", 1000);
        } else {
          toggleFs();
        }
        return;
      }
      lastTapTime = now;
      if (overlay.classList.contains("gp-hidden")) showControls();
      else setGpHudHidden(true);
    }, { passive: false });

    clickZone.addEventListener("click", function (ev) {
      ev.stopPropagation();
      showControls();
      if (clickDelay) { clearTimeout(clickDelay); clickDelay = null; return; }
      clickDelay = setTimeout(function () {
        clickDelay = null;
        togglePlay();
      }, 200);
    });
    clickZone.addEventListener("dblclick", function (ev) {
      ev.stopPropagation();
      if (clickDelay) { clearTimeout(clickDelay); clickDelay = null; }
      toggleFs();
    });

    /* Seek con clic, arrastre y pantalla táctil + tooltip de tiempo */
    function ratioFromClientX(clientX) {
      var rect = seekWrap.getBoundingClientRect();
      if (!rect || rect.width <= 0) return 0;
      return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    }
    function ratioFromEvent(ev) {
      var x = ev.touches && ev.touches.length ? ev.touches[0].clientX : (ev.changedTouches && ev.changedTouches.length ? ev.changedTouches[0].clientX : ev.clientX);
      return ratioFromClientX(x);
    }

    function updateTooltip(ratio) {
      var dur = getDisplayDuration();
      if (seekTooltip) {
        seekTooltip.textContent = fmt(ratio * dur);
        seekTooltip.style.left = (ratio * 100).toFixed(2) + "%";
      }
    }

    seekWrap.addEventListener("touchstart", function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      state.scrubbing = true;
      state.scrubRatio = ratioFromEvent(ev);
      seekWrap.classList.add("is-scrubbing");
      updateTooltip(state.scrubRatio);
      renderBar();
    }, { passive: false });

    seekWrap.addEventListener("touchmove", function (ev) {
      if (!state.scrubbing) return;
      ev.preventDefault();
      ev.stopPropagation();
      state.scrubRatio = ratioFromEvent(ev);
      updateTooltip(state.scrubRatio);
      renderBar();
    }, { passive: false });

    seekWrap.addEventListener("touchend", function (ev) {
      if (!state.scrubbing) return;
      ev.preventDefault();
      ev.stopPropagation();
      state.scrubbing = false;
      seekWrap.classList.remove("is-scrubbing");
      var dur = getDisplayDuration();
      performSeek(Math.round(state.scrubRatio * dur));
    }, { passive: false });

    seekWrap.addEventListener("mousemove", function (ev) {
      var r = ratioFromEvent(ev);
      updateTooltip(r);
      if (state.scrubbing) {
        state.scrubRatio = r;
        renderBar();
      }
    });

    seekWrap.addEventListener("mousedown", function (ev) {
      if (ev.button !== 0) return;
      ev.preventDefault();
      ev.stopPropagation();
      state.scrubbing = true;
      state.scrubRatio = ratioFromEvent(ev);
      seekWrap.classList.add("is-scrubbing");
      updateTooltip(state.scrubRatio);
      renderBar();
    });

    window.addEventListener("mousemove", function (ev) {
      if (!state.active) return;
      showControls();
      if (state.scrubbing) {
        state.scrubRatio = ratioFromEvent(ev);
        updateTooltip(state.scrubRatio);
        renderBar();
      }
    });

    window.addEventListener("mouseup", function (ev) {
      if (!state.scrubbing) return;
      state.scrubbing = false;
      seekWrap.classList.remove("is-scrubbing");
      var dur = getDisplayDuration();
      var target = Math.round(state.scrubRatio * dur);
      performSeek(target);
    });

    /* Eventos del elemento <video> */
    video.addEventListener("loadstart", function () {
      if (!state.active) return;
      var info = parseRelayInfo(getRawSrc());
      if (info.isRelay) {
        state.offsetSec = info.start;
        if (info.id !== state.relayId) {
          state.relayId = info.id;
          state.durationSec = 0;
          pollRelayDuration(info.id, 10);
        }
      }
      renderBar();
    });

    video.addEventListener("loadeddata", function () {
      if (!state.active) return;
      var info = parseRelayInfo(getRawSrc());
      if (info.isRelay && !(state.durationSec > 60)) {
        pollRelayDuration(info.id, 4);
      }
      updateHeaderInfo();
      renderBar();
    });

    video.addEventListener("playing", function () {
      if (!state.active) return;
      var info = parseRelayInfo(getRawSrc());
      if (info.isRelay && !(state.durationSec > 60)) {
        pollRelayDuration(info.id, 4);
      }
      updateHeaderInfo();
      renderBar();
      showControls();
    });

    video.addEventListener("pause", function () {
      if (!state.active) return;
      renderBar();
      showControls();
    });

    function syncPlaybackRateOnReady() {
      if (!state.active || !video) return;
      var spd = SPEEDS[state.speedIdx] || 1;
      try {
        video.preservesPitch = true;
        if (Math.abs((Number(video.playbackRate) || 1) - spd) > 0.01) {
          video.playbackRate = spd;
        }
      } catch (_) {}
    }
    video.addEventListener("loadedmetadata", syncPlaybackRateOnReady);
    video.addEventListener("playing", syncPlaybackRateOnReady);

    video.addEventListener("timeupdate", function () {
      if (!state.active || state.phase === "ADVANCING") return;
      var raw = getRawSrc();
      if (!raw) return;
      var info = parseRelayInfo(raw);
      if (info.isRelay && info.id === state.ignoredRelayId) return;
      var curRaw = Number(video.currentTime || 0);
      if (!video.paused && video.readyState >= 2) {
        if (state.lastRawVideoTime >= 0) {
          var dt = curRaw - state.lastRawVideoTime;
          if (dt > 0 && dt < 3) state.realElapsedSec += dt;
        }
        state.lastRawVideoTime = curRaw;
        if (state.phase === "LOADING" && (state.realElapsedSec >= 0.4 || curRaw >= 0.4)) {
          state.phase = "PLAYING";
        }
      }
      renderBar();
    });

    video.addEventListener("ended", function () {
      if (!state.active) return;
      var bridge = getAppBridge();
      var st = bridge && typeof bridge.getState === "function" ? bridge.getState() : {};
      if (!st || !st.hasNextEpisode) return;
      var curNow = Math.max(getCurrentSec(), state.maxPlayedSec);
      if (state.hasConfirmedDuration && state.durationSec > 120 && curNow < state.durationSec - 30) {
        triggerNextEpisode(false); // triggers premature-disconnect reconnect
        return;
      }
      if (curNow < 15) return;
      if (state.upNextShownInCredits && savedAutoNext && !state.upNextCancelled) {
        triggerNextEpisode(false);
      } else {
        startPostEndCountdown(st);
      }
    });

    /* Atajos de teclado cuando el Google Player VOD está activo */
    window.addEventListener("keydown", function (ev) {
      if (!state.active) return;
      var psView = document.getElementById("player-playsetting-view");
      if (psView && psView.classList.contains("is-active")) return;
      var tag = ev.target && ev.target.tagName ? ev.target.tagName.toUpperCase() : "";
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      var k = String(ev.key || "");
      if (k === " " || k === "k" || k === "K") {
        ev.preventDefault(); ev.stopPropagation(); ev.stopImmediatePropagation();
        togglePlay();
      } else if (k === "ArrowRight" || k === "l" || k === "L") {
        ev.preventDefault(); ev.stopPropagation();
        performSeek(getCurrentSec() + 10);
      } else if (k === "ArrowLeft" || k === "j" || k === "J") {
        ev.preventDefault(); ev.stopPropagation();
        performSeek(getCurrentSec() - 10);
      } else if (k === "m" || k === "M") {
        ev.preventDefault(); ev.stopPropagation();
        video.muted = !video.muted;
        renderBar();
      } else if (k === "f" || k === "F") {
        ev.preventDefault(); ev.stopPropagation();
        toggleFs();
      } else if (k === "n" || k === "N") {
        ev.preventDefault(); ev.stopPropagation();
        triggerNextEpisode(true);
      } else if ((k === "s" || k === "S") && state.skipIntroVisible) {
        ev.preventDefault(); ev.stopPropagation();
        triggerSkipIntro();
      }
    }, true);

    state.tickTimer = setInterval(syncActiveState, 350);
  }

  window.XuperGooglePlayer = {
    resetEpisode: function () { window.__xuperUserPaused = false; return resetForNewEpisode.apply(this, arguments); },
    sync: syncActiveState,
    showToast: showToast,
    togglePlay: function () { if (typeof window.__gpTogglePlay === "function") window.__gpTogglePlay(); },
    toggleAutoNext: toggleAutoNext,
    getAutoNext: function () { return savedAutoNext; },
    skipIntro: triggerSkipIntro,
    cancelUpNext: cancelUpNext,
    nextEpisode: function () { triggerNextEpisode(true); },
    isActive: function () { return state.active; }
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mount);
  } else {
    mount();
  }
})();
