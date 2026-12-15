/*
 * smash-boot.js -- Smash 64 PC port (WebAssembly) loader for Khan Academy.
 *
 * The KA page opens an about:blank window and loads this file from jsDelivr.
 * It then:
 *   1. asks the player for THEIR OWN Smash 64 ROM (US v1.0 or Europe,
 *      .z64/.v64/.n64). The ROM never leaves their computer.
 *   2. the first time only: runs the port's own asset extractor (Torch) on
 *      that ROM, in a background worker when the page allows one.
 *   3. keeps the extracted assets in this browser (IndexedDB), so next time
 *      it starts straight away.
 *   4. loads the engine and starts the game. Saves go to IndexedDB too.
 *
 * Khan Academy blocks fetch() but allows <script src> from cdn.jsdelivr.net,
 * so every binary arrives inside a .js file as zlib + Base64. pack.py makes
 * those files:
 *   smash-wasm.js    engine .wasm           smash-engine.js   engine glue
 *   smash-torch.js   extractor + recipes    smash-files.js    fonts, shaders
 *
 * Engine: Kasisondr/ssb-webport, a browser build of JRickey/BattleShip.
 *
 * Optional settings (set before this script loads):
 *   window.SMASH_BASE  = folder URL holding these files
 *   window.SMASH_TITLE = title shown on the start screen
 */
(function () {
  "use strict";

  var BASE = window.SMASH_BASE ||
    (document.currentScript ? document.currentScript.src.replace(/[^\/]*$/, "") : "./");
  if (!/\/$/.test(BASE)) BASE += "/";
  var TITLE = window.SMASH_TITLE || "Smash 64";
  var SAVE_PATH = "/ssb64_save.bin";
  var ROMS = {
    e2929e10fccc0aa84e5776227e798abc07cedabf: { code: "NALE", region: "us", label: "US v1.0" },
    "6ee8a41fef66280ce3e3f0984d00b96079442fb9": { code: "NALP", region: "eu", label: "Europe" }
  };
  var EXPECTED_LOG_LINES = 6600;       // the extractor logs about this much

  // ------------------------------------------------------------------ page
  document.title = TITLE;
  var style = document.createElement("style");
  style.textContent = [
    "html,body{margin:0;height:100%;background:#000;color:#dde;font-family:system-ui,sans-serif;overflow:hidden}",
    "#sm-wrap{position:absolute;inset:0;display:flex;align-items:center;justify-content:center}",
    /* SDL reads the canvas's CSS size, so it needs a real 4:3 box. */
    "#canvas{display:block;width:min(100vw,133.333vh);height:min(75vw,100vh);background:#000;outline:none}",
    "#sm-menu{position:absolute;inset:0;display:flex;overflow:auto;background:radial-gradient(circle at 50% 35%,#1c2745,#06080f 70%);text-align:center}",
    "#sm-menu .box{max-width:600px;padding:20px;margin:auto}",
    "#sm-menu h1{margin:0 0 .3em;font-size:min(10vw,64px);letter-spacing:.04em;color:#ffb14a}",
    "#sm-status{min-height:1.4em;margin:.8em 0;color:#b4bedb;font-size:15px}",
    "#sm-play{font-size:22px;padding:.45em 1.8em;border:0;border-radius:10px;font-weight:700;background:#ffb14a;color:#111;cursor:pointer}",
    "#sm-play:disabled{background:#4a5063;color:#a3a9ba;cursor:default}",
    "#sm-pick{display:inline-block;margin:.6em 0;padding:.5em 1em;border:1px dashed #ffb14a;border-radius:8px;cursor:pointer;color:#ffb14a;font-size:15px}",
    "#sm-pick input{position:absolute;opacity:0;width:1px;height:1px}",
    "#sm-pick:focus-within{outline:2px solid #fff}",
    "#sm-opts{margin:1em 0;font-size:14px;line-height:2}",
    "#sm-opts select{font:inherit;background:#151b2e;color:#dde;border:1px solid #4a5063;border-radius:5px;padding:2px 6px}",
    "#sm-menu .small{font-size:13px;color:#98a2bd;margin-top:1.2em;line-height:1.9}",
    "#sm-menu kbd{background:#1b2236;border:1px solid #465;border-color:#465070;border-radius:4px;padding:1px 5px;font-size:11px}",
    "#sm-err{display:none;position:absolute;left:0;right:0;bottom:0;max-height:40%;overflow:auto;margin:0;padding:10px;",
    "  background:rgba(60,0,0,.92);color:#fcc;font:12px/1.4 ui-monospace,monospace;white-space:pre-wrap}"
  ].join("\n");
  document.head.appendChild(style);

  document.body.innerHTML =
    '<div id="sm-wrap"><canvas id="canvas" tabindex="0"></canvas></div>' +
    '<div id="sm-menu"><div class="box"><h1></h1>' +
    '<label id="sm-pick"><span>Choose your Smash 64 ROM (.z64)</span><input type="file" id="sm-rom" accept=".z64,.v64,.n64,.rom,.bin"></label>' +
    '<div id="sm-status" role="status">Loading…</div>' +
    '<button id="sm-play" disabled>&#9654; Play</button>' +
    '<div id="sm-opts"><label>Picture <select id="sm-size">' +
    '<option value="640x480">640 × 480 (fastest)</option><option value="960x720" selected>960 × 720</option>' +
    '<option value="1440x1080">1440 × 1080</option></select></label><br>' +
    '<label><input type="checkbox" id="sm-split"> Keyboard and controller are two different players</label></div>' +
    '<div class="small">Your ROM stays on this computer and is never uploaded. You only pick it once.<br>' +
    '<kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd> or arrows move &nbsp; <kbd>Space</kbd> jump &nbsp; ' +
    '<kbd>J</kbd> attack / select &nbsp; <kbd>K</kbd> special / back<br>' +
    '<kbd>Shift</kbd> shield &nbsp; <kbd>E</kbd> grab &nbsp; <kbd>I</kbd> taunt &nbsp; ' +
    '<kbd>Alt</kbd> walk slowly &nbsp; <kbd>Enter</kbd> start / pause<br>' +
    'Plug in up to four controllers to play with friends.</div>' +
    '</div></div><pre id="sm-err"></pre>';
  document.querySelector("#sm-menu h1").textContent = TITLE;

  function $(id) { return document.getElementById(id); }
  function setStatus(t) { $("sm-status").textContent = t; }
  function message(e) { return String(e && (e.message || e)); }
  function showError(t) {
    var e = $("sm-err");
    e.style.display = "block";
    if (e.textContent.length < 6000) e.textContent += t + "\n";
    console.error(t);
  }
  window.addEventListener("error", function (e) {
    if (e.error || e.message) showError("Error: " + (e.error && e.error.stack || e.message));
  });
  window.addEventListener("unhandledrejection", function (e) {
    showError("Error: " + (e.reason && e.reason.stack || e.reason));
  });

  var scripts = {};
  function loadScript(name) {
    if (!scripts[name]) scripts[name] = new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = BASE + name;
      s.onload = resolve;
      s.onerror = function () { scripts[name] = null; s.remove(); reject(new Error("could not load " + s.src)); };
      document.body.appendChild(s);
    });
    return scripts[name];
  }
  function b64ToBytes(b64) {
    var bin = atob(b64), n = bin.length, out = new Uint8Array(n);
    for (var i = 0; i < n; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function unpack(b64) {                         // Base64 + zlib -> bytes
    var ds = new DecompressionStream("deflate");
    var w = ds.writable.getWriter();
    w.write(b64ToBytes(b64)); w.close();
    return new Response(ds.readable).arrayBuffer().then(function (b) { return new Uint8Array(b); });
  }
  async function unpackTree(b64) {               // {path: Base64} as zlib JSON
    var tree = JSON.parse(new TextDecoder().decode(await unpack(b64))), out = {};
    for (var p in tree) out[p] = b64ToBytes(tree[p]);
    return out;
  }

  // ------------------------------------------------------------- IndexedDB
  // Optional: if storage is blocked the game still works, but the player
  // has to pick the ROM every time.
  var dbp = new Promise(function (resolve) {
    try {
      var r = indexedDB.open("smash64-web", 1);
      r.onupgradeneeded = function () { r.result.createObjectStore("kv"); };
      r.onsuccess = function () { resolve(r.result); };
      r.onerror = function () { resolve(null); };
    } catch (e) { resolve(null); }
  });
  async function idb(mode, act) {
    var db = await dbp;
    if (!db) return null;
    return new Promise(function (resolve) {
      try {
        var tx = db.transaction("kv", mode), q = act(tx.objectStore("kv"));
        tx.oncomplete = function () { resolve(mode === "readonly" ? q.result || null : true); };
        tx.onerror = tx.onabort = function () { resolve(null); };
      } catch (e) { resolve(null); }
    });
  }
  function idbGet(key) { return idb("readonly", function (s) { return s.get(key); }); }
  function idbPut(key, value) { return idb("readwrite", function (s) { return s.put(value, key); }); }

  // ------------------------------------------------------------------- ROM
  function toZ64(u8) {
    var magic = (u8[0] << 24 | u8[1] << 16 | u8[2] << 8 | u8[3]) >>> 0, i, out;
    if (magic === 0x80371240) return u8;
    out = new Uint8Array(u8.length);
    if (magic === 0x37804012) {
      for (i = 0; i + 1 < u8.length; i += 2) { out[i] = u8[i + 1]; out[i + 1] = u8[i]; }
      return out;
    }
    if (magic === 0x40123780) {
      for (i = 0; i + 3 < u8.length; i += 4) {
        out[i] = u8[i + 3]; out[i + 1] = u8[i + 2]; out[i + 2] = u8[i + 1]; out[i + 3] = u8[i];
      }
      return out;
    }
    return null;
  }
  async function identify(rom) {
    if (window.crypto && crypto.subtle) {
      var d = new Uint8Array(await crypto.subtle.digest("SHA-1", rom)), hex = "";
      for (var i = 0; i < d.length; i++) hex += (d[i] + 256).toString(16).slice(1);
      return ROMS[hex] || null;
    }
    var code = String.fromCharCode(rom[0x3b], rom[0x3c], rom[0x3d], rom[0x3e]);
    for (var k in ROMS) if (ROMS[k].code === code && rom[0x3f] === 0) return ROMS[k];
    return null;
  }

  // ------------------------------------------------------------- extraction
  // Self-contained: its source text is also what the worker runs.
  async function extract(createTorch, job, onLine) {
    var M = await createTorch({
      wasmBinary: job.wasm,
      locateFile: function (p) { return p; },
      print: onLine, printErr: onLine
    });
    var FS = M.FS;
    FS.mkdirTree("/src"); FS.mkdirTree("/out");
    for (var p in job.recipe) {
      var t = "/src/" + p;
      FS.mkdirTree(t.slice(0, t.lastIndexOf("/")));
      FS.writeFile(t, job.recipe[p]);
    }
    var withRom = function (fn, types, rest) {
      var ptr = M._malloc(job.rom.length);
      M.HEAPU8.set(job.rom, ptr);
      try {
        return M.ccall(fn, "number", ["number", "number"].concat(types), [ptr, job.rom.length].concat(rest));
      } catch (e) {
        throw typeof e === "number" && M.getExceptionMessage ? new Error(M.getExceptionMessage(e).join(": ")) : e;
      } finally { M._free(ptr); }
    };
    var rc = withRom("torch_extract_o2r", ["string", "string"], ["/src", "/out"]);
    if (rc !== 0 || !FS.analyzePath("/out/BattleShip.o2r").exists) throw new Error("The extractor could not read this ROM (code " + rc + ").");
    var files = { "/BattleShip.o2r": FS.readFile("/out/BattleShip.o2r").slice() };
    try {                                        // extra menu art; optional
      if (withRom("torch_derive_stage_assets", ["string"], ["/out"]) > 0) {
        FS.readdir("/out/assets/css_icons").forEach(function (n) {
          if (/\.png$/.test(n)) files["/assets/css_icons/" + n] = FS.readFile("/out/assets/css_icons/" + n).slice();
        });
      }
    } catch (e) { onLine("stage art skipped: " + e); }
    return files;
  }

  function extractInWorker(job, onLine) {
    return new Promise(function (resolve, reject) {
      var src = "var createTorch=" + window.SMASH_TORCH.create.toString() + ";\n" +
        "var extract=" + extract.toString() + ";\n" +
        "postMessage({up:1});onmessage=function(e){var n=0,last=0;" +
        "extract(createTorch,e.data,function(t){n++;var now=Date.now();if(now-last>100){last=now;postMessage({n:n,t:String(t)});}})" +
        ".then(function(f){postMessage({files:f});},function(x){postMessage({err:String(x&&x.message||x)});});};";
      var url = URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
      var w, up = false, timer;
      var end = function (fn, v) {
        clearTimeout(timer);
        if (w) w.terminate();
        URL.revokeObjectURL(url);
        fn(v);
      };
      var blocked = function () { var e = new Error("workers are blocked here"); e.blocked = true; end(reject, e); };
      try { w = new Worker(url); } catch (e) { blocked(); return; }
      timer = setTimeout(function () { if (!up) blocked(); }, 8000);
      w.onerror = function (e) {
        if (e.preventDefault) e.preventDefault();
        if (!up) blocked(); else end(reject, new Error(e.message || "the extractor crashed"));
      };
      w.onmessage = function (e) {
        var d = e.data;
        if (d.up) { up = true; clearTimeout(timer); w.postMessage(job); }
        else if (d.files) end(resolve, d.files);
        else if (d.err) end(reject, new Error(d.err));
        else onLine(d.n, d.t);
      };
    });
  }

  async function buildAssets(rom, region) {
    setStatus("Getting the asset extractor…");
    await loadScript("smash-torch.js");
    var T = window.SMASH_TORCH;
    var job = { rom: rom, wasm: await unpack(T.wasm), recipe: await unpackTree(T.recipe) };
    var lastLine = "";
    try {
      return await extractInWorker(job, function (n, t) {
        lastLine = t;
        setStatus("Reading your ROM (first time only)… " + Math.min(99, Math.round(n / EXPECTED_LOG_LINES * 100)) + "%");
      });
    } catch (e) {
      if (!e.blocked) { console.warn("last extractor line:", lastLine); throw e; }
    }
    setStatus("Reading your ROM (first time only). The page will freeze for a few seconds…");
    await new Promise(function (r) { setTimeout(r, 100); });
    return extract(T.create, job, function (t) { lastLine = t; });
  }

  // ------------------------------------------------------------------ input
  // The engine calls readPorts() every game tick and reads four rows of
  // {device, buttons, stick x, stick y}.
  var BTN = { A: 0x8000, B: 0x4000, Z: 0x2000, START: 0x1000, DU: 0x800, DD: 0x400, DL: 0x200, DR: 0x100,
    L: 0x20, R: 0x10, CU: 8, CD: 4, CL: 2, CR: 1 };
  var KEYS = { KeyJ: BTN.A, KeyK: BTN.B, ShiftLeft: BTN.Z, ShiftRight: BTN.Z, KeyE: BTN.R, KeyI: BTN.L,
    Space: BTN.CU, Enter: BTN.START, NumpadEnter: BTN.START,
    KeyT: BTN.DU, KeyG: BTN.DD, KeyF: BTN.DL, KeyH: BTN.DR };
  var MOVES = { KeyW: [0, 1], ArrowUp: [0, 1], KeyS: [0, -1], ArrowDown: [0, -1],
    KeyA: [-1, 0], ArrowLeft: [-1, 0], KeyD: [1, 0], ArrowRight: [1, 0] };
  // Standard gamepad: A, B, X/Y jump, LB taunt, RB grab, triggers shield.
  var PAD = [BTN.A, BTN.B, BTN.CU, BTN.CU, BTN.L, BTN.R, BTN.Z, BTN.Z, 0, BTN.START, 0, 0, BTN.DU, BTN.DD, BTN.DL, BTN.DR];
  var STICK = 80, held = {}, playing = false, split = false;

  function onKey(e) {
    if (!playing || e.ctrlKey || e.metaKey) return;
    var known = KEYS[e.code] || MOVES[e.code] || /^Alt/.test(e.code);
    if (e.type === "keydown") { if (known) held[e.code] = true; } else delete held[e.code];
    if (known) e.preventDefault();
  }
  function letGo() { held = {}; }
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("keyup", function (e) { delete held[e.code]; onKey(e); }, true);
  window.addEventListener("blur", letGo);
  document.addEventListener("visibilitychange", letGo);

  function readKeyboard() {
    var b = 0, x = 0, y = 0;
    for (var k in held) {
      if (KEYS[k]) b |= KEYS[k];
      if (MOVES[k]) { x += MOVES[k][0]; y += MOVES[k][1]; }
    }
    x = Math.sign(x); y = Math.sign(y);
    var m = STICK * (held.AltLeft || held.AltRight ? 0.42 : 1) / (x && y ? Math.SQRT2 : 1);
    return { b: b, x: Math.round(x * m), y: Math.round(y * m) };
  }
  function readPad(g) {
    var b = 0, i, btn;
    for (i = 0; i < g.buttons.length && i < PAD.length; i++) {
      btn = g.buttons[i];
      if (btn.pressed || btn.value > 0.5) b |= PAD[i];
    }
    var cx = g.axes[2] || 0, cy = g.axes[3] || 0;
    if (g.mapping === "standard") {
      if (cy < -0.5) b |= BTN.CU; if (cy > 0.5) b |= BTN.CD;
      if (cx < -0.5) b |= BTN.CL; if (cx > 0.5) b |= BTN.CR;
    }
    var x = g.axes[0] || 0, y = g.axes[1] || 0, len = Math.hypot(x, y), s = 0;
    if (len > 0.15) s = Math.min(1, (len - 0.15) / 0.85) / len * STICK;
    return { b: b, x: Math.round(x * s), y: Math.round(-y * s) };
  }
  var slots = [];                    // gamepad index per pad player, kept for the session
  function readPorts(ptr) {
    var pads = navigator.getGamepads ? navigator.getGamepads() : [], i, g;
    for (i = 0; i < pads.length; i++) {
      if (pads[i] && pads[i].connected && slots.indexOf(i) < 0 && slots.length < 4) slots.push(i);
    }
    var kb = readKeyboard(), rows = [{ kind: 2, b: kb.b, x: kb.x, y: kb.y }];
    for (i = 0; i < slots.length; i++) {
      g = pads[slots[i]];
      var p = g && g.connected ? readPad(g) : null;
      if (i === 0 && !split) {       // player 1 can use either one
        if (p) rows[0] = { kind: 3, b: p.b | kb.b, x: p.x || p.y ? p.x : kb.x, y: p.x || p.y ? p.y : kb.y };
      } else rows.push(p ? { kind: 3, b: p.b, x: p.x, y: p.y } : null);
    }
    var H = window.HEAP32, o = ptr >> 2;
    for (i = 0; i < 4; i++) {
      var r = rows[i];
      H[o + i * 4] = r ? r.kind : 1;               // 1 = nothing plugged in
      H[o + i * 4 + 1] = r ? r.b : 0;
      H[o + i * 4 + 2] = r ? r.x : 0;
      H[o + i * 4 + 3] = r ? r.y : 0;
    }
  }

  // ---------------------------------------------------------------- engine
  var enginePromise = null;
  function startEngine() {
    if (!enginePromise) enginePromise = loadScript("smash-wasm.js").then(function () {
      var z = window.SMASH_WASM_Z;
      window.SMASH_WASM_Z = null;
      return Promise.all([unpack(z), loadScript("smash-files.js").then(function () { return unpackTree(window.SMASH_FILES); })]);
    }).then(function (got) {
      return new Promise(function (resolve, reject) {
        window.Module = {
          canvas: $("canvas"),
          wasmBinary: got[0],                      // no fetch() needed
          locateFile: function (p) { return BASE + p; },
          print: function (t) { console.log(t); },
          printErr: function (t) { console.warn(t); },
          readPorts: readPorts,
          onRuntimeInitialized: function () { resolve(got[1]); },
          onAbort: function (w) {
            var e = new Error("engine aborted: " + w);
            reject(e);
            showError(e.message);
          },
          preRun: [function () {
            window.ENV.SSB64_SAVE_PATH = SAVE_PATH;
            window.ENV.SSB64_VS_INTRO = "0";
          }]
        };
        loadScript("smash-engine.js").catch(reject);
      });
    });
    return enginePromise;
  }
  function writeFiles(files) {
    for (var p in files) {
      window.FS.mkdirTree(p.slice(0, p.lastIndexOf("/")) || "/");
      window.FS.writeFile(p, files[p]);
    }
  }
  function watchSave(key) {
    var last = "";
    async function check() {
      var st;
      try { st = window.FS.stat(SAVE_PATH); } catch (e) { return; }
      var stamp = +st.mtime + ":" + st.size;
      if (stamp === last) return;
      last = stamp;
      await idbPut(key, window.FS.readFile(SAVE_PATH).slice());
    }
    setInterval(check, 2000);
    document.addEventListener("visibilitychange", check);
    window.addEventListener("pagehide", check);
  }

  // ------------------------------------------------------------------ flow
  var assets = null;                 // {v, region, label, files}

  async function prepare() {
    setStatus("Loading the game engine…");
    try {
      await startEngine();
    } catch (e) {
      showError(String(e && e.stack || e));
      setStatus("The game engine failed to load. Reload the page to try again.");
      return;
    }
    $("sm-pick").firstChild.textContent = "Use a different ROM";
    $("sm-play").disabled = false;
    setStatus("Ready! (" + assets.label + " ROM)");
  }

  $("sm-rom").addEventListener("change", async function () {
    var f = this.files && this.files[0], input = this;
    if (!f) return;
    this.value = "";
    if (/\.(zip|7z|rar)$/i.test(f.name)) { setStatus("Unzip the ROM first, then pick the .z64 file."); return; }
    $("sm-play").disabled = true;
    input.disabled = true;
    try {
      setStatus("Checking " + f.name + "…");
      var rom = toZ64(new Uint8Array(await f.arrayBuffer()));
      if (!rom) throw new Error("That file isn't an N64 ROM.");
      var info = await identify(rom);
      if (!info) throw new Error("That ROM isn't a match. This port needs an unmodified US v1.0 or European Smash 64 ROM.");
      var files = await buildAssets(rom, info.region);
      rom = null;
      assets = { v: window.SMASH_TORCH.version, region: info.region, label: info.label, files: files };
      setStatus("Saving in this browser…");
      await idbPut("assets", assets);
      await prepare();
    } catch (e) {
      console.error(e);
      setStatus(message(e));
      if (assets) $("sm-play").disabled = false;
    }
    input.disabled = false;
  });

  $("sm-play").addEventListener("click", async function () {
    this.disabled = true;
    split = $("sm-split").checked;
    setStatus("Starting…");
    try {
      writeFiles(await startEngine());
      writeFiles(assets.files);
      var key = "save:" + assets.region, save = await idbGet(key);
      if (save) window.FS.writeFile(SAVE_PATH, save);
      window.ENV.SSB64_RENDER_SIZE = $("sm-size").value;
      assets = null;
      $("sm-menu").style.display = "none";
      $("canvas").focus();
      playing = true;
      watchSave(key);
      var run = window.Module.callMain([]);
      if (run && run.catch) run.catch(function (e) { showError("The game crashed:\n" + (e && e.stack || e)); });
    } catch (e) {
      if (!(e && e.name === "ExitStatus")) showError("The game crashed:\n" + (e && e.stack || e));
    }
  });
  $("canvas").addEventListener("contextmenu", function (e) { e.preventDefault(); });
  $("canvas").addEventListener("pointerdown", function () { this.focus(); });

  // Set up earlier in this browser? Then go straight to Play.
  loadScript("smash-version.js").then(function () { return idbGet("assets"); }).then(function (saved) {
    if (saved && saved.v === window.SMASH_VERSION && saved.files) { assets = saved; return prepare(); }
    setStatus("Pick your ROM to begin.");
  }).catch(function (e) { showError(message(e)); setStatus("Some files are missing from the GitHub repo. Did pack.py finish?"); });
})();
