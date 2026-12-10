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
      root.classList.add('sc-root', `sc-${this.mode}`);
    }

    render(items) {
      const seen = new Set();
      items.forEach((it, i) => {
        seen.add(it.id);
        let rec = this.els.get(it.id);
        if (!rec || rec.type !== it.type) {
          if (rec) rec.wrap.remove();
          rec = this.create(it);
          this.els.set(it.id, rec);
        }
        this.apply(rec, it, i);
      });
      for (const [id, rec] of this.els) {
        if (!seen.has(id)) {
          if (rec.type === 'video') { rec.inner.pause(); rec.inner.removeAttribute('src'); rec.inner.load(); }
          rec.wrap.remove();
          this.els.delete(id);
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
          break;
        case 'video':
          inner = document.createElement('video');
          inner.autoplay = true;
          inner.playsInline = true;
          inner.muted = true;
          inner.preload = 'auto';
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
      wrap.appendChild(inner);
      // Never re-order DOM nodes afterwards (that would restart videos and reload iframes): z-index does layering.
      this.root.appendChild(wrap);
      return { type: it.type, wrap, inner, last: {} };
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
          if (!v.muted) { v.muted = true; v.play().catch(() => {}); }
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
        case 'web': {
          if (L.url !== it.url || L.nonce !== it.nonce) {
            inner.src = it.url || 'about:blank';
            L.url = it.url;
            L.nonce = it.nonce;
          }
          rec.wrap.classList.toggle('sc-empty', !it.url);
          break;
        }
      }
    }
  }

  global.SceneRenderer = SceneRenderer;
  global.SceneRenderer.rgba = rgba;
})(window);
