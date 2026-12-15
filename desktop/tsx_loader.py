"""Serves the React/TypeScript renderer without Node: TSX is compiled in-browser by Sucrase."""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = (
    Path(getattr(sys, "_MEIPASS"))
    if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS")
    else Path(__file__).resolve().parent.parent
)
SRC = ROOT / "src"

LOADER_JS = r"""
(function () {
  var KIND = window.__NOCTURNE_KIND__;
  var ENTRY = KIND === 'lyric' ? 'renderer/lyric/main.tsx' : 'renderer/main/main.tsx';
  var DRAG_TITLE = KIND === 'lyric' ? 'lyric' : 'main';

  function report(msg) {
    try { fetch('/api/log', { method: 'POST', body: String(msg) }); } catch (e) {}
    var el = document.getElementById('__err');
    if (!el) {
      el = document.createElement('pre');
      el.id = '__err';
      el.style.cssText = 'position:fixed;left:12px;right:12px;bottom:12px;max-height:50%;overflow:auto;z-index:99999;margin:0;padding:12px;background:rgba(20,0,0,.85);color:#f0b4b4;font:12px/1.5 Consolas,monospace;white-space:pre-wrap;border:1px solid #6a2a2a';
      document.body.appendChild(el);
    }
    el.textContent += msg + '\n';
  }
  window.addEventListener('error', function (e) { report('[error] ' + e.message + ' @' + (e.filename || '') + ':' + e.lineno); });
  window.addEventListener('unhandledrejection', function (e) { report('[rejection] ' + (e.reason && e.reason.stack || e.reason)); });

  var externals = {
    'react': window.React,
    'react-dom': window.ReactDOM,
    'react-dom/client': window.ReactDOM,
    'react/jsx-runtime': { jsx: window.React.createElement, jsxs: window.React.createElement, Fragment: window.React.Fragment },
    'lucide-react': window.LucideReact
  };

  var sources = {};   // path -> {kind, code}
  var deps = {};      // path -> {spec: resolvedPath}
  var cache = {};

  function norm(p) {
    var out = [];
    p.split('/').forEach(function (s) {
      if (!s || s === '.') return;
      if (s === '..') out.pop(); else out.push(s);
    });
    return out.join('/');
  }
  function dirname(p) { var i = p.lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i); }

  async function fetchFirst(base) {
    var cands = /\.(tsx?|css|jsx?)$/.test(base)
      ? [base]
      : [base + '.tsx', base + '.ts', base + '/index.tsx', base + '/index.ts', base + '.css'];
    for (var i = 0; i < cands.length; i++) {
      var r = await fetch('/src/' + cands[i]);
      if (r.ok) return { path: cands[i], text: await r.text() };
    }
    throw new Error('Cannot resolve module: ' + base);
  }

  async function load(path, text) {
    if (sources[path]) return;
    if (/\.css$/.test(path)) { sources[path] = { css: true, code: text }; return; }
    var transforms = /\.tsx$/.test(path) ? ['typescript', 'jsx', 'imports'] : ['typescript', 'imports'];
    var out;
    try {
      out = Sucrase.transform(text, { transforms: transforms, jsxRuntime: 'classic', production: true, filePath: path }).code;
    } catch (e) { throw new Error('Compile failed ' + path + ': ' + e.message); }
    sources[path] = { css: false, code: out };
    deps[path] = {};
    var re = /require\((['"])([^'"]+)\1\)/g, m, specs = [];
    while ((m = re.exec(out))) specs.push(m[2]);
    for (var i = 0; i < specs.length; i++) {
      var spec = specs[i];
      if (Object.prototype.hasOwnProperty.call(externals, spec)) continue;
      if (spec.charAt(0) !== '.') throw new Error('Unsupported bare import "' + spec + '" in ' + path);
      var res = await fetchFirst(norm(dirname(path) + '/' + spec));
      deps[path][spec] = res.path;
      await load(res.path, res.text);
    }
  }

  function run(path) {
    if (cache[path]) return cache[path].exports;
    var src = sources[path];
    var mod = { exports: {} };
    cache[path] = mod;
    if (src.css) {
      var st = document.createElement('style');
      st.setAttribute('data-src', path);
      st.textContent = src.code;
      document.head.appendChild(st);
      return mod.exports;
    }
    function req(spec) {
      if (Object.prototype.hasOwnProperty.call(externals, spec)) return externals[spec];
      return run(deps[path][spec]);
    }
    new Function('exports', 'require', 'module', 'React', src.code)(mod.exports, req, mod, window.React);
    return mod.exports;
  }

  // 8-direction frameless edge/corner resize for main window (corners lock aspect ratio by default)
  if (KIND === 'main') {
    var EDGE_MARGIN = 7;
    var CURSORS = { n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize', nw: 'nwse-resize', se: 'nwse-resize', ne: 'nesw-resize', sw: 'nesw-resize' };
    function hitEdge(x, y) {
      var w = window.innerWidth, h = window.innerHeight;
      var n = y <= EDGE_MARGIN, s = y >= h - EDGE_MARGIN, l = x <= EDGE_MARGIN, r = x >= w - EDGE_MARGIN;
      if (n && l) return 'nw';
      if (n && r) return 'ne';
      if (s && l) return 'sw';
      if (s && r) return 'se';
      if (n) return 'n';
      if (s) return 's';
      if (l) return 'w';
      if (r) return 'e';
      return '';
    }
    document.addEventListener('mousemove', function (e) {
      var edge = hitEdge(e.clientX, e.clientY);
      document.documentElement.style.cursor = edge ? CURSORS[edge] : '';
    }, true);
    document.addEventListener('mousedown', function (e) {
      if (e.button !== 0) return;
      var edge = hitEdge(e.clientX, e.clientY);
      if (!edge) return;
      var isCorner = edge.length === 2;
      fetch('/api/win/resize?edge=' + edge + '&aspect=' + (isCorner ? '1' : '0'), { method: 'POST' });
      e.preventDefault();
      e.stopImmediatePropagation();
    }, true);
  }

  // Native window dragging for elements styled with -webkit-app-region: drag
  document.addEventListener('mousedown', function (e) {
    if (e.button !== 0) return;
    if (e.detail > 1) return;
    if (e.target.closest && e.target.closest('input,button,a,select,textarea,label,[role=button],[contenteditable]')) return;
    var el = e.target;
    while (el && el.nodeType === 1) {
      var v = getComputedStyle(el).getPropertyValue('-webkit-app-region');
      if (v === 'no-drag') return;
      if (v === 'drag') { fetch('/api/win/drag?target=' + DRAG_TITLE, { method: 'POST' }); e.preventDefault(); return; }
      el = el.parentElement;
    }
  }, true);
  document.addEventListener('dblclick', function (e) {
    if (KIND !== 'main') return;
    if (e.target.closest && e.target.closest('input,button,a,select,textarea,label,[role=button]')) return;
    var el = e.target;
    while (el && el.nodeType === 1) {
      var v = getComputedStyle(el).getPropertyValue('-webkit-app-region');
      if (v === 'no-drag') return;
      if (v === 'drag') { window.nocturne.windowControl('maximize'); return; }
      el = el.parentElement;
    }
  }, true);

  (async function () {
    try {
      var entry = await fetchFirst(ENTRY);
      await load(entry.path, entry.text);
      run(entry.path);
    } catch (e) { report(e && e.stack || e); }
  })();
})();
"""


def render_page(kind: str) -> str:
    kind = "lyric" if kind == "lyric" else "main"
    bg = "transparent" if kind == "lyric" else "#07080b"
    return f"""<!doctype html>
<html lang="zh-CN" style="background:{bg}">
<head>
<meta charset="UTF-8">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>NOCTURNE</title>
<style>html,body,#root{{margin:0;padding:0;width:100%;height:100%;background:{bg};overflow:hidden}}</style>
</head>
<body style="background:{bg}">
<div id="root"></div>
<script src="/vendor/react.production.min.js"></script>
<script src="/vendor/react-dom.production.min.js"></script>
<script>window.react = window.React;</script>
<script src="/vendor/lucide-react.min.js"></script>
<script src="/vendor/sucrase.min.js"></script>
<script src="/bridge.js"></script>
<script>window.__NOCTURNE_KIND__ = "{kind}";</script>
<script>{LOADER_JS}</script>
</body>
</html>
"""


def read_source(rel: str) -> str | None:
    """Return text of a file under src/, or None if missing / outside src/."""
    try:
        target = (SRC / rel).resolve()
        target.relative_to(SRC.resolve())
    except (ValueError, OSError):
        return None
    if not target.is_file():
        return None
    return target.read_text(encoding="utf-8")
