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
  const isVideo = (src) => /\.(mp4|m4v|webm|mov|ogv)([?#]|$)/i.test(src || '');
  // How one alert looks: the special look that fits best, and whatever it leaves empty from the plain one of its kind.
  function lookFor(it, card) {
    const mine = (it.looks || []).filter((l) => l.kind === card.kind);
    const plain = mine.find((l) => !l.special) || {};
    const fits = mine.filter((l) => l.special && (card.kind === 'redeem' ? l.reward && l.reward.toLowerCase() === String(card.reward || '').trim().toLowerCase() : (card.amount || 0) >= l.min));
    const best = fits.sort((a, b) => b.min - a.min)[0] || {};
    return {
      text: best.text || it['t' + card.kind[0].toUpperCase() + card.kind.slice(1)] || '{name}',
      img: best.img || plain.img || '', snd: best.snd || plain.snd || '', secs: best.secs || plain.secs || 0,
      vol: (best.snd || (best.img && !plain.snd) ? best.vol : plain.vol) ?? 1,
    };
  }
  // White, grey and black have no hue to turn. Such items get tinted first, so colour effects work on a white logo too.
  const noHue = (hex) => { const n = parseInt(String(hex || '').slice(1), 16) || 0, c = [n >> 16, (n >> 8) & 255, n & 255]; return Math.max(...c) - Math.min(...c) < 30; };
  function imageNoHue(img) {
    try {
      const c = document.createElement('canvas'), g = c.getContext('2d', { willReadFrequently: true });
      c.width = c.height = 24;
      g.drawImage(img, 0, 0, 24, 24);
      const d = g.getImageData(0, 0, 24, 24).data;
      let n = 0, sum = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 40) { n++; sum += Math.max(d[i], d[i + 1], d[i + 2]) - Math.min(d[i], d[i + 1], d[i + 2]); }
      return n > 0 && sum / n < 14;
    } catch { return false; } // a picture from another site may not be looked into
  }
  const hueFilter = (deg, grey) => (grey ? `brightness(.58) sepia(1) saturate(9) hue-rotate(${deg.toFixed(0)}deg)` : `hue-rotate(${deg.toFixed(0)}deg) saturate(1.4)`);
  const isDvd = (fx) => fx === 'dvd' || fx === 'dvdrainbow';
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
      this.master = 1;  // Studio master volume, also for alert sounds
      this.preloaded = new Map(); // alert pictures and sounds, fetched early so alerts start at once
      this.chat = [];   // chat lines shared by all chat widgets
      this.broken = new Set();   // ids of images/videos that failed to load (Stream check)
      this.audioBlocked = false; // the browser refused to play sound (a normal browser tab, not OBS)
      this.onMediaState = null;
      this.stageW = 1920; this.stageH = 1080;
      this.frameOf = null; // editor: the zone an item plays in if it has its own overlay ({ x, y, w, h }), else the stream
      this.previewFx = opts.previewFx == null ? this.mode !== 'editor' : !!opts.previewFx; // effects move in the editor only on request
      this.movers = new Map(); // DVD bounce: one per item, or per group
      this.fxRaf = 0;
      root.classList.add('sc-root', `sc-${this.mode}`);
    }

    setStage(w, h) { this.stageW = w; this.stageH = h; }

    render(all) {
      const seen = new Set();
      this.lastItems = all;
      const starts = [], items = this.showHide(all, starts); // things on their way out are still drawn as they were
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
      this.groupFx(items);
      this.updateMovers(items);
      for (const it of items) { const rec = this.els.get(it.id); if (it.visible && !rec.out) rec.snap = { ...it }; }
      this.startShows(starts);
      for (const [id, rec] of this.els) {
        if (!seen.has(id)) {
          if (rec.type === 'video') { rec.inner.pause(); rec.inner.removeAttribute('src'); rec.inner.load(); }
          if (rec.w) { clearTimeout(rec.w.timer); if (rec.w.sound) rec.w.sound.pause(); }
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
          inner.addEventListener('load', () => {
            this.markBroken(it.id, false);
            const rec = this.els.get(it.id);
            if (rec) { rec.grey = null; if (/rainbow|dvd/.test(rec.it.fx || '')) this.applyFx(rec, rec.it); }
          });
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
        case 'draw':
          inner = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
          inner.setAttribute('preserveAspectRatio', 'none');
          break;
        default:
          inner = document.createElement('div');
      }
      inner.classList.add('sc-inner', `sc-${it.type}`);
      if (it.type === 'widget') inner.classList.add('sc-w-' + it.widget);
      // Effects animate this middle layer, so they never fight with the item's own rotation and flip.
      const fxEl = document.createElement('div');
      fxEl.className = 'sc-fx';
      fxEl.appendChild(inner);
      wrap.appendChild(fxEl);
      // Never re-order DOM nodes afterwards (that would restart videos and reload iframes): z-index does layering.
      this.root.appendChild(wrap);
      return { type: it.type, kind: it.widget, on: !!it.visible, wrap, fxEl, inner, last: {}, w: it.type === 'widget' ? { queue: [], showing: null, timer: null, it } : null };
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
      // A trigger moving it to a zone can ask for a smooth slide instead of a jump.
      const moved = L.x !== it.x || L.y !== it.y || L.w !== it.w || L.h !== it.h;
      if (it.glide) s.transition = `left ${it.glide}ms cubic-bezier(.2,.8,.2,1), top ${it.glide}ms cubic-bezier(.2,.8,.2,1)`;
      else if (moved || L.glide) {
        // Someone dragging or resizing in the editor sends about 30 updates a second. On stream, glide from one to the
        // next over the time between them, so it moves smoothly instead of in steps. A single change (or the first
        // of a drag) still lands at once. Leave the transition alone otherwise: resetting it would cut a glide short.
        let t = '';
        if (this.mode === 'overlay' && moved && L.x != null) {
          const now = performance.now(), gap = now - (L.movedAt || -1e9);
          L.movedAt = now;
          if (gap < 250) {
            const d = Math.round(Math.min(120, Math.max(30, gap * 1.25)));
            t = ['left', 'top', 'width', 'height'].map((p) => `${p} ${d}ms linear`).join(', ');
          }
        }
        s.transition = t;
      }
      L.glide = it.glide; L.x = it.x; L.y = it.y; L.w = it.w; L.h = it.h;
      s.left = it.x + 'px';
      s.top = it.y + 'px';
      s.width = it.w + 'px';
      s.height = it.h + 'px';
      rec.it = it;
      s.transform = this.wrapTransform(rec);
      this.applyFx(rec, it);
      s.opacity = it.opacity;
      s.zIndex = index + 1;
      // Hidden items vanish from the stream, but stay on the editor canvas as faint ghosts so you can find them.
      if (this.mode === 'editor') rec.wrap.classList.toggle('sc-ghost', !it.visible && !rec.demo);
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
        case 'draw': {
          const sig = it.natW + 'x' + it.natH + ':' + it.strokes.length + ':' + it.strokes.reduce((n, st) => n + st.p.length, 0) + ':' + it.strokes.map((st) => st.c + st.w + st.o).join();
          if (L.sig !== sig) {
            L.sig = sig;
            inner.setAttribute('viewBox', `0 0 ${it.natW} ${it.natH}`);
            inner.innerHTML = it.strokes.map((st) => `<path d="${strokePath(st.p)}" stroke="${st.c}" stroke-width="${st.w}" stroke-opacity="${st.o}" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`).join('');
          }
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
          if (it.widget === 'alerts' && this.mode === 'overlay') this.preloadLooks(it);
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

  // Smooth line through the points: quadratic curves via the midpoints.
  function strokePath(p) {
    if (p.length < 4) return `M${p[0]} ${p[1]}l0.01 0`;
    let d = `M${p[0]} ${p[1]}`;
    for (let i = 2; i < p.length - 2; i += 2) d += `Q${p[i]} ${p[i + 1]} ${(p[i] + p[i + 2]) / 2} ${(p[i + 1] + p[i + 3]) / 2}`;
    return d + `L${p[p.length - 2]} ${p[p.length - 1]}`;
  }
  const FX_BASE = { spin: 4, pulse: 1.2, float: 3, wiggle: 0.6, rainbow: 4, rainbowgrey: 4, blink: 1.4 }; // seconds per cycle at speed 1

  // ---------------------------------------------------------------- effects
  Object.assign(SceneRenderer.prototype, {
    wrapTransform(rec) {
      const it = rec.it, m = rec.dvd;
      return (m ? `translate(${m.dx}px, ${m.dy}px) ` : '') + (it.rotation ? `rotate(${it.rotation}deg)` : '');
    },
    // Is this item white, grey or black? Pictures are looked at once, when first needed.
    isGrey(rec) {
      const it = rec.it;
      if (it.type === 'text') return noHue(it.color);
      if (it.type === 'shape') return noHue(it.fill);
      if (it.type === 'draw') return it.strokes.every((s) => noHue(s.c));
      if (it.type !== 'image') return false;
      if (rec.grey == null && rec.inner.complete && rec.inner.naturalWidth) rec.grey = imageNoHue(rec.inner);
      return !!rec.grey;
    },
    applyFx(rec, it) {
      let fx = this.previewFx && it.fx && it.fx !== 'none' && !isDvd(it.fx) ? it.fx : '';
      if (fx === 'rainbow' && this.isGrey(rec)) fx = 'rainbowgrey';
      const L = rec.last;
      if (L.fx !== fx || L.fxSpeed !== it.fxSpeed) {
        if (L.fx) rec.fxEl.classList.remove('sc-fx-' + L.fx);
        if (fx) {
          rec.fxEl.classList.add('sc-fx-' + fx);
          rec.fxEl.style.animationDuration = (FX_BASE[fx] / (it.fxSpeed || 1)).toFixed(3) + 's';
        } else rec.fxEl.style.animationDuration = '';
        L.fx = fx;
        L.fxSpeed = it.fxSpeed;
        L.fxSync = false;
        if (rec.fxGroup) this.syncFx(rec);
      }
      if (!rec.dvd) rec.fxEl.style.filter = '';
    },
    // A group moves as one: members with the same effect turn, grow and drift around the centre of the group, in step.
    groupFx(items) {
      const units = new Map(), unit = (it) => (it.groupId && !it.fxSolo && it.fx && it.fx !== 'none' && !isDvd(it.fx) ? `${it.groupId}|${it.fx}|${it.fxSpeed || 1}` : '');
      if (this.previewFx) {
        for (const it of items) {
          const key = unit(it);
          if (!key) continue;
          const u = units.get(key) || { n: 0, l: Infinity, t: Infinity, r: -Infinity, b: -Infinity };
          const a = ((it.rotation || 0) * Math.PI) / 180, c = Math.abs(Math.cos(a)), s = Math.abs(Math.sin(a));
          const w = (it.w * c + it.h * s) / 2, h = (it.w * s + it.h * c) / 2, x = it.x + it.w / 2, y = it.y + it.h / 2;
          u.n++;
          u.l = Math.min(u.l, x - w); u.r = Math.max(u.r, x + w); u.t = Math.min(u.t, y - h); u.b = Math.max(u.b, y + h);
          units.set(key, u);
        }
      }
      for (const it of items) {
        const rec = this.els.get(it.id), u = units.get(unit(it)), on = !!u && u.n > 1, st = rec.fxEl.style;
        if (!on) {
          if (rec.fxGroup) { rec.fxGroup = false; st.transformOrigin = ''; st.removeProperty('--fx-dx'); st.removeProperty('--fx-dy'); }
          continue;
        }
        // The effect runs inside the item's own rotation, so turn the group's centre (and "up") back by it.
        const a = (-(it.rotation || 0) * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
        const dx = (u.l + u.r) / 2 - (it.x + it.w / 2), dy = (u.t + u.b) / 2 - (it.y + it.h / 2), up = -0.08 * (u.b - u.t);
        st.transformOrigin = `${(dx * c - dy * s + it.w / 2).toFixed(2)}px ${(dx * s + dy * c + it.h / 2).toFixed(2)}px`;
        st.setProperty('--fx-dx', (-up * s).toFixed(2) + 'px');
        st.setProperty('--fx-dy', (up * c).toFixed(2) + 'px');
        const shown = this.mode === 'editor' || !!it.visible;
        if (!rec.fxGroup || rec.last.fxShown !== shown) rec.last.fxSync = false; // a hidden item starts its animation anew
        rec.fxGroup = true;
        rec.last.fxShown = shown;
        this.syncFx(rec);
      }
    },
    // Everyone in step: count from the same moment, whenever an item joined.
    syncFx(rec) {
      if (rec.last.fxSync || !rec.last.fx) return;
      const list = rec.fxEl.getAnimations();
      for (const an of list) an.startTime = 0;
      rec.last.fxSync = list.length > 0;
    },
    // DVD mode: the item (or its whole group) bounces around the stream frame.
    updateMovers(items) {
      const groups = new Map();
      if (this.previewFx) {
        for (const it of items) {
          if (!isDvd(it.fx) || !it.visible) continue;
          const key = (!it.fxSolo && it.groupId) || it.id;
          const g = groups.get(key) || { frame: this.frameOf ? this.frameOf(it) : null, ids: [], l: Infinity, t: Infinity, r: -Infinity, b: -Infinity, speed: it.fxSpeed || 1, hue: it.fxHue !== false, rainbow: false, corner: false, aim: 0 };
          if (['both', 'sparks'].includes(it.cornerMode || 'both')) g.corner = true;
          g.aim = Math.max(g.aim, AIM[it.cornerLuck] ?? AIM.some);
          if (it.fx === 'dvdrainbow') g.rainbow = true;
          g.ids.push(it.id);
          g.l = Math.min(g.l, it.x); g.t = Math.min(g.t, it.y); g.r = Math.max(g.r, it.x + it.w); g.b = Math.max(g.b, it.y + it.h);
          groups.set(key, g);
        }
      }
      for (const [key, m] of this.movers) if (!groups.has(key)) { this.movers.delete(key); for (const id of m.ids) this.clearDvd(id); }
      for (const [key, g] of groups) {
        let m = this.movers.get(key);
        if (!m || m.l !== g.l || m.t !== g.t || m.r !== g.r || m.b !== g.b) {
          // New, or moved/resized in the editor: start again from where it is placed.
          const old = m;
          const v = 180 * g.speed;
          m = { ...g, x: g.l, y: g.t, vx: old ? Math.sign(old.vx) * v : v, vy: old ? Math.sign(old.vy) * v * 0.75 : v * 0.75, hueDeg: old ? old.hueDeg : 0 };
          if (old) for (const id of old.ids) if (!g.ids.includes(id)) this.clearDvd(id);
          this.movers.set(key, m);
        } else {
          m.frame = g.frame; m.ids = g.ids; m.hue = g.hue; m.rainbow = g.rainbow; m.corner = g.corner; m.aim = g.aim;
          if (m.speed !== g.speed) { const v = 180 * g.speed; m.speed = g.speed; m.vx = Math.sign(m.vx) * v; m.vy = Math.sign(m.vy) * v * 0.75; }
        }
      }
      if (this.movers.size && !this.fxRaf) { this.fxLast = performance.now(); this.fxRaf = requestAnimationFrame((t) => this.fxTick(t)); }
    },
    // How far DVD bounce has carried an item from where it is placed, or null.
    dvdOffset(id) { const rec = this.els.get(id); return rec && rec.dvd ? rec.dvd : null; },
    clearDvd(id) {
      const rec = this.els.get(id);
      if (!rec || !rec.dvd) return;
      rec.dvd = null;
      rec.wrap.style.transform = this.wrapTransform(rec);
      rec.fxEl.style.filter = '';
    },
    fxTick(now) {
      this.fxRaf = 0;
      if (!this.movers.size) return;
      const dt = Math.min(0.1, (now - this.fxLast) / 1000);
      this.fxLast = now;
      const moved = [];
      for (const m of this.movers.values()) {
        const f = m.frame || { x: 0, y: 0, w: this.stageW, h: this.stageH };
        m.x -= f.x; m.y -= f.y;
        const bounced = this.dvdStep(m, dt, f.w, f.h);
        m.x += f.x; m.y += f.y;
        moved.push(...m.ids);
        if (m.rainbow) m.hueDeg = (m.hueDeg + 90 * dt * m.speed) % 360;
        else if (bounced && m.hue) m.hueDeg = (m.hueDeg + 70 + Math.random() * 140) % 360;
        for (const id of m.ids) {
          const rec = this.els.get(id);
          if (!rec) continue;
          rec.dvd = { dx: m.x - m.l, dy: m.y - m.t };
          rec.wrap.style.transform = this.wrapTransform(rec);
          rec.fxEl.style.filter = m.rainbow || (m.hue && m.hueDeg) ? hueFilter(m.hueDeg, this.isGrey(rec)) : '';
        }
      }
      this.fxRaf = requestAnimationFrame((t) => this.fxTick(t));
      if (this.onFrame && moved.length) this.onFrame(moved);
    },
    // Moves one bouncer by dt seconds, wall hit by wall hit, at the exact moment of each hit (not per frame).
    // A corner hit is both walls at the same moment, to the pixel. Returns whether it bounced.
    dvdStep(m, dt, W, H) {
      const Lx = W - (m.r - m.l), Ly = H - (m.b - m.t), fx = Lx > 0, fy = Ly > 0;
      let left = dt, bounced = false;
      for (let n = 0; n < 8 && left > 0; n++) {
        const tx = fx && m.vx ? (m.vx > 0 ? Lx - m.x : -m.x) / m.vx : Infinity;
        const ty = fy && m.vy ? (m.vy > 0 ? Ly - m.y : -m.y) / m.vy : Infinity;
        const t = Math.max(0, Math.min(left, tx, ty));
        if (fx) m.x += m.vx * t;
        if (fy) m.y += m.vy * t;
        left -= t;
        // At a wall, and the other one less than half a pixel away (moving into it): that is the corner.
        const atX = fx && t >= tx - 1e-9, atY = fy && t >= ty - 1e-9;
        if (!atX && !atY) break;
        const hitX = atX || (fy && atY && fx && Math.abs(m.vx * (tx - t)) < 0.5);
        const hitY = atY || (fx && atX && fy && Math.abs(m.vy * (ty - t)) < 0.5);
        if (hitX) { m.x = m.vx > 0 ? Lx : 0; m.vx = -m.vx; }
        if (hitY) { m.y = m.vy > 0 ? Ly : 0; m.vy = -m.vy; }
        bounced = true;
        if (hitX && hitY) {
          if (m.corner) this.cornerBurst((m.x ? W : 0) + (m.frame ? m.frame.x : 0), (m.y ? H : 0) + (m.frame ? m.frame.y : 0), m.x, m.y);
          if (this.onCorner) this.onCorner(m.ids); // the overlay tells the server: triggers can react
          m.vy = Math.sign(m.vy) * Math.abs(m.vx) * 0.75; // back to its normal angle
        } else if (hitX && fy) this.aimCorner(m, Lx, Ly);
      }
      return bounced;
    },
    // Now and then (how often: the item's "Corner hits" setting) the bounce sets its angle so that it reaches the
    // far wall exactly in a corner. Otherwise it keeps its normal angle, and corners are as rare as on TV.
    aimCorner(m, Lx, Ly) {
      const ax = Math.abs(m.vx), norm = ax * 0.75, sy = Math.sign(m.vy) || 1;
      if (!(m.aim > 0) || Math.random() >= m.aim) { m.vy = sy * norm; return; }
      const time = Lx / ax, wall = sy > 0 ? Ly - m.y : m.y;
      let best = 0;
      for (let k = 0; k < 6; k++) { // reach a wall after k bounces off the others, at an angle close to the normal one
        const v = (wall + k * Ly) / time;
        if (v >= ax * 0.45 && v <= ax * 1.15 && (!best || Math.abs(v - norm) < Math.abs(best - norm))) best = v;
      }
      m.vy = sy * (best || norm);
    },
    // Corner hit: a flash and a burst of colourful sparks out of the corner at x, y (right, bottom: which corner it is).
    cornerBurst(x, y, right = x, bottom = y) {
      const now = performance.now();
      if (now - (this.lastCorner || 0) < 400) return; // a group's members hit at once: one burst
      this.lastCorner = now;
      const S = Math.min(this.stageW, this.stageH), el = document.createElement('div');
      el.className = 'sc-corner';
      el.style.left = x + 'px'; el.style.top = y + 'px';
      const sx = right ? -1 : 1, sy = bottom ? -1 : 1, flash = document.createElement('i');
      flash.className = 'sc-corner-flash';
      flash.style.width = flash.style.height = S * 0.9 + 'px';
      el.appendChild(flash);
      flash.animate([{ transform: 'translate(-50%, -50%) scale(.1)', opacity: 1 }, { offset: 0.35, opacity: 0.9 }, { transform: 'translate(-50%, -50%) scale(1)', opacity: 0 }], { duration: 1000, easing: 'cubic-bezier(.2,.8,.3,1)', fill: 'forwards' });
      for (let n = 0; n < 36; n++) {
        const p = document.createElement('i'), a = (Math.random() * 0.5 + (Math.random() * 0.02 - 0.01)) * Math.PI, d = S * (0.18 + Math.random() * 0.42);
        const dx = Math.cos(a) * d * sx, dy = Math.sin(a) * d * sy, size = S * (0.01 + Math.random() * 0.016), star = n % 3 === 0;
        p.className = 'sc-spark' + (star ? ' star' : '');
        p.style.width = p.style.height = size * (star ? 2.2 : 1) + 'px';
        p.style.background = star ? '#fff' : `hsl(${Math.floor(Math.random() * 360)}, 95%, 62%)`;
        p.animate([{ transform: 'translate(-50%, -50%) rotate(0deg) scale(1)', opacity: 1 },
          { offset: 0.7, opacity: 1 },
          { transform: `translate(calc(-50% + ${dx.toFixed(1)}px), calc(-50% + ${(dy + S * 0.08).toFixed(1)}px)) rotate(${Math.round(Math.random() * 720 - 360)}deg) scale(.4)`, opacity: 0 }],
        { duration: 1100 + Math.random() * 700, easing: 'cubic-bezier(.1,.7,.3,1)', fill: 'forwards' });
        el.appendChild(p);
      }
      this.root.appendChild(el);
      setTimeout(() => el.remove(), 2000);
    },
  });

  // ---------------------------------------------------------------- coming in and going out
  // Played whenever something is shown or hidden, by whatever: a trigger, a scene, the Stream Deck or a click.
  // Each kind: the first state when coming in, and the last one when going out (x, y in stage pixels).
  const SHOW = {
    fade: { in: () => ({ o: 0 }), out: () => ({ o: 0 }) },
    pop: { in: () => ({ o: 0, s: 0.4 }), out: () => ({ o: 0, s: 0.5 }), ease: 'cubic-bezier(.2,1.6,.4,1)' },
    left: { in: (u) => ({ x: Math.min(0, -u.r) }) },
    right: { in: (u, W) => ({ x: Math.max(0, W - u.l) }) },
    top: { in: (u) => ({ y: Math.min(0, -u.b) }) },
    bottom: { in: (u, W, H) => ({ y: Math.max(0, H - u.t) }) },
    drop: { in: (u) => ({ y: Math.min(0, -u.b) }), out: (u, W, H) => ({ y: Math.max(0, H - u.t) }) },
    spin: { in: () => ({ o: 0, s: 0.05, r: -270 }), out: () => ({ o: 0, s: 0.05, r: 270 }) },
  };
  const AIM = { real: 0, some: 0.12, often: 0.4 }; // chance per bounce off a side wall to head for a corner
  const DROP = [[0, 1], [0.42, 0], [0.6, 0.16], [0.76, 0], [0.88, 0.04], [1, 0]]; // [time, how far up]: lands and bounces twice
  Object.assign(SceneRenderer.prototype, {
    // Finds what was just shown or hidden. Returns the items to draw.
    showHide(items, starts) {
      const now = performance.now();
      return items.map((it) => {
        const rec = this.els.get(it.id), on = !!it.visible;
        if (!rec || rec.type !== it.type || rec.kind !== it.widget) return it;
        if (rec.out) {
          if (!on && this.previewFx) return rec.out.it;
          const justLeft = now - rec.out.at < 120; // hidden and shown again in one go (scene changes do that): stay
          this.stopShow(rec);
          rec.on = on;
          if (on && !justLeft && SHOW[it.showIn]) starts.push({ rec, it, dir: 'in' });
          return it;
        }
        if (rec.on === on) return it;
        rec.on = on;
        this.stopShow(rec);
        const kind = on ? it.showIn : it.showOut;
        if (!this.previewFx || !SHOW[kind]) return it;
        if (on) { starts.push({ rec, it, dir: 'in' }); return it; }
        if (!rec.snap) return it;
        rec.out = { it: { ...rec.snap, showOut: kind, showTime: it.showTime, glide: 0 }, at: now };
        starts.push({ rec, it: rec.out.it, dir: 'out' });
        return rec.out.it;
      });
    },
    stopShow(rec) {
      for (const a of rec.shows || []) a.cancel();
      rec.shows = null; rec.out = null; rec.demo = false;
    },
    // Members of a group that appear or leave together move as one piece, around the centre they share.
    startShows(starts) {
      const units = new Map();
      for (const s of starts) {
        const { it, rec } = s;
        s.kind = s.dir === 'in' ? it.showIn : it.showOut;
        s.ms = Math.round((it.showTime || 0.6) * 1000);
        const key = [it.groupId || it.id, s.dir, s.kind, s.ms].join('|');
        const u = units.get(key) || { l: Infinity, t: Infinity, r: -Infinity, b: -Infinity, list: [] };
        const a = ((it.rotation || 0) * Math.PI) / 180, c = Math.abs(Math.cos(a)), n = Math.abs(Math.sin(a)), m = rec.dvd || { dx: 0, dy: 0 };
        const w = (it.w * c + it.h * n) / 2, h = (it.w * n + it.h * c) / 2;
        s.x = it.x + it.w / 2 + m.dx; s.y = it.y + it.h / 2 + m.dy;
        u.l = Math.min(u.l, s.x - w); u.r = Math.max(u.r, s.x + w); u.t = Math.min(u.t, s.y - h); u.b = Math.max(u.b, s.y + h);
        u.list.push(s);
        units.set(key, u);
      }
      for (const u of units.values()) {
        for (const s of u.list) this.playShow(s, u);
        const { dir, ms } = u.list[0];
        if (dir !== 'out' || !u.list[0].rec.out) continue;
        const tokens = u.list.map((s) => s.rec.out);
        setTimeout(() => {
          let any = false;
          u.list.forEach((s, i) => { if (s.rec.out === tokens[i] && this.els.get(s.it.id) === s.rec) { this.stopShow(s.rec); any = true; } });
          if (any) this.render(this.lastItems); // now really hidden
        }, ms + 20);
      }
    },
    playShow({ rec, it, dir, kind, ms, x, y }, u) {
      const f = (this.frameOf && this.frameOf(it)) || { x: 0, y: 0, w: this.stageW, h: this.stageH };
      const K = SHOW[kind], far = { x: 0, y: 0, s: 1, r: 0, ...(dir === 'out' && K.out ? K.out : K.in)({ l: u.l - f.x, r: u.r - f.x, t: u.t - f.y, b: u.b - f.y }, f.w, f.h) };
      // Added after the item's own rotation, so directions are turned back by it.
      const a = (-(it.rotation || 0) * Math.PI) / 180, c = Math.cos(a), n = Math.sin(a), turn = (px, py) => [px * c - py * n, px * n + py * c];
      const [cx, cy] = turn((u.l + u.r) / 2 - x, (u.t + u.b) / 2 - y);
      const at = (k) => { // k: 1 = away, 0 = in place
        const [dx, dy] = turn(far.x * k, far.y * k);
        return `translate(${(dx + cx).toFixed(2)}px, ${(dy + cy).toFixed(2)}px) rotate(${far.r * k}deg) scale(${1 + (far.s - 1) * k}) translate(${(-cx).toFixed(2)}px, ${(-cy).toFixed(2)}px)`;
      };
      const opt = { duration: ms, fill: dir === 'out' ? 'forwards' : 'none' };
      const move = dir === 'out' ? [{ transform: at(0), easing: 'cubic-bezier(.5,0,.9,.4)' }, { transform: at(1) }]
        : kind === 'drop' ? DROP.map(([offset, k], i) => ({ offset, transform: at(k), easing: i % 2 ? 'ease-out' : 'ease-in' }))
          : [{ transform: at(1), easing: K.ease || 'cubic-bezier(.15,.8,.25,1)' }, { transform: at(0) }];
      rec.shows = [];
      if (kind !== 'fade') rec.shows.push(rec.wrap.animate(move, { ...opt, composite: 'add' }));
      if (far.o === 0) {
        const own = it.opacity == null ? 1 : it.opacity, soon = kind === 'fade' ? 1 : 0.5;
        rec.shows.push(rec.wrap.animate(dir === 'in' ? [{ opacity: 0 }, { opacity: own, offset: soon }, { opacity: own }] : [{ opacity: own }, { opacity: own, offset: 1 - soon }, { opacity: 0 }], opt));
      }
    },
    // Editor: play it once for a look, without showing or hiding anything.
    demoShow(ids, dir) {
      clearTimeout(this.demoTimer);
      const list = (this.lastItems || []).filter((it) => ids.includes(it.id) && this.els.has(it.id)), starts = [];
      let ms = 0;
      for (const it of list) {
        const rec = this.els.get(it.id), way = dir === 'both' ? 'out' : dir;
        if (rec.out) continue;
        this.stopShow(rec);
        rec.demo = true;
        rec.wrap.classList.remove('sc-ghost');
        if (SHOW[way === 'in' ? it.showIn : it.showOut]) { starts.push({ rec, it, dir: way }); ms = Math.max(ms, (it.showTime || 0.6) * 1000); }
      }
      this.startShows(starts);
      this.demoTimer = setTimeout(() => {
        if (dir === 'both') { this.demoShow(ids, 'in'); return; }
        for (const it of list) { const rec = this.els.get(it.id); if (rec && rec.demo) this.stopShow(rec); }
        this.render(this.lastItems);
      }, ms + (dir === 'in' ? 50 : 350));
    },
  });

  // ---------------------------------------------------------------- timers
  // Where a timer stands at "now" (ms). Countdowns round up (shows 0:01 until it is really over).
  function timerState(it, now) {
    const m = it.timerMode;
    if (m === 'countup') return { sec: Math.floor(it.running ? it.elapsedSec + (now - it.startedAt) / 1000 : it.elapsedSec) };
    if (m === 'uptime') return it.startedAt ? { sec: Math.floor((now - it.startedAt) / 1000) } : { offline: true };
    let left;
    if (m === 'until') {
      const [h, mi] = String(it.untilTime || '20:00').split(':').map(Number);
      const t = new Date(now);
      t.setHours(h, mi, 0, 0);
      let target = t.getTime();
      if (target < now - 6 * 3600e3) target += 86400e3; // more than 6 h ago: it means tomorrow
      left = (target - now) / 1000;
    } else left = it.running ? (it.endsAt - now) / 1000 : it.remainingSec;
    return { sec: Math.max(0, Math.ceil(left)), done: left <= 0 };
  }
  function fmtTime(sec) {
    sec = Math.max(0, Math.floor(sec));
    const d = Math.floor(sec / 86400), h = Math.floor(sec / 3600) % 24, m = Math.floor(sec / 60) % 60, s = sec % 60;
    const mm = String(m).padStart(h || d ? 2 : 1, '0'), ss = String(s).padStart(2, '0');
    return (d ? `${d}d ` : '') + (h || d ? `${h}:` : '') + `${mm}:${ss}`;
  }
  global.SceneRendererTimer = { timerState, fmtTime };
  const short = (n) => (n < 10000 ? n.toLocaleString('en') : new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(n));

  // ---------------------------------------------------------------- widgets
  Object.assign(SceneRenderer.prototype, {
    tickTimer(rec) {
      const it = rec.w.it, el = rec.inner, st = timerState(it, Date.now());
      const done = !!st.done, off = !!st.offline;
      const label = done ? '' : off ? '' : it.label;
      const text = off ? 'Offline' : done ? it.doneText : fmtTime(st.sec);
      if (rec.w.tLabel !== label) { rec.w.tLabel = label; el.querySelector('.sc-timer-label').textContent = label; }
      if (rec.w.tText !== text) { rec.w.tText = text; el.querySelector('.sc-timer-time').textContent = text; }
      el.classList.toggle('sc-timer-done', done);
      el.classList.toggle('sc-timer-off', off);
      el.classList.toggle('sc-timer-small', done && text.length > 8);
      // "Hide when done": gone from stream, faint in the editor.
      el.style.visibility = it.hideWhenDone && done && this.mode !== 'editor' ? 'hidden' : '';
      el.style.opacity = it.hideWhenDone && done && this.mode === 'editor' ? '.35' : '';
    },
    ensureTimerTick() {
      if (this.timerTimer) return;
      this.timerTimer = setInterval(() => {
        let any = false;
        for (const rec of this.els.values()) {
          if (rec.type !== 'widget') continue;
          if (rec.kind === 'timer') { any = true; this.tickTimer(rec); } else if (rec.kind === 'poll') { any = true; this.drawVote(rec); }
        }
        if (!any) { clearInterval(this.timerTimer); this.timerTimer = null; }
      }, 250);
    },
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
      if (msg.widget === 'votes') {
        this.votes = msg.votes || [];
        for (const rec of this.els.values()) if (rec.type === 'widget' && rec.kind === 'poll') this.drawVote(rec);
        return;
      }
      if (msg.widget === 'tree') {
        this.trees = msg.placed || {};
        for (const rec of this.els.values()) if (rec.type === 'widget' && rec.kind === 'tree') this.drawTree(rec);
        return;
      }
      if (msg.widget === 'music') {
        this.song = msg.song;
        for (const rec of this.els.values()) if (rec.type === 'widget' && rec.kind === 'music') this.drawSong(rec);
        return;
      }
      for (const rec of this.els.values()) {
        if (rec.type !== 'widget') continue;
        const it = rec.w.it;
        if (msg.widget === 'alert' && it.widget === 'alerts') {
          const k = msg.alert.kind;
          if (msg.only ? msg.only !== it.id : !it['a' + k[0].toUpperCase() + k.slice(1)]) continue;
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
    // Bauble tree: the tree picture, and a bauble on every spot someone hung one on. The editor also shows the free spots.
    drawTree(rec) {
      const it = rec.w.it, el = rec.inner, editor = this.mode === 'editor';
      const placed = (this.trees && this.trees[it.id]) || {};
      const sig = JSON.stringify([it.treeSrc, it.spots, it.baubleSize, placed, editor]);
      if (rec.w.sig === sig) return;
      rec.w.sig = sig;
      const before = rec.w.placed; // undefined on the first draw: nothing pops then
      rec.w.placed = placed;
      const size = (it.baubleSize * 100).toFixed(2);
      const at = (sp) => `left:${(sp.x * 100).toFixed(2)}%;top:${(sp.y * 100).toFixed(2)}%;width:${size}%`;
      // No picture yet: a hint in the editor, nothing on stream.
      el.innerHTML = (it.treeSrc ? `<img class="sc-tree-img" src="${escHtml(it.treeSrc)}" alt="" draggable="false">` : editor ? '<div class="sc-ph">Bauble tree: upload your tree picture</div>' : '')
        + it.spots.map((sp) => (placed[sp.id]
          ? `<div class="sc-bauble${before && !before[sp.id] ? ' sc-bauble-new' : ''}" style="${at(sp)}">${baubleHtml(placed[sp.id])}</div>`
          : editor ? `<i class="sc-spot${sp.mod ? ' mod' : ''}" style="${at(sp)}"></i>` : '')).join('');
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
      let ms = rec.w.it.duration * 1000;
      if (rec.kind === 'alerts') {
        const look = lookFor(rec.w.it, next);
        if (look.secs) ms = look.secs * 1000;
        this.alertSound(rec, look);
      }
      rec.w.timer = setTimeout(() => {
        rec.w.leaving = true;
        const card = rec.inner.querySelector('.sc-card'); // only the class: a redraw would restart GIFs and videos
        if (card) card.classList.replace('sc-in', 'sc-out');
        rec.w.timer = setTimeout(() => this.nextCard(rec), 450);
      }, ms);
    },
    // Now playing: cover, title and artist. Long titles scroll.
    drawSong(rec) {
      const it = rec.w.it, el = rec.inner, s = this.song && (this.song.playing || !it.hidePaused) ? this.song : null;
      const sig = JSON.stringify([s && [s.title, s.artist, s.cover.length, s.playing], it.showArt, it.showArtist, it.fontSize, it.fontFamily, it.w, it.h]);
      if (rec.w.sig === sig) return;
      rec.w.sig = sig;
      clearTimeout(rec.w.timer);
      if (!s) {
        const card = el.querySelector('.sc-song'), empty = () => { el.innerHTML = this.mode === 'editor' ? '<div class="sc-ph">The song you are playing appears here</div>' : ''; };
        if (card) { card.className = 'sc-song sc-out'; rec.w.timer = setTimeout(empty, 450); } else empty();
        return;
      }
      const same = rec.w.song === s.title + s.artist && el.querySelector('.sc-song:not(.sc-out)');
      rec.w.song = s.title + s.artist;
      const row = (cls, text) => `<div class="${cls}"><span>${escHtml(text)}</span></div>`;
      el.innerHTML = `<div class="sc-song${same ? '' : ' sc-in'}${s.playing ? '' : ' sc-paused'}">
        ${it.showArt ? `<div class="sc-song-art">${s.cover ? `<img src="${escHtml(s.cover)}" alt="">` : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/></svg>'}</div>` : ''}
        <div class="sc-song-body">${row('sc-song-title', s.title)}${it.showArtist && s.artist ? row('sc-song-artist', s.artist) : ''}</div></div>`;
      for (const r of el.querySelectorAll('.sc-song-body > div')) {
        const over = r.firstElementChild.offsetWidth - r.clientWidth;
        if (over > 2) { r.classList.add('sc-long'); r.style.setProperty('--over', -over + 'px'); r.style.setProperty('--dur', Math.max(6, over / 30 + 4).toFixed(1) + 's'); }
      }
    },
    // Polls and predictions. Rebuilt when something structural changes; votes only move the bars, so they slide.
    drawVote(rec) {
      const it = rec.w.it, el = rec.inner, w = rec.w, now = Date.now();
      const v = (this.votes || []).filter((x) => (x.kind === 'poll' ? it.showPolls : it.showPredictions)
        && (x.state === 'open' || (x.state === 'locked' && it.keepLocked) || now < x.at + it.duration * 1000))
        .sort((a, b) => b.startedAt - a.startedAt)[0];
      if (!v) {
        if (w.vSig === 'none') return;
        if (w.vSig && el.querySelector('.sc-vote') && !w.vOut) { // leave with a short animation
          w.vOut = now;
          el.firstElementChild.className = 'sc-vote sc-card-leave';
          return;
        }
        if (w.vOut && now - w.vOut < 450) return;
        w.vOut = 0;
        w.vSig = 'none';
        el.innerHTML = this.mode === 'editor' ? '<div class="sc-ph">Polls and predictions appear here</div>' : '';
        return;
      }
      w.vOut = 0;
      const poll = v.kind === 'poll', total = v.options.reduce((n, o) => n + o.n, 0);
      const sig = JSON.stringify([it, v.id, v.title, v.state, v.options.map((o) => o.title)]);
      if (w.vSig !== sig) {
        const fresh = w.vId !== v.id || !el.querySelector('.sc-vote');
        w.vSig = sig;
        w.vId = v.id;
        const tag = v.state === 'locked' ? 'Betting closed' : v.state === 'canceled' ? 'Cancelled' : v.state === 'done' ? (poll ? 'Poll result' : 'Prediction result') : poll ? 'Poll' : 'Prediction';
        el.innerHTML = `<div class="sc-vote${fresh ? ' sc-in' : ''}${v.state === 'done' ? ' sc-vote-done' : ''}"><div class="sc-vote-head"><span>${tag}</span><span class="sc-vote-time"></span></div>
          <div class="sc-vote-title">${escHtml(v.title)}</div>${v.options.map((o) => `<div class="sc-vo${v.winners.includes(o.id) ? ' win' : ''}${o.color ? ' sc-vo-' + o.color : ''}"><i></i><span class="sc-vo-t">${escHtml(o.title)}</span><span class="sc-vo-n"></span><b></b></div>`).join('')}</div>`;
        // Many or long options: shrink until it fits the box.
        const card = el.firstElementChild;
        let k = 1;
        for (let n = 0; n < 5 && el.clientHeight && card.offsetHeight > el.clientHeight + 1 && k > 0.3; n++) { k = Math.max(0.3, k * Math.min(0.97, el.clientHeight / card.offsetHeight)); card.style.fontSize = k.toFixed(3) + 'em'; }
        void card.offsetWidth; // bars grow from where they start
        w.vNums = '';
      }
      const nums = v.options.map((o) => o.n).join();
      if (w.vNums !== nums) {
        w.vNums = nums;
        el.querySelectorAll('.sc-vo').forEach((row, i) => {
          const o = v.options[i], pct = total ? (o.n / total) * 100 : 0;
          row.querySelector('i').style.width = pct.toFixed(1) + '%';
          row.querySelector('b').textContent = Math.round(pct) + '%';
          row.querySelector('.sc-vo-n').textContent = it.showCounts ? short(o.n) + (poll ? '' : ' pts') : '';
        });
      }
      const left = v.state === 'open' && v.endsAt ? fmtTime(Math.ceil((v.endsAt - now) / 1000)) : v.state === 'canceled' ? 'points returned' : '';
      if (w.vLeft !== left || !el.querySelector('.sc-vote-time').textContent) { w.vLeft = left; el.querySelector('.sc-vote-time').textContent = left; }
    },
    preloadLooks(it) {
      for (const l of it.looks || []) {
        if (l.img && !this.preloaded.has(l.img)) {
          const el = isVideo(l.img) ? document.createElement('video') : new Image();
          if (isVideo(l.img)) { el.preload = 'auto'; el.muted = true; }
          el.src = l.img;
          this.preloaded.set(l.img, el);
        }
        if (l.snd && !this.preloaded.has(l.snd)) { const a = new Audio(l.snd); a.preload = 'auto'; this.preloaded.set(l.snd, a); }
      }
    },
    alertVolume(look) { return Math.min(1, Math.max(0, look.vol * this.master * (this.mode === 'editor' ? this.volumeScale : 1))); },
    // The next alert's sound replaces one that is still playing. Hidden widgets stay silent; so does the editor unless you listen in.
    alertSound(rec, look) {
      if (rec.w.sound) { rec.w.sound.pause(); rec.w.sound = null; }
      if (!look.snd || !rec.w.it.visible || (this.mode === 'editor' && !this.audio)) return;
      const a = rec.w.sound = new Audio(look.snd);
      a.volume = this.alertVolume(look);
      a.play().catch((e) => { if (e.name === 'NotAllowedError' && !this.audioBlocked) { this.audioBlocked = true; if (this.onMediaState) this.onMediaState(); } });
    },
    drawWidget(rec) {
      const it = rec.w.it, el = rec.inner, editor = this.mode === 'editor';
      if (it.widget === 'music') { this.drawSong(rec); return; }
      if (it.widget === 'tree') { this.drawTree(rec); return; }
      if (it.widget === 'poll') { this.drawVote(rec); this.ensureTimerTick(); return; }
      const sig = JSON.stringify([{ ...it, x: 0, y: 0, w: 0, h: 0, rotation: 0, opacity: 1, glide: 0, visible: true, name: '' }, rec.w.showing, it.widget === 'chat' ? this.chat.length && this.chat[this.chat.length - 1].id + this.chat.length : 0]);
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
          const body = l.parts.map((p) => (p.e ? (it.showEmotes ? (p.o && p.o.length ? `<span class="sc-stack"><img class="sc-emote" src="${escHtml(p.e)}" alt="${escHtml(p.c)}">${p.o.map((u) => `<img class="sc-emote" src="${escHtml(u)}" alt="">`).join('')}</span>` : `<img class="sc-emote" src="${escHtml(p.e)}" alt="${escHtml(p.c)}">`) : escHtml(p.c)) : escHtml(p.t))).join('');
          const fade = it.fadeAfter > 0 && !editor ? ` style="animation-delay:${Math.max(0, (l.at + it.fadeAfter * 1000 - now) / 1000).toFixed(2)}s"` : '';
          return `<div class="sc-line${fade ? ' sc-fading' : ''}"${fade}><span class="sc-name" style="color:${escHtml(l.color || nameColor(l.login))}">${escHtml(l.name)}</span>${l.action ? ' ' : '<span class="sc-colon">:</span> '}<span class="sc-msg${l.action ? ' sc-action' : ''}">${body}</span></div>`;
        }).join('');
        return;
      }
      if (it.widget === 'timer') {
        if (!el.querySelector('.sc-timer-time')) el.innerHTML = '<div class="sc-timer-label"></div><div class="sc-timer-time"></div>';
        rec.w.tLabel = rec.w.tText = null;
        this.tickTimer(rec);
        this.ensureTimerTick();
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
        const look = lookFor(it, card), vid = isVideo(look.img);
        el.innerHTML = `<div class="${cls} sc-an-${it.anim || 'pop'}${look.img ? ' sc-pic sc-pic-' + (it.picPos || 'above') : ''}" style="--pic:${Number(it.picSize) || 240}px">
          ${look.img ? (vid ? '<video class="sc-card-pic" playsinline loop></video>' : `<img class="sc-card-pic" src="${escHtml(look.img)}" alt="">`) : ''}
          <div class="sc-card-body"><div class="sc-card-title">${fillTemplate(look.text, card)}</div>${card.message ? `<div class="sc-card-text">${escHtml(card.message)}</div>` : ''}</div></div>`;
        const pic = el.querySelector('.sc-card-pic');
        if (pic) pic.addEventListener('error', () => pic.remove());
        if (vid) { // a video brings its own sound, unless the alert has one
          pic.muted = !!look.snd || !it.visible || (editor && !this.audio);
          pic.volume = this.alertVolume(look);
          pic.src = look.img;
          pic.play().catch(() => { pic.muted = true; pic.play().catch(() => {}); });
        }
      } else {
        const text = card.game || !/\{game\}/.test(it.soText) ? fillTemplate(it.soText, card) : '';
        el.innerHTML = `<div class="${cls} sc-so">${card.avatar ? `<img class="sc-avatar" src="${escHtml(card.avatar)}" alt="">` : ''}
          <div class="sc-so-body"><div class="sc-card-title">${fillTemplate(it.soTitle, card)}</div>${text ? `<div class="sc-card-text">${text}</div>` : ''}
          <div class="sc-card-link">twitch.tv/${escHtml(card.login)}</div></div></div>`;
      }
    },
  });

  // A bauble made from a group on the canvas: its parts (pictures, shapes, text, drawings) as one SVG that scales
  // with the bauble. art = { w, h, layers: [{ t, x, y, w, h, rot, o, fx, fy, ... }] } in the group's own pixels.
  // base: the app's path prefix for uploaded pictures (the viewer page needs it).
  let artSeq = 0;
  function baubleArt(art, base = '') {
    const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0), uid = 'sb' + (++artSeq) + '_';
    const W = Math.max(1, n(art.w)), H = Math.max(1, n(art.h));
    let defs = '', body = '';
    (art.layers || []).forEach((l, i) => {
      const w = Math.max(0.01, n(l.w)), h = Math.max(0.01, n(l.h));
      const tf = `translate(${n(l.x) + w / 2} ${n(l.y) + h / 2}) rotate(${n(l.rot)}) scale(${l.fx ? -1 : 1} ${l.fy ? -1 : 1}) translate(${-w / 2} ${-h / 2})`;
      let g = '';
      if (l.t === 'image') {
        const src = String(l.src || ''), href = src.startsWith('/') ? base + src : src;
        const par = { contain: 'xMidYMid meet', cover: 'xMidYMid slice' }[l.fit] || 'none';
        let clip = '';
        if (n(l.r) > 0) { defs += `<clipPath id="${uid}${i}"><rect width="${w}" height="${h}" rx="${n(l.r)}"/></clipPath>`; clip = ` clip-path="url(#${uid}${i})"`; }
        g = `<image href="${escHtml(href)}" width="${w}" height="${h}" preserveAspectRatio="${par}"${clip}/>`;
      } else if (l.t === 'shape') {
        const bw = n(l.bw), fill = rgba(l.fill || '#ffffff', l.fa == null ? 1 : n(l.fa)), stroke = bw ? ` stroke="${escHtml(l.bc || '#ffffff')}" stroke-width="${bw}"` : '';
        g = l.shape === 'ellipse'
          ? `<ellipse cx="${w / 2}" cy="${h / 2}" rx="${Math.max(0, w / 2 - bw / 2)}" ry="${Math.max(0, h / 2 - bw / 2)}" fill="${fill}"${stroke}/>`
          : `<rect x="${bw / 2}" y="${bw / 2}" width="${Math.max(0, w - bw)}" height="${Math.max(0, h - bw)}" rx="${n(l.r)}" fill="${fill}"${stroke}/>`;
      } else if (l.t === 'text') {
        const fs = Math.max(1, n(l.fs)), lh = fs * (n(l.lh) || 1.2), pad = n(l.pad), lines = String(l.text || '').split('\n');
        const total = lines.length * lh, y0 = l.va === 'top' ? pad : l.va === 'bottom' ? h - pad - total : (h - total) / 2;
        const x = l.al === 'left' ? pad : l.al === 'right' ? w - pad : w / 2, anchor = l.al === 'left' ? 'start' : l.al === 'right' ? 'end' : 'middle';
        const sw = n(l.sw);
        if (n(l.ba) > 0) g += `<rect width="${w}" height="${h}" rx="${n(l.r)}" fill="${rgba(l.bg || '#000000', n(l.ba))}"/>`;
        g += `<text font-family="${escHtml(fontStack(l.font))}" font-size="${fs}" font-weight="${escHtml(l.fw || '700')}" font-style="${l.it ? 'italic' : 'normal'}" fill="${escHtml(l.color || '#ffffff')}" text-anchor="${anchor}" letter-spacing="${n(l.ls)}"`
          + (sw ? ` stroke="${escHtml(l.sc || '#000000')}" stroke-width="${sw * 2}" paint-order="stroke" stroke-linejoin="round"` : '')
          + (l.sh ? ` style="filter:drop-shadow(0 ${Math.round(n(l.sb) / 3)}px ${n(l.sb) / 2}px ${escHtml(l.shc || '#000000')})"` : '') + '>'
          + lines.map((t, k) => `<tspan x="${x}" y="${y0 + k * lh + lh / 2}" dominant-baseline="central">${escHtml(t)}</tspan>`).join('') + '</text>';
      } else if (l.t === 'draw') {
        g = `<g transform="scale(${w / Math.max(1, n(l.nw))} ${h / Math.max(1, n(l.nh))})">`
          + (l.strokes || []).map((st) => `<path d="${strokePath(st.p || [])}" stroke="${escHtml(st.c)}" stroke-width="${n(st.w)}" stroke-opacity="${n(st.o)}" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`).join('') + '</g>';
      }
      body += `<g transform="${tf}" opacity="${l.o == null ? 1 : n(l.o)}">${g}</g>`;
    });
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" style="display:block;width:100%;height:auto;overflow:visible">${defs ? `<defs>${defs}</defs>` : ''}${body}</svg>`;
  }
  // A bauble on the tree: a picture (address) or a group (art). The fonts of its text are loaded too.
  function baubleHtml(b, base = '') {
    if (b && typeof b === 'object') { for (const l of b.layers || []) if (l.t === 'text') ensureFont(l.font); return baubleArt(b, base); }
    const src = String(b || '');
    return `<img src="${escHtml(src.startsWith('/') ? base + src : src)}" alt="" draggable="false">`;
  }

  global.SceneRenderer = SceneRenderer;
  global.SceneRenderer.baubleHtml = baubleHtml;
  // Which overlay shows an item: 'zone:<id>', 'tree' (the tree layer) or '' (the main one).
  // What is in a tree's zone goes wherever that tree goes.
  global.SceneRenderer.layerOf = (scene, it) => {
    const own = global.SceneRenderer.zoneOf(scene, it), isTree = (i) => i.type === 'widget' && i.widget === 'tree';
    if (own) return 'zone:' + own.id;
    if (isTree(it)) return it.ownLayer !== false ? 'tree' : '';
    const x = it.x + it.w / 2, y = it.y + it.h / 2;
    const z = (scene.zones || []).find((q) => q.tree && x >= q.x && x <= q.x + q.w && y >= q.y && y <= q.y + q.h);
    const tree = z && scene.items.find((i) => i.id === z.tree && isTree(i));
    return tree ? global.SceneRenderer.layerOf(scene, tree) : '';
  };
  // The zone with its own OBS overlay that an item belongs to (its centre is inside), or null. Such an item shows only there.
  global.SceneRenderer.zoneOf = (scene, it) => {
    const x = it.x + it.w / 2, y = it.y + it.h / 2;
    return (scene.zones || []).find((z) => z.overlay && !z.inbox && x >= z.x && x <= z.x + z.w && y >= z.y && y <= z.y + z.h) || null;
  };
  global.SceneRenderer.rgba = rgba;
  global.SceneRenderer.isVideo = isVideo;
})(window);
