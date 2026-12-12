/*
 * Backups window (account menu): automatic and saved versions of the whole canvas, with Restore.
 */
(() => {
  'use strict';
  const SC = window.SC;
  const $ = (s, r = document) => r.querySelector(s);
  const esc = SC.esc;
  const I = (n, s = 14) => window.icon(n, s);
  const api = async (p, method = 'GET', body) => {
    const r = await fetch(SC.apiBase() + '/backups' + p, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body && JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'That did not work');
    return j;
  };
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const time = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  function day(t) {
    const start = (d) => new Date(d).setHours(0, 0, 0, 0);
    const n = Math.round((start(Date.now()) - start(t)) / 86400e3);
    return n === 0 ? 'Today' : n === 1 ? 'Yesterday' : new Date(t).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' });
  }
  const title = (e) => (e.kind === 'manual' ? (e.name ? esc(e.name) : 'Saved backup') : e.kind === 'restore' ? 'Before a restore' : `Before ${esc(e.by)} edited`);
  const row = (e, can) => `<div class="bk-row" data-id="${esc(e.id)}"><span class="bk-ic">${I(e.kind === 'manual' ? 'star' : e.kind === 'restore' ? 'undo' : 'clock', 15)}</span>
    <span class="bk-txt"><b>${title(e)}</b><small>${time(e.at)} · ${plural(e.items, 'item')}${e.scenes ? ` · ${plural(e.scenes, 'scene')}` : ''}${e.kind === 'manual' && e.by ? ` · by ${esc(e.by)}` : ''}</small></span>
    ${can ? `<button class="btn small" data-bk="restore">Restore</button><button class="btn small icon" data-bk="export" title="Export this backup to a file" aria-label="Export this backup to a file">${I('download', 14)}</button><button class="btn small icon danger" data-bk="delete" title="Delete this backup" aria-label="Delete this backup">${I('trash', 14)}</button>` : ''}</div>`;

  function open() {
    $('#usermenu').hidden = true;
    let entries = [], can = false, media = { files: 0, bytes: 0 };
    const done = SC.modal({
      title: 'Backups',
      body: `<div class="bk"><p class="note">Horizyx keeps your canvas as it was before each round of edits: every version for 2 hours, then hourly for 2 days, then daily for 30 days. Saved backups stay until you delete them.</p>
        <div class="bk-save"><input type="text" id="bk-name" maxlength="60" placeholder="Name (optional), e.g. Before the redesign" spellcheck="false"><button class="btn small primary" data-bk="save">${I('plus', 14)}<span>Save a backup now</span></button></div>
        <div class="bk-file" hidden><button class="btn small" data-bk="export-now">${I('download', 14)}<span>Export canvas to a file…</span></button><button class="btn small" data-bk="import">${I('upload', 14)}<span>Load from a file…</span></button><input type="file" accept=".zip,.json" hidden></div>
        <div class="bk-list"><p class="note">Loading…</p></div></div>`,
      buttons: [{ label: 'Close' }],
    });
    const back = [...document.querySelectorAll('.modal-back')].pop();
    const listEl = $('.bk-list', back);
    const show = () => {
      let last = '';
      listEl.innerHTML = entries.length ? entries.map((e) => { const d = day(e.at), head = d !== last ? `<h4>${esc(d)}</h4>` : ''; last = d; return head + row(e, can); }).join('')
        : '<p class="note">No backups yet. The first one is made the next time someone edits this canvas.</p>';
      if (!can && entries.length) listEl.insertAdjacentHTML('afterbegin', '<p class="note">Only the owner of this canvas can restore or delete backups.</p>');
    };
    const load = () => api('').then((j) => { entries = j.entries; can = j.canRestore; media = j.media; $('.bk-file', back).hidden = !can; show(); }).catch((e) => { listEl.innerHTML = `<p class="note">${esc(e.message)}</p>`; });
    const save = async (btn) => {
      btn.disabled = true;
      try {
        SC.flush(); // edits made a moment ago belong in it
        await new Promise((r) => setTimeout(r, 150));
        await api('', 'POST', { name: $('#bk-name', back).value });
        $('#bk-name', back).value = '';
        SC.toast('Backup saved', 'info', 2000);
        await load();
      } catch (e) { SC.toast(e.message, 'error'); }
      btn.disabled = false;
    };
    $('#bk-name', back).addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); save($('[data-bk=save]', back)); } });
    back.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-bk]');
      if (!b) return;
      if (b.dataset.bk === 'save') { save(b); return; }
      if (b.dataset.bk === 'export-now') { exportFile(null); return; }
      if (b.dataset.bk === 'import') { fileEl.click(); return; }
      const entry = entries.find((x) => x.id === b.closest('.bk-row').dataset.id);
      if (!entry) return;
      const when = `${day(entry.at)}, ${time(entry.at)}`;
      if (b.dataset.bk === 'export') { exportFile(entry); return; }
      if (b.dataset.bk === 'delete') {
        const ok = await SC.modal({ title: 'Delete this backup?', body: `<p>${title(entry)} (${esc(when)}). This can't be undone. Your canvas doesn't change.</p>`, buttons: [{ label: 'Cancel' }, { label: 'Delete backup', primary: true, value: () => true }] });
        if (ok) api('/' + entry.id, 'DELETE').then(load).catch((err) => SC.toast(err.message, 'error'));
        return;
      }
      restore(entry);
    });
    async function restore(entry) {
      const when = `${day(entry.at)}, ${time(entry.at)}`;
      const ok = await SC.modal({ title: 'Restore this backup?', body: `<p><b>${title(entry)}</b> (${esc(when)})</p><p>The whole canvas goes back to this version, also on stream: items, scenes, zones, triggers and Studio sounds. What you have now is saved as a backup first, so you can go back.</p>`,
        buttons: [{ label: 'Cancel' }, { label: 'Restore', primary: true, value: () => true }] });
      if (!ok) return;
      SC.flush();
      await new Promise((r) => setTimeout(r, 150));
      api(`/${entry.id}/restore`, 'POST').then((r) => {
        back._close(null);
        if (r.missing) SC.toast(`${plural(r.missing, 'file')} from this backup ${r.missing === 1 ? 'was' : 'were'} deleted from the Library since, so ${r.missing === 1 ? 'it is' : 'they are'} missing.`, 'warn', 9000);
      }).catch((err) => SC.toast(err.message, 'error'));
    }
    async function exportFile(entry) {
      const size = media.bytes >= 1048576 ? `${Math.round(media.bytes / 1048576)} MB` : `${Math.max(1, Math.round(media.bytes / 1024))} KB`;
      const r = await SC.modal({
        title: entry ? 'Export this backup' : 'Export your canvas',
        body: `<label class="row check"><input type="radio" name="bk-what" value="0" ${media.files ? '' : 'checked'}> Design only (small file)</label>
          <label class="row check"><input type="radio" name="bk-what" value="1" ${media.files ? 'checked' : 'disabled'}> Design and all media in your Library (${media.files ? `${plural(media.files, 'file')}, ${size}` : 'it is empty'})</label>
          <p class="note">Design only needs the media to still be in your Library when you load it again. With media, the .zip is a full copy; you can also open it to get your files out.</p>
          <p class="note"><b>Keep the file private.</b> It includes your browser source links, and some of those (alerts, for example) work like a password.</p>`,
        buttons: [{ label: 'Cancel' }, { label: 'Export', primary: true, value: (root) => ({ media: $('input[name=bk-what]:checked', root).value }) }],
      });
      if (!r) return;
      if (!entry) { SC.flush(); await new Promise((x) => setTimeout(x, 150)); }
      const a = document.createElement('a');
      a.href = `${SC.apiBase()}/backups/${entry ? entry.id : 'now'}/export?media=${r.media}`;
      a.download = '';
      document.body.appendChild(a);
      a.click();
      a.remove();
      SC.toast('Your download is starting', 'info', 2500);
    }
    const fileEl = $('.bk-file input', back);
    fileEl.addEventListener('change', () => {
      const f = fileEl.files[0];
      fileEl.value = '';
      if (!f) return;
      const btn = $('[data-bk=import]', back);
      btn.disabled = true;
      const t = SC.toast(`Loading ${f.name}…`, 'info', 0, true);
      const xhr = new XMLHttpRequest();
      xhr.open('POST', SC.apiBase() + '/backups/import');
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = (e) => { if (e.lengthComputable) t.progress(e.loaded / e.total); };
      const finish = (msg) => { t.close(); btn.disabled = false; if (msg) SC.toast(msg, 'error', 7000); };
      xhr.onerror = () => finish('The connection was lost while loading the file');
      xhr.onload = async () => {
        let j = {};
        try { j = JSON.parse(xhr.responseText); } catch { /* ignore */ }
        if (xhr.status !== 200) { finish(j.error || 'That did not work'); return; }
        finish();
        SC.toast(`Loaded${j.added ? `, with ${plural(j.added, 'file')} added to your Library` : ''}. It is in your list of backups.`, 'info', 5000);
        await load();
        const entry = entries.find((x) => x.id === j.id);
        if (entry && document.contains(back)) restore(entry);
      };
      xhr.send(f);
    });
    load();
    return done;
  }
  $('#menu-backups').addEventListener('click', open);

  const prevEvent = SC.onEvent;
  SC.onEvent = (msg) => {
    if (msg.type === 'restored') {
      SC.clearHistory(); // undo steps from before the restore no longer fit
      SC.toast(`${msg.by} restored a backup of this canvas`, 'info', 4000);
    }
    if (prevEvent) prevEvent(msg);
  };
})();
