/*
 * Shared scene renderer. The editor and the OBS overlay both draw items with this
 * exact code, in the same stage-pixel coordinate space, so placement is 1:1.
 */
(function (global) {
  'use strict';

  const SYSTEM_FONTS = new Set([
    'arial', 'arial black', 'segoe ui', 'segoe ui black', 'verdana', 'tahoma', 'trebuchet ms', 'times new roman',
    'georgia', 'garamond', 'courier new', 'consolas', 'impact', 'comic sans ms', 'calibri', 'cambria',
    'candara', 'franklin gothic medium', 'lucida console', 'palatino linotype', 'system-ui', 'sans-serif',
    'serif', 'monospace', 'cursive', 'fantasy', 'helvetica', 'bahnschrift', 'sitka', 'ink free',
  ]);
  const requestedFonts = new Set();

  // Fonts that are not installed system fonts are loaded from Google Fonts (if they exist there).
  function ensureFont(name) {
    const key = String(name || '').trim();
    if (!key || SYSTEM_FONTS.has(key.toLowerCase()) || requestedFonts.has(key)) return;
    requestedFonts.add(key);
    const fam = encodeURIComponent(key).replace(/%20/g, '+');
    for (const suffix of ['', ':wght@700', ':wght@900', ':ital@1']) {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = `https://fonts.googleapis.com/css2?family=${fam}${suffix}&display=block`;
      document.head.appendChild(link);
    }
  }
  const fontStack = (name) => `"${String(name || 'Segoe UI').replace(/"/g, '')}", "Segoe UI", system-ui, sans-serif`;

  const escHtml = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // "{name} gifted {amount} subs!" with the values filled in; {name} is highlighted.
  function fillTemplate(tpl, vals) {
    return escHtml(tpl).replace(/\{(name|amount|reward|months|game|title|login)\}/g, (_, k) =>
      k === 'name' ? `<b class="sc-acc">${escHtml(vals.name)}</b>` : escHtml(vals[k] == null ? '' : vals[k]));
  }
  const NAME_COLORS = ['#ff7f50', '#9acd32', '#1e90ff', '#ff69b4', '#daa520', '#5f9ea0', '#00ff7f', '#b22222', '#d2691e', '#8a2be2'];
  const nameColor = (login) => NAME_COLORS[[...String(login)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 3) % NAME_COLORS.length];

  function rgba(hex, a) {
    const n = parseInt(String(hex || '#000000').slice(1), 16) || 0;
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
  }

  class SceneRenderer {
    constructor(root, opts = {}) {
      this.root = root;
      this.mode = opts.mode || 'overlay';
      this.els = new Map();
      this.audio = !!opts.audio;
      this.volumeScale = opts.volumeScale == null ? 1 : opts.volumeScale; // editor-only "Browser" volume
      this.chat = [];   // chat lines shared by all chat widgets
      this.broken = new Set();   // ids of images/videos that failed to load (Stream check)
      this.audioBlocked = false; // the browser refused to play sound (a normal browser tab, not OBS)
      this.onMediaState = null;
      root.classList.add('sc-root', `sc-${this.mode}`);
    }

    render(items) {
      const seen = new Set();
      items.forEach((it, i) => {
        seen.add(it.id);
        let rec = this.els.get(it.id);
        if (!rec || rec.type !== it.type || rec.kind !== it.widget) {
          if (rec) { if (rec.w) clearTimeout(rec.w.timer); rec.wrap.remove(); }
          rec = this.create(it);
          this.els.set(it.id, rec);
        }
        this.apply(rec, it, i);
      });
      for (const [id, rec] of this.els) {
        if (!seen.has(id)) {
          if (rec.type === 'video') { rec.inner.pause(); rec.inner.removeAttribute('src'); rec.inner.load(); }
          if (rec.w) clearTimeout(rec.w.timer);
          rec.wrap.remove();
          this.els.delete(id);
          this.markBroken(id, false);
        }
      }
    }

    create(it) {
      const wrap = document.createElement('div');
      wrap.className = 'sc-item';
      wrap.dataset.id = it.id;
      wrap.dataset.type = it.type;
      let inner;
      switch (it.type) {
        case 'image':
          inner = document.createElement('img');
          inner.draggable = false;
          inner.alt = '';
          inner.addEventListener('error', () => this.markBroken(it.id, true));
          inner.addEventListener('load', () => this.markBroken(it.id, false));
          break;
        case 'video':
          inner = document.createElement('video');
          inner.autoplay = true;
          inner.playsInline = true;
          inner.muted = true;
          inner.preload = 'auto';
          inner.addEventListener('error', () => this.markBroken(it.id, true));
          inner.addEventListener('loadeddata', () => this.markBroken(it.id, false));
          break;
        case 'web':
          inner = document.createElement('iframe');
          inner.setAttribute('allow', 'autoplay; encrypted-media');
          inner.setAttribute('scrolling', 'no');
          inner.setAttribute('referrerpolicy', 'no-referrer');
          break;
        default:
          inner = document.createElement('div');
      }
      inner.classList.add('sc-inner', `sc-${it.type}`);
      if (it.type === 'widget') inner.classList.add('sc-w-' + it.widget);
      wrap.appendChild(inner);
      // Never re-order DOM nodes afterwards (that would restart videos and reload iframes): z-index does layering.
      this.root.appendChild(wrap);
      return { type: it.type, kind: it.widget, wrap, inner, last: {}, w: it.type === 'widget' ? { queue: [], showing: null, timer: null, it } : null };
    }

    markBroken(id, broken) {
      if (broken === this.broken.has(id)) return;
      if (broken) this.broken.add(id); else this.broken.delete(id);
      if (this.onMediaState) this.onMediaState();
    }

    // Browsers hold back autoplay in hidden pages. Start any video that should be running but isn't.
    resume() {
      for (const rec of this.els.values()) {
        const v = rec.inner;
        if (rec.type === 'video' && rec.last.active && v.paused && !v.ended) this.playVideo(v);
      }
    }

    playVideo(v) {
      const p = v.play();
      if (p && p.catch) {
        p.catch(() => {
          // Browsers block unmuted autoplay; OBS does not. Fall back to muted so it still shows.
          if (!v.muted) {
            v.muted = true;
            v.play().catch(() => {});
            if (!this.audioBlocked) { this.audioBlocked = true; if (this.onMediaState) this.onMediaState(); }
          }
        });
      }
    }

    apply(rec, it, index) {
      const s = rec.wrap.style;
      const L = rec.last;
      s.left = it.x + 'px';
      s.top = it.y + 'px';
      s.width = it.w + 'px';
      s.height = it.h + 'px';
      s.transform = it.rotation ? `rotate(${it.rotation}deg)` : '';
      s.opacity = it.opacity;
      s.zIndex = index + 1;
      // Hidden items vanish from the stream, but stay on the editor canvas as faint ghosts so you can find them.
      if (this.mode === 'editor') rec.wrap.classList.toggle('sc-ghost', !it.visible);
      else s.display = it.visible ? '' : 'none';
      const inner = rec.inner;
      inner.style.transform = it.flipX || it.flipY ? `scale(${it.flipX ? -1 : 1},${it.flipY ? -1 : 1})` : '';

      switch (it.type) {
        case 'image': {
          if (L.src !== it.src) { inner.src = it.src; L.src = it.src; }
          inner.style.objectFit = it.fit || 'fill';
          s.borderRadius = it.radius ? it.radius + 'px' : '';
          s.overflow = it.radius ? 'hidden' : '';
          break;
        }
        case 'video': {
          const v = inner;
          // The editor stays silent unless "Editor audio" is switched on.
          const muted = this.mode === 'editor' && !this.audio ? true : !!it.muted;
          v.loop = !!it.loop;
          const vol = (it.volume == null ? 1 : it.volume) * (this.mode === 'editor' ? this.volumeScale : 1);
          v.volume = Math.min(1, Math.max(0, vol));
          if (v.muted !== muted) v.muted = muted;
          v.style.objectFit = it.fit || 'fill';
          s.borderRadius = it.radius ? it.radius + 'px' : '';
          s.overflow = it.radius ? 'hidden' : '';
          // A video runs when it's shown and not stopped. Stopping pauses it at the start;
          // starting again (or pressing Play, which changes playToken) plays it from the beginning.
          const active = it.visible && it.playing !== false;
          const token = it.playToken || 0;
          v.autoplay = active; // a stopped video must not start by itself when it loads
          if (L.src !== it.src) {
            v.src = it.src;
            L.src = it.src;
            if (active) this.playVideo(v);
          } else if (active && (L.active === false || L.token !== token)) {
            v.currentTime = 0;
            this.playVideo(v);
          } else if (!active && (L.active !== false || !v.paused)) {
            v.pause();
            if (v.readyState) v.currentTime = 0;
          } else if (active && v.paused && it.loop) {
            this.playVideo(v);
          }
          L.active = active;
          L.token = token;
          break;
        }
        case 'text': {
          const st = inner.style;
          if (L.text !== it.text) { inner.textContent = it.text; L.text = it.text; }
          ensureFont(it.fontFamily);
          st.fontFamily = fontStack(it.fontFamily);
          st.fontSize = it.fontSize + 'px';
          st.color = it.color;
          st.fontWeight = it.fontWeight;
          st.fontStyle = it.italic ? 'italic' : 'normal';
          st.textAlign = it.align;
          st.justifyContent = { top: 'flex-start', middle: 'center', bottom: 'flex-end' }[it.valign] || 'center';
          st.lineHeight = it.lineHeight;
          st.letterSpacing = it.letterSpacing + 'px';
          st.webkitTextStroke = it.strokeWidth ? `${it.strokeWidth * 2}px ${it.strokeColor}` : '';
          st.textShadow = it.shadow ? `0 ${Math.round(it.shadowBlur / 3)}px ${it.shadowBlur}px ${it.shadowColor}` : '';
          st.background = it.bgAlpha > 0 ? rgba(it.bgColor, it.bgAlpha) : 'transparent';
          st.padding = it.padding + 'px';
          st.borderRadius = it.radius + 'px';
          break;
        }
        case 'shape': {
          const st = inner.style;
          st.background = rgba(it.fill, it.fillAlpha);
          st.border = it.borderWidth ? `${it.borderWidth}px solid ${it.borderColor}` : '';
          st.borderRadius = it.shape === 'ellipse' ? '50%' : it.radius + 'px';
          break;
        }
        case 'widget': {
          const st = inner.style;
          ensureFont(it.fontFamily);
          st.setProperty('--w-font', fontStack(it.fontFamily));
          st.setProperty('--w-size', it.fontSize + 'px');
          st.setProperty('--w-color', it.color);
          st.setProperty('--w-accent', it.accent);
          st.setProperty('--w-bg', rgba(it.bgColor, it.bgAlpha));
          st.setProperty('--w-radius', it.radius + 'px');
          rec.w.it = it;
          this.drawWidget(rec);
          break;
        }
        case 'web': {
          if (L.url !== it.url || L.nonce !== it.nonce) {
            let src = it.url || 'about:blank';
            // Twitch clip player: it must be told which site embeds it. Silent in the editor, with sound in OBS.
            if (/^https:\/\/clips\.twitch\.tv\/embed\?/i.test(src)) {
              src += `&parent=${encodeURIComponent(location.hostname)}&autoplay=true&muted=${this.mode === 'editor' ? 'true' : 'false'}&preload=auto`;
            }
            inner.src = src;
            L.url = it.url;
            L.nonce = it.nonce;
          }
          rec.wrap.classList.toggle('sc-empty', !it.url);
          break;
        }
      }
    }
  }

  // ---------------------------------------------------------------- widgets
  Object.assign(SceneRenderer.prototype, {
    // Live data from the server: chat lines, alerts, shoutouts.
    feed(msg) {
      if (msg.widget === 'chat-history') { this.chat = (msg.lines || []).slice(-80); this.redrawChat(); return; }
      if (msg.widget === 'chat') {
        this.chat.push(msg.line);
        if (this.chat.length > 80) this.chat.splice(0, this.chat.length - 80);
        this.redrawChat();
        return;
      }
      if (msg.widget === 'clear') {
        this.chat = this.chat.filter((l) => !(msg.all || (msg.msgId && l.id === msg.msgId) || (msg.login && l.login === msg.login)));
        this.redrawChat();
        return;
      }
      for (const rec of this.els.values()) {
        if (rec.type !== 'widget') continue;
        const it = rec.w.it;
        if (msg.widget === 'alert' && it.widget === 'alerts') {
          const k = msg.alert.kind;
          if (!it['a' + k[0].toUpperCase() + k.slice(1)]) continue;
          rec.w.queue.push(msg.alert);
          if (rec.w.queue.length > 30) rec.w.queue.shift();
          if (!rec.w.showing) this.nextCard(rec);
        } else if (msg.widget === 'shoutout' && it.widget === 'shoutout' && (!msg.command || it.command === msg.command)) {
          rec.w.queue = [msg.card];
          clearTimeout(rec.w.timer);
          rec.w.showing = null;
          this.nextCard(rec);
        }
      }
    },
    redrawChat() {
      for (const rec of this.els.values()) if (rec.type === 'widget' && rec.kind === 'chat') this.drawWidget(rec);
    },
    // Alerts and shoutouts: one card at a time, each for the widget's duration.
    nextCard(rec) {
      const next = rec.w.queue.shift();
      rec.w.showing = next || null;
      rec.w.leaving = false;
      this.drawWidget(rec);
      if (!next) return;
      const ms = rec.w.it.duration * 1000;
      rec.w.timer = setTimeout(() => {
        rec.w.leaving = true;
        this.drawWidget(rec);
        rec.w.timer = setTimeout(() => this.nextCard(rec), 450);
      }, ms);
    },
    drawWidget(rec) {
      const it = rec.w.it, el = rec.inner, editor = this.mode === 'editor';
      const sig = JSON.stringify([it, rec.w.showing, rec.w.leaving, it.widget === 'chat' ? this.chat.length && this.chat[this.chat.length - 1].id + this.chat.length : 0]);
      if (rec.w.sig === sig) return;
      rec.w.sig = sig;
      if (it.widget === 'chat') {
        const hidden = new Set(String(it.hideUsers || '').toLowerCase().split(/[\s,]+/).filter(Boolean));
        const now = Date.now();
        let lines = this.chat.filter((l) => !hidden.has(l.login) && !(it.hideCommands && /^!/.test((l.parts[0] && l.parts[0].t) || '')));
        if (it.fadeAfter > 0 && !editor) lines = lines.filter((l) => l.at + it.fadeAfter * 1000 > now || l.test);
        lines = lines.slice(-it.maxLines);
        if (!lines.length && editor) {
          el.innerHTML = '<div class="sc-ph">Chat messages appear here</div>';
          return;
        }
        el.innerHTML = lines.map((l) => {
          const body = l.parts.map((p) => (p.e ? (it.showEmotes ? `<img class="sc-emote" src="${escHtml(p.e)}" alt="${escHtml(p.c)}">` : escHtml(p.c)) : escHtml(p.t))).join('');
          const fade = it.fadeAfter > 0 && !editor ? ` style="animation-delay:${Math.max(0, (l.at + it.fadeAfter * 1000 - now) / 1000).toFixed(2)}s"` : '';
          return `<div class="sc-line${fade ? ' sc-fading' : ''}"${fade}><span class="sc-name" style="color:${escHtml(l.color || nameColor(l.login))}">${escHtml(l.name)}</span>${l.action ? ' ' : '<span class="sc-colon">:</span> '}<span class="sc-msg${l.action ? ' sc-action' : ''}">${body}</span></div>`;
        }).join('');
        return;
      }
      if (it.widget === 'goal') {
        const pct = Math.max(0, Math.min(1, it.current / Math.max(1, it.target)));
        el.innerHTML = `<div class="sc-goal-top"><span>${escHtml(it.goalLabel)}</span><span class="sc-goal-num">${it.current.toLocaleString()} / ${it.target.toLocaleString()}</span></div>
          <div class="sc-goal-track"><div class="sc-goal-fill${pct >= 1 ? ' done' : ''}" style="width:${(pct * 100).toFixed(2)}%"></div></div>`;
        return;
      }
      const card = rec.w.showing;
      if (!card) {
        el.innerHTML = editor ? `<div class="sc-ph">${it.widget === 'alerts' ? 'Alerts appear here' : 'Shoutouts appear here'}</div>` : '';
        return;
      }
      const cls = 'sc-card' + (rec.w.leaving ? ' sc-out' : ' sc-in');
      if (it.widget === 'alerts') {
        const tpl = it['t' + card.kind[0].toUpperCase() + card.kind.slice(1)] || '{name}';
        el.innerHTML = `<div class="${cls}"><div class="sc-card-title">${fillTemplate(tpl, card)}</div>${card.message ? `<div class="sc-card-text">${escHtml(card.message)}</div>` : ''}</div>`;
      } else {
        const text = card.game || !/\{game\}/.test(it.soText) ? fillTemplate(it.soText, card) : '';
        el.innerHTML = `<div class="${cls} sc-so">${card.avatar ? `<img class="sc-avatar" src="${escHtml(card.avatar)}" alt="">` : ''}
          <div class="sc-so-body"><div class="sc-card-title">${fillTemplate(it.soTitle, card)}</div>${text ? `<div class="sc-card-text">${text}</div>` : ''}
          <div class="sc-card-link">twitch.tv/${escHtml(card.login)}</div></div></div>`;
      }
    },
  });

  global.SceneRenderer = SceneRenderer;
  global.SceneRenderer.rgba = rgba;
})(window);
