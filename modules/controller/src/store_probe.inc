R"LUCYNJS(
function pageProbe(req) {
  "use strict";

  var started = Date.now();
  function clamp(value, low, high) {
    return Math.max(low, Math.min(high, Math.round(Number(value) || 0)));
  }
  var budgetMs = clamp(req.budgetMs || 6000, 250, 14000);
  var maxDepth = clamp(req.depth || 1, 0, 10);
  // A dump wants a shallow view; a search must reach webpack.c[id].exports.<name>.
  var searchDepth = clamp(req.depth || 8, 1, 12);
  var maxKeys = clamp(req.limit || 120, 1, 800);
  var maxNodes = clamp(req.maxNodes || 20000, 200, 200000);
  var maxMatches = clamp(req.maxMatches || 200, 1, 1000);
  var maxSourceChars = clamp(req.maxSourceChars || 8000000, 100000, 40000000);
  // Time for the module-name scan only (sync XHR). The overall eval timeout is 20s.
  var moduleBudgetMs = clamp(req.moduleBudgetMs || 8000, 500, 12000);

  var scanned = 0;
  var matches = [];
  var truncated = false;
  var fnSources = new WeakMap();
  var BLOCK = {
    window: 1, globalThis: 1, self: 1, parent: 1, top: 1, frames: 1, opener: 1,
    document: 1, location: 1, history: 1, navigator: 1, screen: 1, clientInformation: 1,
    localStorage: 1, sessionStorage: 1, indexedDB: 1, caches: 1, performance: 1,
    crypto: 1, customElements: 1, visualViewport: 1, speechSynthesis: 1, chrome: 1,
    __lucynWebpackRequire: 1, __lucynModuleNames: 1, __lucynWsTap: 1,
  };

  function clip(text, max) {
    text = text === null || text === undefined ? "" : String(text);
    return text.length > max ? text.slice(0, Math.max(0, max - 1)) + "…" : text;
  }
  function typeOf(value) {
    if (value === null) return "null";
    if (Array.isArray(value)) return "array";
    var type = typeof value;
    if (type === "object") {
      try {
        if (typeof Map !== "undefined" && value instanceof Map) return "map";
        if (typeof Set !== "undefined" && value instanceof Set) return "set";
        if (typeof Node !== "undefined" && value instanceof Node) return "dom";
        if (typeof Promise !== "undefined" && value instanceof Promise) return "promise";
      } catch (error) {
        // cross-realm or revoked proxy: fall through
      }
    }
    return type;
  }
  function ctorName(value) {
    try {
      return value && value.constructor && value.constructor.name ? String(value.constructor.name) : "";
    } catch (error) {
      return "";
    }
  }
  function ownKeys(value) {
    try {
      return Object.getOwnPropertyNames(value);
    } catch (error) {
      return [];
    }
  }
  function read(parent, key) {
    try {
      return parent[key];
    } catch (error) {
      return undefined;
    }
  }
  function describeError(error) {
    try {
      return String((error && error.message) || error || "unknown error");
    } catch (inner) {
      return "unreadable error";
    }
  }
  function fnSource(fn, cache) {
    if (cache && fnSources.has(fn)) return fnSources.get(fn);
    var source = "";
    try {
      source = Function.prototype.toString.call(fn);
    } catch (error) {
      source = "";
    }
    if (cache) fnSources.set(fn, source);
    return source;
  }
  function preview(value) {
    var type = typeOf(value);
    if (type === "string") return JSON.stringify(clip(value, 220));
    if (type === "number" || type === "boolean" || type === "bigint" || type === "undefined" || type === "null") {
      return String(value);
    }
    if (type === "function") return "ƒ " + (read(value, "name") || "(anonymous)") + "(" + (value.length || 0) + ")";
    if (type === "array") return "[ " + value.length + " items ]";
    if (type === "map" || type === "set") return type + "(" + value.size + ")";
    if (type === "dom") return "<" + String(value.nodeName || "node").toLowerCase() + ">";
    return (ctorName(value) || type) + " { " + ownKeys(value).length + " keys }";
  }
  function joinPath(base, key) {
    return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? base + "." + key : base + "[" + JSON.stringify(key) + "]";
  }

  function findWebpack() {
    var info = { req: null, chunks: [], error: "" };
    try {
      info.chunks = Object.keys(window).filter(function (key) {
        return key.indexOf("webpackChunk") === 0;
      });
    } catch (error) {
      info.error = describeError(error);
    }
    var req = null;
    try {
      req = window.__lucynWebpackRequire || null;
    } catch (error) {
      req = null;
    }
    if (!req) {
      for (var i = 0; i < info.chunks.length; i++) {
        try {
          var chunk = window[info.chunks[i]];
          if (!chunk || typeof chunk.push !== "function") continue;
          // The standard way to steal a Webpack runtime: a throwaway chunk whose
          // runtime callback receives __webpack_require__.
          chunk.push([["__lucyn_probe__" + Date.now() + "_" + i], {}, function (runtime) { req = runtime; }]);
        } catch (error) {
          info.error = describeError(error);
        }
      }
      if (req) {
        try {
          window.__lucynWebpackRequire = req;
        } catch (error) {
          // a read-only window is fine; the local ref still works
        }
      }
    }
    info.req = req;
    return info;
  }

  // Facebook's Comet/Metro build (current WhatsApp Web) has no Webpack runtime.
  // It exposes window.require("WAWebX") plus __d("WAWebX", ...) definitions in the
  // bundles, so names come from the already-loaded script text (sync XHR, cached).
  function findComet() {
    var info = { require: null, error: "" };
    try {
      if (typeof window.require === "function") info.require = window.require;
    } catch (error) {
      info.error = describeError(error);
    }
    return info;
  }

  function cachedModuleNames() {
    try {
      var names = window.__lucynModuleNames;
      if (names && names.length) return names;
    } catch (error) {
      // a page may freeze window; fall through and scan
    }
    return null;
  }

  function scanModuleNames(term, limit) {
    var stats = { registry: "none", names: 0, scannedScripts: 0, chars: 0, cached: false, error: "" };
    var names = cachedModuleNames();
    if (names) {
      stats.cached = true;
    } else {
      names = [];
      var seen = {};
      var urls = [];
      try {
        var entries = performance.getEntriesByType("resource");
        for (var i = 0; i < entries.length; i++) {
          var url = String(entries[i].name || "");
          if (!/\.js(\?|$)/.test(url) || seen[url]) continue;
          seen[url] = 1;
          urls.push(url);
        }
      } catch (error) {
        stats.error = describeError(error);
      }
      var charsCap = 24000000;
      var deadline = Date.now() + moduleBudgetMs;
      for (var j = 0; j < urls.length; j++) {
        if (Date.now() > deadline || stats.chars > charsCap) {
          truncated = true;
          break;
        }
        try {
          var xhr = new XMLHttpRequest();
          xhr.open("GET", urls[j], false);
          xhr.send();
          if (xhr.status !== 200 && xhr.status !== 0) continue;
          var text = xhr.responseText || "";
          stats.scannedScripts++;
          stats.chars += text.length;
          var pattern = /__d\(\s*["']([^"']+)["']/g;
          var found;
          while ((found = pattern.exec(text))) {
            var name = found[1];
            if (seen[name]) continue;
            seen[name] = 1;
            names.push(name);
          }
        } catch (error) {
          stats.error = describeError(error);
        }
      }
      try {
        window.__lucynModuleNames = names;
      } catch (error) {
        // read-only window: the list is still usable for this call
      }
    }
    stats.names = names.length;
    stats.registry = findComet().require ? "comet" : "none";
    var needle = String(term || "").toLowerCase();
    stats.matches = [];
    for (var k = 0; k < names.length && stats.matches.length < limit; k++) {
      if (names[k].toLowerCase().indexOf(needle) !== -1) stats.matches.push(names[k]);
    }
    return stats;
  }

  function tokenize(path) {
    var parts = [];
    var pattern = /([A-Za-z_$][A-Za-z0-9_$]*)|\["((?:[^"\\]|\\.)*)"\]|\['((?:[^'\\]|\\.)*)'\]|\[(\d+)\]/g;
    var match;
    while ((match = pattern.exec(path))) {
      parts.push(match[1] || (match[2] !== undefined ? match[2] : match[3] !== undefined ? match[3] : match[4]));
    }
    return parts;
  }

  function resolvePath(path) {
    var text = String(path || "").trim();
    if (!text || text === "window" || text === "globalThis") {
      return { ok: true, value: window, label: "window" };
    }
    var parts = tokenize(text);
    if (!parts.length) return { ok: false, error: "cannot read that path" };

    var current;
    var label;
    var start;
    if (parts[0] === "window" || parts[0] === "globalThis") {
      current = window;
      label = "window";
      start = 1;
    } else if (parts[0] === "webpack") {
      var webpack = findWebpack();
      if (!webpack.req) {
        return { ok: false, error: "no Webpack runtime found on this page (no webpackChunk* global)" };
      }
      current = webpack.req;
      label = "webpack";
      start = 1;
    } else {
      current = window;
      label = "window";
      start = 0;
    }

    for (var i = start; i < parts.length; i++) {
      var key = parts[i];
      if (current === null || current === undefined) {
        return { ok: false, error: "reached " + String(current) + " before " + joinPath(label, key) };
      }
      if (typeof current !== "object" && typeof current !== "function") {
        return { ok: false, error: label + " is a " + typeof current + ", not an object" };
      }
      if (!(key in current)) {
        return { ok: false, error: "no property " + JSON.stringify(key) + " on " + label };
      }
      current = read(current, key);
      label = joinPath(label, key);
    }
    return { ok: true, value: current, label: label };
  }

  function describe(value, depth, budget) {
    budget.nodes++;
    var type = typeOf(value);
    var info = { type: type };
    var ctor = ctorName(value);
    if (ctor) info.ctor = ctor;

    if (type === "string") {
      info.length = value.length;
      info.preview = preview(value);
      if (value.length <= 500) info.value = value;
      return info;
    }
    if (type === "function") {
      info.name = read(value, "name") || "";
      info.arity = value.length || 0;
      info.preview = preview(value);
      info.source = clip(fnSource(value, true).replace(/\s+/g, " "), 400);
      return info;
    }
    if (type !== "object" && type !== "array" && type !== "map" && type !== "set") {
      info.preview = preview(value);
      if (type === "number" || type === "boolean" || type === "null") info.value = value;
      return info;
    }
    if (type === "array") info.length = value.length;
    if (type === "map" || type === "set") info.size = value.size;
    info.preview = preview(value);

    if (depth <= 0 || budget.nodes > maxNodes) {
      if (budget.nodes > maxNodes) truncated = true;
      return info;
    }

    var keys = ownKeys(value);
    info.keyCount = keys.length;
    var shown = keys.slice(0, maxKeys);
    info.keys = [];
    for (var i = 0; i < shown.length; i++) {
      if (budget.nodes > maxNodes) {
        truncated = true;
        break;
      }
      var key = shown[i];
      var entry = { key: key };
      var descriptor = null;
      try {
        descriptor = Object.getOwnPropertyDescriptor(value, key);
      } catch (error) {
        descriptor = null;
      }
      var child = read(value, key);
      entry.kind = descriptor && descriptor.get ? "getter" : typeof child === "function" ? "function" : "value";
      entry.type = typeOf(child);
      entry.preview = preview(child);
      if (typeof child === "string" && child.length <= 220) entry.value = child;
      if (typeof child === "number" || typeof child === "boolean") entry.value = child;
      if (typeof child === "function") {
        entry.name = read(child, "name") || "";
        entry.source = clip(fnSource(child, true).replace(/\s+/g, " "), 220);
      }
      if (depth > 1 && child && typeof child === "object") entry.children = describe(child, depth - 1, budget);
      info.keys.push(entry);
      budget.nodes++;
    }
    if (keys.length > shown.length) info.keysOverflow = keys.length - shown.length;
    return info;
  }

  function pushMatch(path, kind, detail) {
    if (matches.length >= maxMatches) {
      truncated = true;
      return;
    }
    matches.push({ path: path, kind: kind, detail: detail });
  }

  function search(term) {
    var webpack = findWebpack();
    var store = null;
    try {
      store = window.Store || null;
    } catch (error) {
      store = null;
    }

    var roots = [{ value: window, path: "window", depth: 0 }];
    if (store) roots.push({ value: store, path: "window.Store", depth: 0 });
    if (webpack.req) {
      if (webpack.req.c) roots.push({ value: webpack.req.c, path: "webpack.c", depth: 0 });
      if (webpack.req.m) roots.push({ value: webpack.req.m, path: "webpack.m", depth: 0 });
    }

    var queue = roots.slice();
    var head = 0;
    var visited = new WeakSet();

    while (head < queue.length && scanned < maxNodes) {
      if (Date.now() - started > budgetMs) {
        truncated = true;
        break;
      }
      var item = queue[head++];
      var value = item.value;
      if (!value || (typeof value !== "object" && typeof value !== "function")) continue;
      if (visited.has(value)) continue;
      visited.add(value);
      scanned++;

      var keys;
      try {
        keys = Object.getOwnPropertyNames(value);
      } catch (error) {
        continue;
      }
      for (var i = 0; i < keys.length && i < maxKeys; i++) {
        var key = keys[i];
        if (key === "__proto__" || key === "constructor") continue;
        if (BLOCK[key] && item.depth === 0) continue;
        if (key.indexOf("__lucyn") === 0) continue;

        var path = joinPath(item.path, key);
        var child = read(value, key);
        var lowerKey = key.toLowerCase();
        var matched = false;

        if (lowerKey.indexOf(term) !== -1) {
          pushMatch(path, "key", { type: typeOf(child), preview: preview(child) });
          matched = true;
        }

        if (!matched && typeof child === "string" && child.toLowerCase().indexOf(term) !== -1) {
          var at = child.toLowerCase().indexOf(term);
          pushMatch(path, "string", {
            preview: clip(child, 220),
            context: clip(child.slice(Math.max(0, at - 60), at + term.length + 60), 180),
          });
          matched = true;
        }

        if (!matched && typeof child === "function") {
          var name = read(child, "name") || "";
          var source = fnSource(child, true);
          var index = source.toLowerCase().indexOf(term);
          if (name.toLowerCase().indexOf(term) !== -1 || index !== -1) {
            pushMatch(path, "function", {
              name: name || "(anonymous)",
              arity: child.length || 0,
              context: index === -1 ? "" : clip(source.slice(Math.max(0, index - 80), index + term.length + 80).replace(/\s+/g, " "), 240),
            });
            matched = true;
          }
        }

        if (child && (typeof child === "object" || typeof child === "function")) {
          var type = typeOf(child);
          if (type === "dom" || type === "promise") continue;
          if (item.depth < searchDepth) {
            queue.push({ value: child, path: path, depth: item.depth + 1 });
          }
        }
      }
    }

    // Factory source search: Webpack factories hold the code of modules that
    // have not been required yet, which is where WAWeb*Action and friends live.
    var factoryStats = { scanned: 0, chars: 0 };
    if (req.scanFactories !== false && webpack.req && webpack.req.m) {
      var ids = ownKeys(webpack.req.m);
      for (var j = 0; j < ids.length; j++) {
        if (Date.now() - started > budgetMs || factoryStats.chars > maxSourceChars) {
          truncated = true;
          break;
        }
        var id = ids[j];
        var factory = read(webpack.req.m, id);
        if (typeof factory !== "function") continue;
        var factorySource = fnSource(factory, false);
        factoryStats.scanned++;
        factoryStats.chars += factorySource.length;
        var found = factorySource.toLowerCase().indexOf(term);
        if (found !== -1) {
          pushMatch("webpack.m[" + (/^\d+$/.test(id) ? id : JSON.stringify(id)) + "]", "module-source", {
            context: clip(factorySource.slice(Math.max(0, found - 80), found + term.length + 80).replace(/\s+/g, " "), 260),
          });
        }
      }
    }

    // Comet/Metro module names: the module name is usually the best description
    // of the code (WAWebSendStatusMsgAction), so a term hit there is a direct lead.
    var moduleStats = { registry: "none", names: 0, scannedScripts: 0, chars: 0, cached: false, error: "" };
    if (req.scanModules !== false) {
      var comet = findComet();
      if (comet.require) {
        moduleStats = scanModuleNames(term, Math.min(40, maxMatches));
        for (var q = 0; q < moduleStats.matches.length; q++) {
          var moduleName = moduleStats.matches[q];
          var exported = [];
          var matching = [];
          try {
            var moduleValue = comet.require(moduleName);
            if (moduleValue) {
              exported = ownKeys(moduleValue).slice(0, 40);
              for (var e = 0; e < exported.length; e++) {
                if (exported[e].toLowerCase().indexOf(term) !== -1) matching.push(exported[e]);
              }
            }
          } catch (error) {
            // a module that throws on require is still a useful name hit
          }
          pushMatch('require("' + moduleName + '")', "module", {
            exports: exported,
            matchingExports: matching,
          });
        }
        delete moduleStats.matches;
      } else {
        moduleStats.error = comet.error;
      }
    }

    return {
      matches: matches,
      webpack: {
        chunks: webpack.chunks,
        require: Boolean(webpack.req),
        modules: webpack.req && webpack.req.c ? ownKeys(webpack.req.c).length : 0,
        factories: factoryStats.scanned,
        factoryChars: factoryStats.chars,
        error: webpack.error,
      },
      modules: moduleStats,
    };
  }

  var out = {
    ok: false,
    op: String(req.op || "paths"),
    generatedAt: new Date().toISOString(),
  };

  try {
    if (out.op === "module") {
      var moduleName = String(req.name || req.path || "").trim();
      var comet = findComet();
      if (!moduleName) {
        out.error = "name required, e.g. \"WAWebSendStatusMsgAction\"";
      } else if (!comet.require) {
        out.error = "no require() on this page (not a Comet/Metro build)";
      } else {
        var moduleValue = comet.require(moduleName);
        if (moduleValue === undefined || moduleValue === null) {
          out.error = "require(" + JSON.stringify(moduleName) + ") returned " + String(moduleValue);
        } else {
          out.ok = true;
          out.name = moduleName;
          out.value = describe(moduleValue, clamp(req.depth || 2, 0, 8), { nodes: 0 });
        }
      }
    } else if (out.op === "dump" || out.op === "get") {
      var resolved = resolvePath(req.path);
      if (!resolved.ok) {
        out.error = resolved.error;
      } else {
        out.ok = true;
        out.path = resolved.label;
        out.value = describe(resolved.value, out.op === "get" ? 0 : maxDepth, { nodes: 0 });
      }
    } else if (out.op === "search") {
      var term = String(req.term || "").trim().toLowerCase();
      if (!term) {
        out.error = "type something to search for";
      } else {
        var found = search(term);
        out.ok = true;
        out.term = term;
        out.matches = found.matches;
        out.webpack = found.webpack;
        out.modules = found.modules;
        out.matchCount = found.matches.length;
      }
    } else {
      var storeInfo = null;
      try {
        var store = window.Store || null;
        if (store) {
          storeInfo = {
            found: true,
            keys: ownKeys(store).slice(0, 150),
            keyCount: ownKeys(store).length,
          };
          var status = read(store, "Status");
          if (status) storeInfo.statusKeys = ownKeys(status).slice(0, 80);
        } else {
          storeInfo = { found: false, keys: [] };
        }
      } catch (error) {
        storeInfo = { found: false, keys: [], error: describeError(error) };
      }
      var wb = findWebpack();
      var comet = findComet();
      var cachedNames = cachedModuleNames();
      var windowKeys = ownKeys(window);
      out.ok = true;
      out.window = {
        keyCount: windowKeys.length,
        interesting: windowKeys.filter(function (key) {
          return /store|whatsapp|^wa$|webpack|^app$/i.test(key);
        }),
      };
      out.store = storeInfo;
      out.webpack = {
        chunks: wb.chunks,
        require: Boolean(wb.req),
        modules: wb.req && wb.req.c ? ownKeys(wb.req.c).length : 0,
        error: wb.error,
      };
      out.comet = {
        require: Boolean(comet.require),
        moduleNames: cachedNames ? cachedNames.length : 0,
      };
      out.tip = storeInfo.found
        ? "Store found. Dump a path or search for a function name."
        : comet.require
          ? "No window.Store yet. Search for a WAWeb* name, or probe one by name with op \"module\"."
          : "No window.Store yet. Search for \"Store\" or a WAWeb* name to find the module.";
    }
  } catch (error) {
    out.ok = false;
    out.error = describeError(error);
  }

  out.scanned = scanned;
  out.truncated = truncated;
  out.elapsedMs = Date.now() - started;
  try {
    return JSON.stringify(out);
  } catch (error) {
    return JSON.stringify({ ok: false, op: out.op, error: "result was not serialisable: " + describeError(error) });
  }
}
)LUCYNJS"
