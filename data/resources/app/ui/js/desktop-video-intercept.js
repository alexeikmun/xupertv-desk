(function () {
  "use strict";
  /* Transparent HTMLMediaElement bridge so webOS 3.1.97 app.js works natively
     in Chromium/Electron using hls.js (.m3u8) and mpegts.js (.ts), stripping
     LG Starfish ';mediaOption=...' suffixes and disabling TV dropped-frame kills. */
  var origLoad = HTMLMediaElement.prototype.load;
  var origPlay = HTMLMediaElement.prototype.play;
  var origSetAttr = Element.prototype.setAttribute;
  var origRemoveAttr = Element.prototype.removeAttribute;
  var srcDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "src");

  try {
    var origQuality = HTMLVideoElement.prototype.getVideoPlaybackQuality;
    HTMLVideoElement.prototype.getVideoPlaybackQuality = function () {
      var q = origQuality ? origQuality.call(this) : { creationTime: performance.now(), totalVideoFrames: 0, droppedVideoFrames: 0 };
      return {
        creationTime: q.creationTime || performance.now(),
        totalVideoFrames: q.totalVideoFrames || 0,
        droppedVideoFrames: 0,
        corruptedVideoFrames: 0
      };
    };
    Object.defineProperty(HTMLVideoElement.prototype, "webkitDroppedFrameCount", {
      configurable: true,
      get: function () { return 0; }
    });
  } catch (_) {}

  function stripWebOsMediaOption(raw) {
    var s = String(raw == null ? "" : raw).trim();
    var idx = s.indexOf(";mediaOption=");
    return idx >= 0 ? s.slice(0, idx) : s;
  }
  function isHlsUrl(url) {
    var u = stripWebOsMediaOption(url);
    return /\.m3u8(?:$|[?#])/i.test(u) || /\/hls\//i.test(u);
  }
  function isTsUrl(url) {
    var u = stripWebOsMediaOption(url);
    return /\.(?:ts|m2ts)(?:$|[?#])/i.test(u);
  }
  function isMacPlatform() {
    if (window.xuperDesktopInfo && window.xuperDesktopInfo.platform === "darwin") return true;
    return /Mac OS X|Macintosh/i.test(navigator.userAgent || "") && !/Chrome|Chromium|Edg\//i.test(navigator.userAgent || "");
  }
  function isMacRelayFmp4Url(url) {
    if (!isMacPlatform()) return false;
    var u = stripWebOsMediaOption(url);
    return isRelayUrl(u, /^\/(?:s\/|fix\?)/i);
  }
  function isBlobUrl(url) {
    return /^blob:/i.test(String(url || ""));
  }
  function extractSourceUrl(el) {
    var s = el.getAttribute("src") || "";
    if (s && isBlobUrl(s)) s = "";
    if (!s && el.querySelector) {
      var child = el.querySelector("source[src]");
      if (child) s = child.getAttribute("src") || "";
      if (s && isBlobUrl(s)) s = "";
    }
    return stripWebOsMediaOption(s);
  }
  function dispatchDesktopLoad(el, rawUrl) {
    var url = stripWebOsMediaOption(rawUrl);
    el.__xtPendingUrl = "";
    el.__xtInDesktopLoad = true;
    var hlsFlag = isHlsUrl(url);
    var relayFmp4Flag = isMacRelayFmp4Url(url);
    var titleEl = document.getElementById("vod-infobar-title") || document.querySelector(".live-info-name");
    var title = (titleEl && titleEl.textContent && titleEl.textContent.trim()) || "XuperTV 3.1.97";
    var liveBar = document.getElementById("player-infobar");
    var isLiveNow = !!(liveBar && liveBar.classList.contains("is-active")) || window.__xtExternalPlayerActive === "iptv";
    window.__xuperDesktopPlayback = {
      url: url,
      title: title,
      isLive: isLiveNow,
      isHls: hlsFlag,
      updatedAt: Date.now()
    };
    try {
      window.XuperDesktopMedia.load(el, url, {
        isHls: hlsFlag,
        isRelayFmp4: relayFmp4Flag,
        isLive: isLiveNow,
        mime: hlsFlag ? "application/x-mpegurl" : (relayFmp4Flag ? "video/mp4" : "video/mp2t")
      });
    } finally {
      el.__xtInDesktopLoad = false;
    }
  }

  function isRelayUrl(u, pathPrefix) {
    if (!u) return false;
    var relayBase = (window.xuperDesktopInfo && window.xuperDesktopInfo.relayUrl) || "http://127.0.0.1:8795";
    var m = /^http:\/\/127\.0\.0\.1:(\d+)\/(.*)$/i.exec(u);
    if (!m) return false;
    var expectedPort = (/:(\d+)/.exec(relayBase) || [])[1] || "8795";
    if (m[1] !== expectedPort && m[1] !== "8795") return false;
    return pathPrefix ? pathPrefix.test("/" + m[2]) : true;
  }

  Element.prototype.setAttribute = function (name, val) {
    if ((this instanceof HTMLMediaElement || this instanceof HTMLSourceElement) && String(name).toLowerCase() === "src") {
      val = stripWebOsMediaOption(val);
      if (window.__xtFixVideoActive && isRelayUrl(val, /^\/s\//i) && !/[?&]h264=1(?:&|$)/i.test(val)) {
        val += (val.indexOf("?") >= 0 ? "&" : "?") + "h264=1";
      }
    }
    return origSetAttr.call(this, name, val);
  };

  if (srcDesc && srcDesc.set) {
    Object.defineProperty(HTMLMediaElement.prototype, "src", {
      configurable: true,
      enumerable: true,
      get: function () {
        return this.__xtRawSrc || srcDesc.get.call(this);
      },
      set: function (val) {
        var raw = String(val == null ? "" : val).trim();
        if (isBlobUrl(raw) || this.__xtInternalReset) {
          if (isBlobUrl(raw)) this.__xtPendingUrl = "";
          return srcDesc.set.call(this, raw);
        }
        var str = stripWebOsMediaOption(raw);
        if (isRelayUrl(str, /^\/(?:[st]\/|fix\?)/i)) {
          try {
            var uSan = new URL(str);
            var stVal = Number(uSan.searchParams.get("start") || 0);
            var totEl = document.getElementById("vod-time-total");
            var totM = String(totEl && totEl.textContent || "").trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
            var totSec = totM ? (totM[3] != null ? (Number(totM[1]) * 3600 + Number(totM[2]) * 60 + Number(totM[3])) : (Number(totM[1]) * 60 + Number(totM[2]))) : 0;
            if (stVal > 21600) {
              uSan.searchParams.delete("start");
              str = uSan.toString();
            } else if (stVal > 0 && totSec > 180 && stVal >= totSec - 3) {
              uSan.searchParams.set("start", String(Math.max(0, Math.floor(totSec - 3))));
              str = uSan.toString();
            }
          } catch (_) {}
        }
        if (window.__xtFixVideoActive && isRelayUrl(str, /^\/s\//i) && !/[?&]h264=1(?:&|$)/i.test(str)) {
          str += (str.indexOf("?") >= 0 ? "&" : "?") + "h264=1";
        }
        this.__xtRawSrc = str;
        if (!str) {
          var sp = document.getElementById("screen-player");
          if (!sp || !sp.classList.contains("is-active")) window.__xtFixVideoActive = false;
          this.__xtPendingUrl = "";
          if (window.XuperDesktopMedia) window.XuperDesktopMedia.stop(this);
          return srcDesc.set.call(this, "");
        }
        if (isHlsUrl(str) || isTsUrl(str) || isMacRelayFmp4Url(str)) {
          this.__xtPendingUrl = str;
          return;
        }
        this.__xtPendingUrl = "";
        if (window.XuperDesktopMedia) window.XuperDesktopMedia.stop(this);
        var liveBar = document.getElementById("player-infobar");
        window.__xuperDesktopPlayback = {
          url: str,
          title: "XuperTV 3.1.97",
          isLive: !!(liveBar && liveBar.classList.contains("is-active")),
          isHls: false,
          updatedAt: Date.now()
        };
        return srcDesc.set.call(this, str);
      }
    });
  }

  Element.prototype.removeAttribute = function (name) {
    if (!this.__xtInternalReset && this instanceof HTMLMediaElement && String(name).toLowerCase() === "src") {
      this.__xtRawSrc = "";
      this.__xtPendingUrl = "";
      if (window.XuperDesktopMedia) window.XuperDesktopMedia.stop(this);
    }
    return origRemoveAttr.apply(this, arguments);
  };

  HTMLMediaElement.prototype.load = function () {
    if (this.__xtInDesktopLoad) return origLoad.apply(this, arguments);
    var url = this.__xtPendingUrl || extractSourceUrl(this);
    if (url && !isBlobUrl(url) && (isHlsUrl(url) || isTsUrl(url) || isMacRelayFmp4Url(url)) && window.XuperDesktopMedia) {
      dispatchDesktopLoad(this, url);
      return;
    }
    if (isBlobUrl(this.__xtPendingUrl)) this.__xtPendingUrl = "";
    return origLoad.apply(this, arguments);
  };

  HTMLMediaElement.prototype.play = function () {
    if (this.__xtPendingUrl && !isBlobUrl(this.__xtPendingUrl) && window.XuperDesktopMedia && !this.__xtInDesktopLoad) {
      dispatchDesktopLoad(this, this.__xtPendingUrl);
    }
    return origPlay.apply(this, arguments);
  };
})();
