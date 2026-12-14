/*
 * The front page at the domain root (lykai.dev): who you are, what you offer (commissions), examples of your work,
 * social links, and which Twitch channel the live badge watches. Parts without content are left out of the page.
 * Admins edit these at /admin; they are stored in landing.json in the data folder.
 */
'use strict';
const fill = (d) => `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="${d}"/></svg>`;
const line = (body) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
const SITES = [
  [/(^|\.)twitch\.tv$/, 'Twitch', fill('M11.571 4.714h1.715v5.143H11.57zm4.715 0H18v5.143h-1.714zM6 0L1.714 4.286v15.428h5.143V24l4.286-4.286h3.428L22.286 12V0zm14.571 11.143l-3.428 3.428h-3.429l-3 3v-3H6.857V1.714h13.714Z')],
  [/(^|\.)(youtube\.com|youtu\.be)$/, 'YouTube', fill('M23.498 6.186a3.016 3.016 0 0 0-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 0 0 .502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 0 0 2.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 0 0 2.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z')],
  [/(^|\.)(x\.com|twitter\.com)$/, 'X / Twitter', fill('M18.901 1.153h3.68l-8.04 9.19L24 22.846h-7.406l-5.8-7.584-6.638 7.584H.474l8.6-9.83L0 1.154h7.594l5.243 6.932ZM17.61 20.644h2.039L6.486 3.24H4.298Z')],
  [/(^|\.)bsky\.app$/, 'Bluesky', fill('M12 10.8c-1.087-2.114-4.046-6.053-6.798-7.995C2.566.944 1.561 1.266.902 1.565.139 1.908 0 3.08 0 3.768c0 .69.378 5.65.624 6.479.815 2.736 3.713 3.66 6.383 3.364-3.912.58-7.387 2.005-2.83 7.078 5.013 5.19 6.87-1.113 7.823-4.308.953 3.195 2.05 9.271 7.733 4.308 4.267-4.308 1.172-6.498-2.74-7.078 2.67.297 5.568-.628 6.383-3.364.246-.828.624-5.79.624-6.478 0-.69-.139-1.861-.902-2.206-.659-.298-1.664-.62-4.3 1.24C16.046 4.748 13.087 8.687 12 10.8Z')],
  [/(^|\.)(discord\.gg|discord\.com)$/, 'Discord', fill('M20.317 4.37a19.791 19.791 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028 14.09 14.09 0 0 0 1.226-1.994.076.076 0 0 0-.041-.106 13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128 10.2 10.2 0 0 0 .372-.292.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.299 12.299 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.839 19.839 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.03zM8.02 15.33c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.956 2.418-2.157 2.418zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.946 2.418-2.157 2.418z')],
  [/(^|\.)tiktok\.com$/, 'TikTok', fill('M12.525.02c1.31-.02 2.61-.01 3.91-.02.08 1.53.63 3.09 1.75 4.17 1.12 1.11 2.7 1.62 4.24 1.79v4.03c-1.44-.05-2.89-.35-4.2-.97-.57-.26-1.1-.59-1.62-.93-.01 2.92.01 5.84-.02 8.75-.08 1.4-.54 2.79-1.35 3.94-1.31 1.92-3.58 3.17-5.91 3.21-1.43.08-2.86-.31-4.08-1.03-2.02-1.19-3.44-3.37-3.65-5.71-.02-.5-.03-1-.01-1.49.18-1.9 1.12-3.72 2.58-4.96 1.66-1.44 3.98-2.13 6.15-1.72.02 1.48-.04 2.96-.04 4.44-.99-.32-2.15-.23-3.02.37-.63.41-1.11 1.04-1.36 1.75-.21.51-.15 1.07-.14 1.61.24 1.64 1.82 3.02 3.5 2.87 1.12-.01 2.19-.66 2.77-1.61.19-.33.4-.67.41-1.06.1-1.79.06-3.57.07-5.36.01-4.03-.01-8.05.02-12.07z')],
  [/(^|\.)instagram\.com$/, 'Instagram', line('<rect x="3" y="3" width="18" height="18" rx="5"/><circle cx="12" cy="12" r="4"/><path d="M17 7h.01"/>')],
  [/(^|\.)(t\.me|telegram\.me)$/, 'Telegram', line('<path d="M21 4 3 11l6 2.5L11.5 20l3-4 4.5 3z"/><path d="m9 13.5 7-5.5"/>')],
  [/(^|\.)(ko-fi\.com|buymeacoffee\.com)$/, 'Ko-fi', line('<path d="M4 8h13v7a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4zM17 9h1.5a2.5 2.5 0 0 1 0 5H17M8 2v2.5M12 2v2.5"/>')],
  [/(^|\.)throne\.com$/, 'Throne', line('<rect x="3" y="9" width="18" height="12" rx="1.5"/><path d="M12 9v12M3 14h18M12 9C9 9 7 8 7 5.8S10.5 3 12 9c1.5-6 5-5.4 5-3.2S15 9 12 9z"/>')],
  [/(^|\.)furaffinity\.net$/, 'FurAffinity', line('<path d="M12 12.5c-3 0-5.5 3-5.5 5.5 0 3 3.5 2 5.5 2s5.5 1 5.5-2c0-2.5-2.5-5.5-5.5-5.5z"/><path d="M8.5 4v3M15.5 4v3M4 9.5v2M20 9.5v2"/>')],
  [/(^|\.)github\.com$/, 'GitHub', line('<path d="m8 7-5 5 5 5M16 7l5 5-5 5"/>')],
];
const OTHER = line('<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>');
// What the page says until an admin saves it for the first time.
const OFFERS = [
  { title: 'Unity work', text: 'Help with your avatar or project in Unity: setting things up, changing them or fixing what is broken.' },
  { title: 'Simple Blender edits', text: 'Small changes to an avatar you already have, like removing, adding or adjusting parts.' },
  { title: 'Simple textures', text: 'New colours, markings and other simple texture changes for your avatar.' },
];
const HOW = 'Message me through one of my links at the top. Tell me which avatar or project it is and what you would like, and add pictures if you have some. I will tell you if I can do it and what it costs.';
const IMG = /^[a-f0-9]{24}\.(png|jpg|gif|webp)$/; // pictures of this page, in landing/ in the data folder
const EMAIL = /^[^\s@<>"'?&]+@[^\s@<>"'?&]+\.[^\s@<>"'?&]+$/;
const STATUS = { open: 'Commissions open', wait: 'Waiting list open', closed: 'Commissions closed' };
const TAGLINE = 'Cute Novabeast streaming on Twitch and making silly things for beans!';
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function site(url) {
  const host = new URL(url).hostname.toLowerCase();
  const s = SITES.find(([re]) => re.test(host));
  return s ? { name: s[1], icon: s[2] } : { name: host.replace(/^www\./, ''), icon: OTHER };
}
// Whatever comes in (the admin form, the file) as valid settings. Throws a readable error for a bad link when strict.
function clean(d, fallbackChannel, strict) {
  d = d && typeof d === 'object' ? d : {};
  const text = (v, max) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
  const channel = typeof d.channel === 'string' ? d.channel.trim().toLowerCase().replace(/^.*twitch\.tv\//, '').replace(/[^a-z0-9_]/g, '').slice(0, 25) : fallbackChannel;
  const links = [];
  for (const l of Array.isArray(d.links) ? d.links.slice(0, 20) : channel ? [{ url: `https://www.twitch.tv/${channel}` }] : []) {
    let raw = text(l && l.url, 500);
    if (!raw) continue;
    if (!/^[a-z][a-z0-9+.-]*:/i.test(raw)) raw = 'https://' + raw;
    let u = null;
    try { u = new URL(raw); } catch { /* below */ }
    if (!u || u.protocol !== 'https:' || !u.hostname.includes('.') || u.username) {
      if (strict) throw Object.assign(new Error(`“${raw.slice(0, 80)}” is not a web address that starts with https://`), { status: 400 });
      continue;
    }
    links.push({ url: u.href, label: text(l.label, 30) });
  }
  const long = (v, max) => (typeof v === 'string' ? v.replace(/\r/g, '').trim().slice(0, max) : '');
  const img = (v) => (typeof v === 'string' && IMG.test(v) ? v : '');
  const rows = (v, max, make) => (Array.isArray(v) ? v.slice(0, max).filter((x) => x && typeof x === 'object').map(make) : []);
  // Where orders go: a web address, or an e-mail address.
  let order = text(d.order, 500);
  if (order && !EMAIL.test(order)) {
    let u = null;
    try { u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(order) ? order : 'https://' + order); } catch { /* below */ }
    if (u && u.protocol === 'https:' && u.hostname.includes('.') && !u.username) order = u.href;
    else if (strict) throw Object.assign(new Error(`“${order.slice(0, 80)}” is not an e-mail address or a web address that starts with https://`), { status: 400 });
    else order = '';
  }
  return {
    tagline: text(d.tagline, 160) || TAGLINE, channel, links,
    about: long(d.about, 2000),
    status: STATUS[d.status] ? d.status : '',
    slots: text(d.slots, 80),
    offers: rows(d.offers === undefined ? OFFERS : d.offers, 12, (o) => ({ title: text(o.title, 60), price: text(o.price, 40), text: long(o.text, 600), img: img(o.img) })).filter((o) => o.title || o.text || o.img),
    order, how: long(d.how === undefined ? HOW : d.how, 1500), terms: long(d.terms, 6000),
    work: rows(d.work, 40, (w) => ({ title: text(w.title, 80), img: img(w.img) })).filter((w) => w.img),
  };
}
const images = (d) => [...d.offers, ...d.work].map((x) => x.img).filter(Boolean);
const paras = (s) => s.split(/\n{2,}/).map((p) => `<p>${esc(p.trim()).replace(/\n/g, '<br>')}</p>`).join('');
function html(d, base = '') {
  const pic = (f) => `${base}/landing/img/${f}`;
  const hasComm = !!(d.offers.length || d.how || d.status || d.order || d.terms);
  const orderable = d.order && d.status !== 'closed';
  const href = EMAIL.test(d.order) ? 'mailto:' + d.order : d.order;
  const button = orderable ? `<a class="go" href="${esc(href)}"${EMAIL.test(d.order) ? '' : ' target="_blank" rel="noopener"'}>${d.status === 'wait' ? 'Join the waiting list' : 'Request a commission'}</a>` : '';
  return {
    NAV: (hasComm ? '<a href="#commissions">Commissions</a>' : '') + (d.work.length ? '<a href="#work">Work</a>' : ''),
    ABOUT: d.about ? `<div class="about">${paras(d.about)}</div>` : '',
    COMMISSIONS: !hasComm ? '' : `<section id="commissions">
    <div class="sec-head"><h2>Commissions</h2>${d.status ? `<span class="status ${d.status}"><i></i>${STATUS[d.status]}${d.slots ? ` · ${esc(d.slots)}` : ''}</span>` : ''}</div>
    ${d.offers.length ? `<div class="offers${d.offers.some((o) => o.img) ? '' : ' plain'}">${d.offers.map((o) => `<article class="offer">${o.img ? `<img src="${pic(o.img)}" alt="" loading="lazy">` : ''}<div class="offer-in"><h3>${esc(o.title)}</h3>${o.text ? paras(o.text) : ''}${o.price ? `<b class="price">${esc(o.price)}</b>` : ''}</div></article>`).join('')}</div>` : ''}
    ${d.how || button ? `<div class="order"><div>${d.how ? `<h3>How to order</h3>${paras(d.how)}` : ''}</div>${button}</div>` : ''}
    ${d.terms ? `<details class="terms"><summary>Terms</summary>${paras(d.terms)}</details>` : ''}
  </section>`,
    WORK: !d.work.length ? '' : `<section id="work">
    <div class="sec-head"><h2>Work</h2></div>
    <div class="work">${d.work.map((w) => `<button type="button" data-full="${pic(w.img)}" data-title="${esc(w.title)}"><img src="${pic(w.img)}" alt="${esc(w.title || 'Example of my work')}" loading="lazy">${w.title ? `<span>${esc(w.title)}</span>` : ''}</button>`).join('')}</div>
  </section>`,
    TAGLINE: esc(d.tagline),
    LINKS: d.links.map((l) => { const s = site(l.url), tw = s.name === 'Twitch'; return `<a class="soc${tw ? ' tw' : ''}" href="${esc(l.url)}" target="_blank" rel="me noopener">${s.icon}<span>${esc(l.label || s.name)}</span></a>`; }).join('\n      '),
  };
}
module.exports = { clean, html, site, images, IMG };
