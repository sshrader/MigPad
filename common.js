// Small helpers shared by every MigPad page: DOM builder, formatting, the progress log and the header wallet button.
(function () {
  'use strict';
  var MP = (window.MP = {});

  // h('div', {class: 'x', text: 'hi'}, [child, 'text']) builds nodes with textContent only, so page data can never become markup.
  MP.h = function (tag, attrs, kids) {
    var e = document.createElement(tag);
    for (var k in attrs || {}) {
      if (k === 'text') e.textContent = attrs[k];
      else if (k === 'class') e.className = attrs[k];
      else e.setAttribute(k, attrs[k]);
    }
    (kids || []).forEach(function (c) { if (c != null && c !== false) e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return e;
  };
  var h = MP.h;
  MP.ls = function (k, v) {
    try { if (v === undefined) return localStorage.getItem(k); if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) { return null; }
    return null;
  };
  MP.api = function (path, opt) {
    return fetch(path, opt).then(function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || 'Request failed'); return j; }); });
  };
  MP.state = null;
  fetch('/api/state').then(function (r) { return r.json(); }).then(function (j) { MP.state = j; }, function () {});
  // The server can set the mainnet priority fee (PRIORITY_MICROLAMPORTS). Until it answers, the launcher's built-in default applies.
  MP.lib = function () {
    var l = window.MigLaunch;
    if (l && MP.state && !MP.prioSet) { MP.prioSet = true; if (MP.state.priority != null) l.setPriority(MP.state.priority); }
    return l;
  };
  MP.short = function (a) { return a.slice(0, 4) + '…' + a.slice(-4); };
  MP.ago = function (t) {
    var s = (Date.now() - t) / 1000;
    if (s < 60) return 'just now'; if (s < 3600) return Math.floor(s / 60) + 'm ago'; if (s < 86400) return Math.floor(s / 3600) + 'h ago';
    return Math.floor(s / 86400) + 'd ago';
  };
  MP.fx = function (n, d) { return n == null ? '–' : Number(n).toLocaleString('en-US', { maximumFractionDigits: d == null ? 2 : d }); };
  MP.explorer = function (cluster, path) { return 'https://explorer.solana.com/' + path + (cluster === 'devnet' ? '?cluster=devnet' : ''); };
  MP.isAddr = function (a) { return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a); };
  MP.copy = function (text, btn) {
    var done = function () { var o = btn.textContent; btn.textContent = 'Copied'; setTimeout(function () { btn.textContent = o; }, 1200); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, function () {}); else done();
  };
  MP.toast = function (m) { var t = h('div', { class: 'toast', role: 'status', text: m }); document.body.appendChild(t); setTimeout(function () { t.remove(); }, 4500); };

  // The progress log. logStep(box)(label) adds a running row and returns done(state, detail, href).
  MP.logStep = function (box) {
    return function (label) {
      var row = h('div', { class: 'run' }, [h('span', { class: 's', text: '…' }), h('span', { text: label })]);
      box.appendChild(row);
      return function (state, detail, href) {
        row.className = state === 'ok' ? 'ok' : state === 'warn' ? 'warn' : 'err';
        row.firstChild.textContent = state === 'ok' ? '✓' : state === 'warn' ? '!' : '✕';
        var sp = row.lastChild; sp.textContent = label;
        if (detail) {
          sp.appendChild(document.createTextNode(' — '));
          if (href) sp.appendChild(h('a', { href: href, target: '_blank', rel: 'noopener', text: detail })); else sp.appendChild(document.createTextNode(detail));
        }
      };
    };
  };

  // One wallet connection per page, driven by the button in the header. MP.wallet is { address, provider } or null.
  MP.wallet = null;
  MP.provider = function () { return (window.phantom && window.phantom.solana) || window.solana; };
  MP.initWallet = function (opts) {
    opts = opts || {};
    var btn = document.getElementById('wbtn'), menu = document.getElementById('wmenu');
    if (!btn || !menu) return;
    var cluster = function () { return (opts.cluster && opts.cluster()) || 'devnet'; };
    function ui() { btn.textContent = MP.wallet ? MP.short(MP.wallet.address) : 'Connect wallet'; btn.className = 'btn sm wbtn' + (MP.wallet ? ' on' : ''); }
    function close() { menu.hidden = true; btn.setAttribute('aria-expanded', 'false'); }
    function changed() { close(); ui(); if (opts.onChange) opts.onChange(); }
    function connect(silent) {
      var p = MP.provider();
      if (!p) { if (!silent) MP.toast('No Solana wallet found in this browser. Install Phantom, or use a burner.'); return Promise.resolve(); }
      return p.connect(silent ? { onlyIfTrusted: true } : undefined).then(function (r) { MP.wallet = { address: r.publicKey.toString(), provider: p }; changed(); },
        function (e) { if (!silent) MP.toast((e && e.message) || 'Connection cancelled.'); });
    }
    function disconnect() { var p = MP.provider(); MP.wallet = null; try { if (p && p.disconnect) p.disconnect(); } catch (e) { /* ignore */ } changed(); }
    function open() {
      if (!MP.wallet) return;
      menu.textContent = '';
      var a = MP.wallet.address;
      menu.appendChild(h('div', { class: 'wm-addr' }, [h('small', { text: 'Connected wallet' }), h('code', { text: a }), h('span', { class: 'muted small', id: 'wbal', text: 'Reading balance…' })]));
      var item = function (label, fn) { var b = h('button', { type: 'button', role: 'menuitem', text: label }); b.onclick = function () { close(); fn(); }; menu.appendChild(b); };
      item('Copy address', function () { if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(a).then(function () { MP.toast('Address copied.'); }, function () { MP.toast(a); }); else MP.toast(a); });
      item('Change wallet', function () { var p = MP.provider(); try { if (p && p.disconnect) p.disconnect(); } catch (e) { /* ignore */ } MP.wallet = null; changed(); setTimeout(function () { connect(false); }, 250); });
      item('Disconnect', disconnect);
      menu.hidden = false; btn.setAttribute('aria-expanded', 'true');
      if (MP.lib()) MP.lib().balanceOf(cluster(), a).then(function (b) { var e = document.getElementById('wbal'); if (e) e.textContent = b.toFixed(4) + ' SOL'; }, function () { var e = document.getElementById('wbal'); if (e) e.textContent = ''; });
    }
    btn.onclick = function (e) { e.stopPropagation(); if (!MP.wallet) return connect(false); menu.hidden ? open() : close(); };
    document.addEventListener('click', function (e) { if (!e.target.closest || !e.target.closest('.wallet')) close(); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') close(); });
    ui();
    var tries = 0;
    (function hook() {
      var p = MP.provider();
      if (!p) { if (tries++ < 6) setTimeout(hook, 400); return; }
      connect(true);
      if (p.on) {
        p.on('disconnect', function () { MP.wallet = null; changed(); });
        p.on('accountChanged', function (pk) { MP.wallet = pk ? { address: pk.toString(), provider: p } : null; changed(); });
      }
    })();
  };
})();
