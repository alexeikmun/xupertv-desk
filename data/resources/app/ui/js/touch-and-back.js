(function () {
  "use strict";
  /* ==========================================================================
     GLOBAL BACK BUTTON + WINDOWS TOUCHSCREEN SUPPORT
     - Muestra un botón táctil "← Volver" siempre accesible en Detalle,
       Búsqueda, Ajustes y TV en vivo (sin necesitar la tecla ESC).
     - Habilita clases táctiles suaves para pantallas táctiles en Windows.
     ========================================================================== */

  var backBtn = null;

  function triggerBack() {
    /* Si está abierto el buscador de canales en vivo, cerrarlo primero */
    if (document.getElementById("stv-live-search-bar")) {
      closeLiveSearchBar();
      return;
    }
    /* Si hay un modal abierto de Multi-Servidor, cerrarlo primero */
    var spModal = document.getElementById("stv-sp-modal");
    if (spModal && spModal.parentNode) {
      spModal.parentNode.removeChild(spModal);
      return;
    }
    /* Si está abierto el teclado virtual de URL */
    var urlKb = document.getElementById("dialog-url-kb");
    if (urlKb && urlKb.classList.contains("is-open")) {
      var cancelKb = document.getElementById("url-kb-btn-cancel");
      if (cancelKb) { cancelKb.click(); return; }
    }
    /* Si está abierto el diálogo de Subtítulos/Audio */
    var dpsDlg = document.getElementById("dialog-playsettings");
    if (dpsDlg && dpsDlg.classList.contains("is-open")) {
      var exitDps = document.getElementById("dps-btn-exit");
      if (exitDps) { exitDps.click(); return; }
    }
    /* Modales de escritorio manejados por listeners de window (Transmitir, Mi Biblioteca, Catálogo, Videoteca) */
    var castOv = document.getElementById("desktop-cast-overlay");
    if (castOv && castOv.classList.contains("is-open")) {
      var closeCast = document.getElementById("desktop-cast-close");
      if (closeCast) closeCast.click();
      else castOv.classList.remove("is-open");
      return;
    }
    var xlibOv = document.getElementById("xlib-overlay");
    if (xlibOv && xlibOv.classList.contains("is-open")) {
      if (window.XuperLibrary && typeof window.XuperLibrary.closeLibrary === "function") window.XuperLibrary.closeLibrary();
      else xlibOv.classList.remove("is-open");
      return;
    }
    var catOv = document.getElementById("desktop-catalog-overlay");
    if (catOv && catOv.classList.contains("is-open")) {
      var epDrawer = document.getElementById("dcat-ep-drawer");
      if (epDrawer && epDrawer.classList.contains("is-open")) {
        epDrawer.classList.remove("is-open");
      } else {
        var closeCat = document.getElementById("dcat-close");
        if (closeCat) closeCat.click();
        else catOv.classList.remove("is-open");
      }
      return;
    }
    var dvrOv = document.getElementById("dvr-overlay");
    if (dvrOv && dvrOv.classList.contains("is-open")) {
      var closeDvr = document.getElementById("dvr-close");
      if (closeDvr) closeDvr.click();
      else dvrOv.classList.remove("is-open");
      return;
    }
    /* Enviar evento Escape estándar que maneja app.js en todas las pantallas */
    var ev = new KeyboardEvent("keydown", {
      key: "Escape",
      code: "Escape",
      keyCode: 27,
      which: 27,
      bubbles: true,
      cancelable: true
    });
    document.dispatchEvent(ev);
  }

  function shouldShowGlobalBack() {
    var detail = document.getElementById("screen-detail");
    var search = document.getElementById("screen-search");
    var settings = document.getElementById("screen-settings");
    var player = document.getElementById("screen-player");

    if (detail && detail.classList.contains("is-active")) return true;
    if (search && search.classList.contains("is-active")) return true;
    if (settings && settings.classList.contains("is-active")) return true;

    /* En TV en vivo (cuando NO está el Google Player VOD y el HUD no está oculto en pantalla completa) */
    if (
      player &&
      player.classList.contains("is-active") &&
      !document.body.classList.contains("gp-vod-active") &&
      !document.body.classList.contains("player-hud-hidden") &&
      !player.classList.contains("player-hud-hidden")
    ) {
      return true;
    }
    return false;
  }

  function mountAdultToggleInSettings() {
    var settingsRight = document.getElementById("settings-right");
    if (!settingsRight || document.getElementById("stv-adult-card")) return;
    var isOn = false;
    try { isOn = localStorage.getItem("super_tv_show_adult") === "1"; } catch (_) {}

    var card = document.createElement("div");
    card.id = "stv-adult-card";
    card.className = "stv-adult-card";
    card.innerHTML =
      '<div class="stv-adult-info">' +
        '<div class="stv-adult-title">🔞 Contenido para adultos (+18)</div>' +
        '<div class="stv-adult-sub">Por defecto está oculto en todo el catálogo. Actívalo solo si deseas ver secciones +18 / XXX.</div>' +
      '</div>' +
      '<div style="display:flex;align-items:center;gap:10px;flex-shrink:0;">' +
        '<button type="button" class="stv-adult-switch" id="stv-open-guide-btn">📖 Ver guía</button>' +
        '<button type="button" class="stv-adult-switch' + (isOn ? ' is-on' : '') + '" id="stv-adult-switch">' +
          '<span class="stv-adult-dot"></span>' +
          '<span class="stv-adult-state">' + (isOn ? 'Activado' : 'Oculto') + '</span>' +
        '</button>' +
      '</div>';

    settingsRight.insertBefore(card, settingsRight.firstChild);

    var guideBtn = document.getElementById("stv-open-guide-btn");
    if (guideBtn) {
      guideBtn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        if (window.XuperOnboarding && typeof window.XuperOnboarding.open === "function") {
          window.XuperOnboarding.open();
        }
      });
    }

    var sw = document.getElementById("stv-adult-switch");
    sw.addEventListener("click", function (ev) {
      ev.stopPropagation();
      var cur = false;
      try { cur = localStorage.getItem("super_tv_show_adult") === "1"; } catch (_) {}
      var next = !cur;
      try { localStorage.setItem("super_tv_show_adult", next ? "1" : "0"); } catch (_) {}
      window.location.reload();
    });
  }

  function syncBackButton() {
    if (!backBtn) return;
    var show = shouldShowGlobalBack();
    backBtn.classList.toggle("is-visible", show);
    var settings = document.getElementById("screen-settings");
    if (settings && settings.classList.contains("is-active")) {
      mountAdultToggleInSettings();
    }
    /* Auto-cerrar buscador de canales en vivo si el usuario salió de TV en vivo */
    if (document.getElementById("stv-live-search-bar")) {
      var player = document.getElementById("screen-player");
      var livePlayerOn = !!(player && player.classList.contains("is-active") && !document.body.classList.contains("gp-vod-active"));
      var home = document.getElementById("screen-home");
      var liveHomeOn = !!(home && home.classList.contains("is-active") && document.querySelector("#home-pages .home-page.is-active .live-list"));
      if (!livePlayerOn && !liveHomeOn) closeLiveSearchBar();
    }
  }

  function mount() {
    var app = document.getElementById("app") || document.body;
    if (!app || document.getElementById("stv-global-back")) return;

    /* Detectar soporte táctil en Windows y activar clase auxiliar */
    var hasTouch = ("ontouchstart" in window) || (navigator.maxTouchPoints > 0);
    if (hasTouch) document.body.classList.add("stv-touch-device");
    window.addEventListener("pointerdown", function (ev) {
      if (ev && ev.pointerType === "touch") {
        document.body.classList.add("stv-touch-device");
      }
    }, { passive: true });

    backBtn = document.createElement("button");
    backBtn.id = "stv-global-back";
    backBtn.type = "button";
    backBtn.className = "stv-global-back";
    backBtn.innerHTML = '<span class="stv-gb-arrow">←</span><span>Volver</span>';
    backBtn.title = "Volver atrás";
    backBtn.addEventListener("click", function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      triggerBack();
    });

    app.appendChild(backBtn);

    /* Arrastre horizontal con mouse y dedo en la barra de secciones (#home-tabs) y servidores (.stv-sp-rail) */
    function bindHorizontalDrag(selector) {
      var el = document.querySelector(selector);
      if (!el || el.dataset.stvDragBound === "1") return;
      el.dataset.stvDragBound = "1";
      var down = false, startX = 0, startLeft = 0, moved = false;
      el.addEventListener("pointerdown", function (ev) {
        if (ev.button !== 0 && ev.pointerType === "mouse") return;
        down = true; moved = false;
        startX = ev.clientX;
        startLeft = el.scrollLeft;
        el.style.cursor = "grabbing";
      });
      window.addEventListener("pointermove", function (ev) {
        if (!down) return;
        var dx = ev.clientX - startX;
        if (Math.abs(dx) > 6) moved = true;
        if (moved) el.scrollLeft = startLeft - dx;
      });
      window.addEventListener("pointerup", function () {
        if (!down) return;
        down = false;
        el.style.cursor = "";
      });
      el.addEventListener("click", function (ev) {
        if (moved) {
          ev.preventDefault();
          ev.stopPropagation();
          moved = false;
        }
      }, true);
      el.addEventListener("wheel", function (ev) {
        if (Math.abs(ev.deltaY) > Math.abs(ev.deltaX)) {
          el.scrollLeft += ev.deltaY;
          ev.preventDefault();
        }
      }, { passive: false });
    }

    setInterval(function () {
      syncBackButton();
      bindHorizontalDrag("#home-tabs");
      bindHorizontalDrag(".stv-sp-rail");
    }, 300);
    syncBackButton();
    bindHorizontalDrag("#home-tabs");
    bindHorizontalDrag(".stv-sp-rail");
  }

  /* ==========================================================================
     BUSCADOR INSTANTÁNEO DE CANALES EN VIVO (arregla la lupa de TV en vivo)
     ========================================================================== */
  function normSearch(s) {
    return String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
  }

  function applyLiveChannelFilter(query) {
    var q = normSearch(query);
    var lists = document.querySelectorAll(".live-list, .pc-list");
    var matched = 0;
    var total = 0;
    for (var li = 0; li < lists.length; li++) {
      var listEl = lists[li];
      if (!listEl || !listEl.children) continue;
      var kids = listEl.children;
      for (var i = 0; i < kids.length; i++) {
        var row = kids[i];
        if (!row || row.nodeType !== 1) continue;
        total++;
        var txt = normSearch(row.textContent || "");
        var show = !q || txt.indexOf(q) >= 0;
        row.style.display = show ? "" : "none";
        if (show) matched++;
      }
      try { listEl.scrollTop = 0; } catch (_) {}
    }
    var cnt = document.getElementById("stv-live-search-count");
    if (cnt) {
      cnt.textContent = q ? (matched + " encontrados") : (total ? (total + " canales") : "");
    }
  }

  function closeLiveSearchBar() {
    var bar = document.getElementById("stv-live-search-bar");
    if (bar && bar.parentNode) bar.parentNode.removeChild(bar);
    applyLiveChannelFilter("");
  }

  function openLiveSearchBar() {
    var existing = document.getElementById("stv-live-search-bar");
    if (existing) {
      var inp0 = existing.querySelector("input");
      if (inp0) { inp0.focus(); inp0.select(); }
      return;
    }
    var bar = document.createElement("div");
    bar.id = "stv-live-search-bar";
    bar.style.cssText =
      "position:fixed;left:48px;top:92px;z-index:10050;width:440px;max-width:90vw;" +
      "display:flex;align-items:center;gap:8px;padding:10px 12px;border-radius:14px;" +
      "background:rgba(16,19,28,.96);border:1px solid rgba(255,255,255,.18);" +
      "box-shadow:0 14px 40px rgba(0,0,0,.72);font-family:'Segoe UI',system-ui,sans-serif;";
    bar.innerHTML =
      '<span style="font-size:16px;opacity:.9;">🔍</span>' +
      '<input id="stv-live-search-input" type="text" placeholder="Buscar canal (ej. TNT, ESPN, Telefe)…" autocomplete="off" spellcheck="false" ' +
      'style="flex:1;height:36px;padding:0 10px;border-radius:8px;border:1px solid rgba(255,255,255,.18);background:#0b0e15;color:#fff;font-size:14px;outline:none;" />' +
      '<span id="stv-live-search-count" style="font-size:11.5px;color:#94a3b8;white-space:nowrap;"></span>' +
      '<button type="button" id="stv-live-search-close" style="height:32px;padding:0 10px;border-radius:8px;border:1px solid rgba(255,255,255,.16);background:#1f2433;color:#fff;font-size:13px;font-weight:700;cursor:pointer;">✕</button>';
    document.body.appendChild(bar);

    var inp = document.getElementById("stv-live-search-input");
    var closeBtn = document.getElementById("stv-live-search-close");
    if (closeBtn) {
      closeBtn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        closeLiveSearchBar();
      });
    }
    if (inp) {
      ["keydown", "keyup", "keypress"].forEach(function (evName) {
        inp.addEventListener(evName, function (ev) {
          ev.stopPropagation();
          if (evName === "keydown" && ev.key === "Escape") {
            ev.preventDefault();
            closeLiveSearchBar();
          }
        });
      });
      inp.addEventListener("input", function () {
        applyLiveChannelFilter(inp.value);
      });
      setTimeout(function () { try { inp.focus(); } catch (_) {} }, 20);
    }
  }

  document.addEventListener("click", function (ev) {
    var srchBtn = ev.target && ev.target.closest ? ev.target.closest(".live-fast .f-srch, .pc-search") : null;
    if (!srchBtn) return;
    ev.preventDefault();
    ev.stopPropagation();
    ev.stopImmediatePropagation();
    openLiveSearchBar();
  }, true);

  window.__xuperTriggerBack = triggerBack;

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mount);
  } else {
    mount();
  }
})();
