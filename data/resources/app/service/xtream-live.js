"use strict";

function register(service, handlers, xtream) {
  var baseCategories = handlers.liveCategories;
  var baseChannels = handlers.liveChannels;
  var baseResolve = handlers.resolveLive;
  var baseCustomChannels = handlers.iptvCustomChannels;
  var baseXtreamCatalog = handlers.xtreamCatalog;
  var baseCustomApiFetch = handlers.customApiFetch;
  var baseIptvOrgPlay = handlers.iptvOrgPlay;
  var m3uChannels = [];
  var addonLiveChannels = [];
  var addonLiveName = "Plugin TV";

  function addonLiveCategories() {
    var names = Object.create(null);
    var categories = [];
    addonLiveChannels.forEach(function (item) {
      var group = String(item && item.group || "TV en vivo").trim() || "TV en vivo";
      var id = "addon:" + encodeURIComponent(group);
      if (names[id]) return;
      names[id] = true;
      categories.push({ id: id, name: "🧩 " + group, code: "", source: addonLiveName });
    });
    return categories;
  }

  service.register("addonLiveRegister", function (event) {
    var payload = event.payload || {};
    if (payload.clear) {
      addonLiveChannels = [];
      return event.respond({ returnValue: true, count: 0 });
    }
    var baseUrl = String(payload.baseUrl || "").replace(/\/+$/, "");
    addonLiveName = String(payload.name || "Plugin TV");
    var incoming = Array.isArray(payload.channels) ? payload.channels : [];
    var append = !!payload.append;
    if (!append) addonLiveChannels = [];
    var seen = Object.create(null);
    addonLiveChannels.forEach(function (c) { seen[c.group + "|" + c.id] = true; });
    incoming.forEach(function (ch) {
      if (!ch || !ch.id || !ch.name) return;
      var grp = String(ch.group || "Canales").trim() || "Canales";
      var k = grp + "|" + String(ch.id);
      if (seen[k]) return;
      seen[k] = true;
      addonLiveChannels.push({
        id: String(ch.id),
        name: String(ch.name),
        logo: String(ch.logo || ""),
        group: grp,
        mediaType: String(ch.mediaType || "tv"),
        baseUrl: String(ch.baseUrl || baseUrl)
      });
    });
    event.respond({ returnValue: true, count: addonLiveChannels.length });
  });

  function wrappedEvent(event, respond) {
    return {
      payload: event.payload || {},
      respond: respond
    };
  }

  function m3uGroups(item) {
    var groups = String(item && item.group || "General").split(";")
      .map(function (name) { return name.trim(); }).filter(Boolean);
    return groups.length ? groups : ["General"];
  }

  function m3uCategories() {
    var names = Object.create(null);
    var categories = [];
    m3uChannels.forEach(function (item) {
      m3uGroups(item).forEach(function (name) {
        var id = "m3u:" + encodeURIComponent(name);
        if (names[id]) return;
        names[id] = true;
        categories.push({ id: id, name: name, code: "", source: "M3U" });
      });
    });
    return categories;
  }

  function storeM3uPage(payload, response) {
    if (!response || !response.returnValue || !Array.isArray(response.channels)) return;
    if ((parseInt(payload.offset, 10) || 0) === 0) m3uChannels = [];
    var indices = Object.create(null);
    m3uChannels.forEach(function (item, index) {
      if (item && item.id !== undefined) indices[String(item.id)] = index;
    });
    response.channels.forEach(function (item) {
      if (!item || item.id === undefined || !item.name || !(item.url || item.streamUrl)) return;
      var copy = {
        id: String(item.id),
        name: String(item.name),
        group: String(item.group || "General"),
        logo: String(item.logo || ""),
        url: String(item.url || item.streamUrl),
        userAgent: String(item.userAgent || ""),
        referrer: String(item.referrer || "")
      };
      var index = indices[copy.id];
      if (index === undefined) {
        indices[copy.id] = m3uChannels.length;
        m3uChannels.push(copy);
      } else {
        m3uChannels[index] = copy;
      }
    });
  }

  service.register("iptvCustomChannels", function (event) {
    var payload = event.payload || {};
    baseCustomChannels(wrappedEvent(event, function (response) {
      storeM3uPage(payload, response);
      event.respond(response);
    }));
  });

  service.register("xtreamCatalog", function (event) {
    var payload = event.payload || {};
    if ((parseInt(payload.offset, 10) || 0) === 0) {
      m3uChannels = [];
      addonLiveChannels = [];
    }
    baseXtreamCatalog(event);
  });

  function logXtreamError(action) {
    console.warn("[xtream] Falló la operación de TV en vivo: " + action);
  }

  service.register("liveCategories", function (event) {
    baseCategories(wrappedEvent(event, function (response) {
      var xtDone = false;
      var xtTimer = setTimeout(function () {
        if (xtDone) return;
        xtDone = true;
        /* No bloquear los canales originales si el panel Xtream tarda más de 1.5s */
        var fastCats = addonLiveCategories().concat(m3uCategories());
        if (!fastCats.length) return event.respond(response);
        var merged = fastCats.slice();
        var known = Object.create(null);
        merged.forEach(function (c) { if (c && c.id !== undefined) known[String(c.id)] = true; });
        (response && Array.isArray(response.categories) ? response.categories : []).forEach(function (c) {
          if (c && c.id !== undefined && !known[String(c.id)]) { known[String(c.id)] = true; merged.push(c); }
        });
        var resFast = Object.assign({}, response || {}, { returnValue: true, categories: merged });
        event.respond(resFast);
      }, 2500);
      xtream.liveCategories(function (err, categories) {
        if (xtDone) return;
        xtDone = true;
        clearTimeout(xtTimer);
        if (err) {
          logXtreamError("categorías");
          categories = [];
        }
        var addonCats = addonLiveCategories();
        categories = addonCats.concat(categories || []).concat(m3uCategories());
        if (!categories.length) return event.respond(response);

        var merged = addonCats.slice();
        var known = Object.create(null);
        merged.forEach(function (category) {
          if (category && category.id !== undefined) known[String(category.id)] = true;
        });
        (response && Array.isArray(response.categories) ? response.categories : []).forEach(function (category) {
          if (!category || category.id === undefined || known[String(category.id)]) return;
          known[String(category.id)] = true;
          merged.push(category);
        });
        categories.forEach(function (category) {
          if (!category || category.id === undefined || known[String(category.id)]) return;
          known[String(category.id)] = true;
          merged.push(category);
        });

        var result = {};
        if (response && typeof response === "object") {
          for (var key in response) {
            if (Object.prototype.hasOwnProperty.call(response, key)) result[key] = response[key];
          }
        }
        result.returnValue = true;
        result.categories = merged;
        event.respond(result);
      });
    }));
  });

  service.register("liveChannels", function (event) {
    var payload = event.payload || {};
    var categoryId = String(payload.columnId || "");
    if (categoryId.indexOf("addon:") === 0) {
      var aGroup;
      try { aGroup = decodeURIComponent(categoryId.slice("addon:".length)); }
      catch (_) { return event.respond({ returnValue: false, errorText: "La categoría del plugin no es válida." }); }
      var aMatch = addonLiveChannels.filter(function (item) { return item.group === aGroup; });
      var aPage = Math.max(1, parseInt(payload.pageNum, 10) || 1);
      var aSize = Math.max(1, Math.min(150, parseInt(payload.pageSize, 10) || 40));
      var aOff = (aPage - 1) * aSize;
      var aChans = aMatch.slice(aOff, aOff + aSize).map(function (item, index) {
        return {
          channelCode: "addon:" + item.id,
          channelNumber: aOff + index + 1,
          index: aOff + index + 1,
          name: item.name,
          logo: item.logo,
          source: addonLiveName,
          now: "En vivo",
          next: "",
          time: "",
          group: aGroup
        };
      });
      return event.respond({
        returnValue: true,
        channels: aChans,
        pageNum: aPage,
        hasMore: aOff + aChans.length < aMatch.length,
        fallback: false
      });
    }
    if (categoryId.indexOf("m3u:") === 0) {
      var group;
      try {
        group = decodeURIComponent(categoryId.slice("m3u:".length));
      } catch (_) {
        return event.respond({ returnValue: false, errorText: "La categoría M3U no es válida." });
      }
      var matching = m3uChannels.filter(function (item) {
        return m3uGroups(item).indexOf(group) >= 0;
      });
      var page = Math.max(1, parseInt(payload.pageNum, 10) || 1);
      var pageSize = Math.max(1, Math.min(120, parseInt(payload.pageSize, 10) || 20));
      var offset = (page - 1) * pageSize;
      var channels = matching.slice(offset, offset + pageSize).map(function (item, index) {
        return {
          channelCode: "m3u:" + item.id,
          channelNumber: offset + index + 1,
          index: offset + index + 1,
          name: item.name,
          logo: item.logo,
          streamUrl: item.url,
          userAgent: item.userAgent,
          referrer: item.referrer,
          source: "M3U",
          now: "En vivo",
          next: "",
          time: "",
          group: group
        };
      });
      return event.respond({
        returnValue: true,
        channels: channels,
        pageNum: page,
        hasMore: offset + channels.length < matching.length,
        fallback: false
      });
    }
    if (categoryId.indexOf("xtream:") !== 0) return baseChannels(event);
    xtream.liveChannels(payload.columnId, payload.pageNum, payload.pageSize, function (err, result) {
      if (err) {
        logXtreamError("canales");
        return event.respond({ returnValue: false, errorText: err.message || String(err) });
      }
      event.respond({
        returnValue: true,
        channels: result.channels || [],
        pageNum: result.pageNum,
        hasMore: !!result.hasMore,
        fallback: false
      });
    });
  });

  service.register("resolveLive", function (event) {
    var payload = event.payload || {};
    var code = String(payload.channelCode || "");
    if (code.indexOf("addon:") === 0) {
      var chId = code.slice("addon:".length);
      var ch = null;
      for (var ai = 0; ai < addonLiveChannels.length; ai++) {
        if (addonLiveChannels[ai] && addonLiveChannels[ai].id === chId) { ch = addonLiveChannels[ai]; break; }
      }
      if (!ch || !ch.baseUrl || !baseCustomApiFetch || !baseIptvOrgPlay) {
        return event.respond({ returnValue: false, errorText: "Canal del plugin no disponible." });
      }
      var streamUrl = ch.baseUrl + "/stream/" + encodeURIComponent(ch.mediaType || "tv") + "/" + encodeURIComponent(ch.id) + ".json";
      return baseCustomApiFetch(wrappedEvent({ payload: { url: streamUrl } }, function (apiRes) {
        var streams = apiRes && apiRes.returnValue && apiRes.data && Array.isArray(apiRes.data.streams) ? apiRes.data.streams : [];
        var picked = null;
        for (var si = 0; si < streams.length; si++) {
          if (streams[si] && streams[si].url && /^https?:\/\//i.test(String(streams[si].url))) { picked = streams[si]; break; }
        }
        if (!picked) {
          return event.respond({ returnValue: false, errorText: "El plugin no devolvió una señal en vivo para este canal." });
        }
        var hdrs = picked.behaviorHints && picked.behaviorHints.proxyHeaders && picked.behaviorHints.proxyHeaders.request || {};
        baseIptvOrgPlay(wrappedEvent({
          payload: {
            url: String(picked.url),
            userAgent: hdrs["User-Agent"] || hdrs["user-agent"] || "",
            referrer: hdrs["Referer"] || hdrs["referer"] || ""
          }
        }, function (playRes) {
          if (!playRes || !playRes.returnValue || !(playRes.proxyPath || playRes.url)) {
            return event.respond({ returnValue: false, errorText: (playRes && playRes.errorText) || "No se pudo abrir la señal en vivo." });
          }
          event.respond({
            returnValue: true,
            url: playRes.url || String(picked.url),
            proxyPath: playRes.proxyPath || playRes.url,
            isHls: !!playRes.isHls || /\.m3u8(?:$|[?#])/i.test(String(picked.url)),
            name: ch.name || payload.name || ""
          });
        }));
      }));
    }
    if (code.indexOf("xtream:") !== 0) return baseResolve(event);
    xtream.resolveLive(payload.channelCode, payload.name, function (err, result) {
      if (err) {
        logXtreamError("reproducción");
        return event.respond({ returnValue: false, errorText: err.message || String(err) });
      }
      event.respond({
        returnValue: true,
        url: result.url,
        proxyPath: result.proxyPath,
        isHls: /\.m3u8(?:$|[?#])/i.test(String(result.proxyPath || result.url || "")),
        name: result.name || payload.name || ""
      });
    });
  });

  service.register("xtreamLiveProfile", function (event) {
    var payload = event.payload || {};
    if (payload.enabled === false) {
      xtream.clearLiveProfile();
      m3uChannels = [];
      addonLiveChannels = [];
    }
    event.respond({ returnValue: true });
  });
}

module.exports = { register: register };
