// DeepPipe — Document Ingestion & AI Search Pipeline - Copyright © Jinan Kordab 2026
/**
 * DeepPipe console — client application.
 *
 * Vanilla ES module (no build step). Talks to the local REST API exposed by
 * server.mjs and drives three views: Search, Upload, and Library.
 */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const api = {
  async stats() { return (await fetch('/api/stats')).json(); },
  async documents(limit = 100, offset = 0) {
    return (await fetch(`/api/documents?limit=${limit}&offset=${offset}`)).json();
  },
  async document(id) { return (await fetch(`/api/documents/${id}`)).json(); },
  async documentText(id) { return (await fetch(`/api/documents/${id}/text`)).json(); },
  async remove(id) { return (await fetch(`/api/documents/${id}`, { method: 'DELETE' })).json(); },
  async search(q, opts = {}) {
    const p = new URLSearchParams({ q, limit: opts.limit ?? 20, offset: opts.offset ?? 0, snippets: 'true' });
    return (await fetch(`/api/search?${p}`)).json();
  },
  async ingest(file) {
    const res = await fetch(`/api/ingest?name=${encodeURIComponent(file.name)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: await file.arrayBuffer(),
    });
    return res.json();
  },
  async chatHealth() { return (await fetch('/api/chat/health')).json(); },
};

/* ---- helpers -------------------------------------------------------------- */
const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Renders [bracketed] highlight markers from the snippet builder as <mark>. */
function renderSnippet(raw) {
  let html = '';
  let i = 0;
  while (i < raw.length) {
    const open = raw.indexOf('[', i);
    if (open === -1) { html += escapeHtml(raw.slice(i)); break; }
    const close = raw.indexOf(']', open);
    if (close === -1) { html += escapeHtml(raw.slice(i)); break; }
    html += escapeHtml(raw.slice(i, open));
    html += `<mark>${escapeHtml(raw.slice(open + 1, close))}</mark>`;
    i = close + 1;
  }
  return html;
}

const fmtBytes = (n) => {
  if (n == null) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
};
const fmtNum = (n) => (n == null ? '—' : n.toLocaleString());
const langName = (code) => {
  if (!code || code === 'und') return null;
  try { return new Intl.DisplayNames(['en'], { type: 'language' }).of(code) ?? code; }
  catch { return code; }
};

/* ---- toasts --------------------------------------------------------------- */
const ICONS = {
  ok: '<path d="M20 6 9 17l-5-5"/>',
  err: '<circle cx="12" cy="12" r="10"/><path d="m15 9-6 6M9 9l6 6"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
};
function toast(message, kind = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.innerHTML = `<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONS[kind]}</svg><span>${escapeHtml(message)}</span>`;
  $('#toasts').appendChild(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 320); }, 3600);
}

/* ---- view routing --------------------------------------------------------- */
function showView(name) {
  $$('.rail-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
  $$('.view').forEach((v) => v.classList.toggle('active', v.dataset.view === name));
  if (name === 'library') loadLibrary();
  if (name === 'chat') setTimeout(() => $('#chatInput')?.focus(), 50);
}
$$('.rail-btn').forEach((b) => b.addEventListener('click', () => showView(b.dataset.view)));

/* ---- stats ---------------------------------------------------------------- */
async function refreshStats() {
  try {
    const { documentCount } = await api.stats();
    $('#railCount').textContent = fmtNum(documentCount);
    return documentCount;
  } catch { $('#railCount').textContent = '0'; return 0; }
}

/* ===========================================================================
   SEARCH
   =========================================================================== */
const searchForm = $('#searchForm');
const searchInput = $('#searchInput');
const resultsEl = $('#results');
const resultMeta = $('#resultMeta');
const searchEmpty = $('#searchEmpty');
let searchTimer;

searchInput.addEventListener('input', () => {
  $('#searchClear').hidden = searchInput.value.length === 0;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(runSearch, 280);
});
searchForm.addEventListener('submit', (e) => { e.preventDefault(); clearTimeout(searchTimer); runSearch(); });
$('#searchClear').addEventListener('click', () => {
  searchInput.value = ''; $('#searchClear').hidden = true; resultsEl.innerHTML = '';
  resultMeta.hidden = true; searchEmpty.hidden = false; searchInput.focus();
});
$$('.chip').forEach((c) => c.addEventListener('click', () => {
  searchInput.value = c.dataset.q; $('#searchClear').hidden = false; runSearch(); searchInput.focus();
}));

async function runSearch() {
  const q = searchInput.value.trim();
  if (!q) { resultsEl.innerHTML = ''; resultMeta.hidden = true; searchEmpty.hidden = false; return; }
  searchEmpty.hidden = true;
  let data;
  try { data = await api.search(q); }
  catch { toast('Search request failed', 'err'); return; }

  if (data.error) {
    resultMeta.hidden = true;
    resultsEl.innerHTML = `<div class="empty small"><h3>Query problem</h3><p>${escapeHtml(data.error.message)}</p></div>`;
    return;
  }

  resultMeta.hidden = false;
  resultMeta.innerHTML = data.totalHits === 0
    ? `No matches for <b>${escapeHtml(q)}</b>`
    : `<b>${fmtNum(data.totalHits)}</b> result${data.totalHits === 1 ? '' : 's'} · ${data.elapsedMs.toFixed(2)} ms`;

  if (data.totalHits === 0) {
    resultsEl.innerHTML = `<div class="empty small"><h3>Nothing found</h3><p>Try a different term, or remove field filters.</p></div>`;
    return;
  }

  const maxScore = Math.max(...data.hits.map((h) => h.score), 0.0001);
  resultsEl.innerHTML = data.hits.map((h, idx) => {
    const pct = Math.max(8, Math.round((h.score / maxScore) * 100));
    const snippet = h.snippet ? renderSnippet(h.snippet) : '<em style="color:var(--text-faint)">No preview available</em>';
    return `
      <article class="result-card" data-id="${h.documentId}" style="animation-delay:${idx * 35}ms">
        <div class="rc-top">
          <span class="rc-title">${escapeHtml(h.title || h.sourcePath || 'Untitled')}</span>
        </div>
        <p class="rc-snippet">${snippet}</p>
        <div class="rc-foot">
          <span class="path">${escapeHtml(h.sourcePath || '')}</span>
          <span class="score-pill"><span class="score-bar"><i style="width:${pct}%"></i></span>${h.score.toFixed(3)}</span>
        </div>
      </article>`;
  }).join('');

  $$('.result-card', resultsEl).forEach((card) =>
    card.addEventListener('click', () => openDrawer(Number(card.dataset.id))));
}

/* ===========================================================================
   UPLOAD
   =========================================================================== */
const dropzone = $('#dropzone');
const fileInput = $('#fileInput');
const queue = $('#queue');

dropzone.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } });
fileInput.addEventListener('change', () => { handleFiles([...fileInput.files]); fileInput.value = ''; });

['dragenter', 'dragover'].forEach((ev) => dropzone.addEventListener(ev, (e) => {
  e.preventDefault(); dropzone.classList.add('drag');
}));
['dragleave', 'drop'].forEach((ev) => dropzone.addEventListener(ev, (e) => {
  e.preventDefault(); if (ev !== 'dragleave' || e.target === dropzone) dropzone.classList.remove('drag');
}));
dropzone.addEventListener('drop', (e) => { if (e.dataTransfer?.files?.length) handleFiles([...e.dataTransfer.files]); });

const FILE_ICON = '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>';

async function handleFiles(files) {
  for (const file of files) {
    const row = document.createElement('div');
    row.className = 'q-item';
    row.innerHTML = `
      <div class="q-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${FILE_ICON}</svg></div>
      <div class="q-main">
        <div class="q-name">${escapeHtml(file.name)}</div>
        <div class="q-sub"><span class="s-text">Extracting…</span></div>
        <div class="q-track"><i></i></div>
      </div>
      <div class="q-status"><span class="spinner"></span></div>`;
    queue.prepend(row);
    const track = $('.q-track i', row);
    requestAnimationFrame(() => { track.style.width = '70%'; });

    try {
      const data = await api.ingest(file);
      if (data.error) {
        finishRow(row, 'err', data.error.message);
      } else {
        const r = data.result;
        const lang = langName(r.language);
        const parts = [
          `<span class="badge fmt">${escapeHtml(r.format)}</span>`,
          lang ? `<span class="badge lang">${escapeHtml(lang)}</span>` : '',
          `${fmtNum(r.wordCount)} words`,
          `${r.chunkCount} chunk${r.chunkCount === 1 ? '' : 's'}`,
        ].filter(Boolean).join(' ');
        finishRow(row, r.deduplicated ? 'dup' : 'ok', parts);
      }
    } catch {
      finishRow(row, 'err', 'Upload failed');
    }
  }
  refreshStats();
}

function finishRow(row, kind, detail) {
  const track = $('.q-track i', row);
  const sub = $('.q-sub', row);
  const status = $('.q-status', row);
  track.style.width = '100%';
  sub.innerHTML = detail;
  if (kind === 'ok') {
    track.style.background = 'linear-gradient(90deg,var(--good),#10b981)';
    status.innerHTML = '<span class="badge good">Indexed</span>';
  } else if (kind === 'dup') {
    track.style.background = 'var(--line)';
    status.innerHTML = '<span class="badge warn">Duplicate</span>';
  } else {
    track.style.background = 'linear-gradient(90deg,var(--bad),#ef4444)';
    status.innerHTML = '<span class="badge bad">Failed</span>';
  }
}

/* ===========================================================================
   LIBRARY
   =========================================================================== */
const libBody = $('#libBody');
const libEmpty = $('#libEmpty');
$('#refreshLib').addEventListener('click', loadLibrary);

async function loadLibrary() {
  const count = await refreshStats();
  $('#statCards').innerHTML = `
    <div class="stat-card"><div class="n">${fmtNum(count)}</div><div class="l">Documents</div></div>`;

  let data;
  try { data = await api.documents(200); } catch { toast('Could not load library', 'err'); return; }
  const docs = data.documents ?? [];

  const fmtCounts = docs.reduce((m, d) => (m[d.format] = (m[d.format] || 0) + 1, m), {});
  const topFmt = Object.entries(fmtCounts).sort((a, b) => b[1] - a[1])[0];
  if (topFmt) {
    $('#statCards').innerHTML += `
      <div class="stat-card"><div class="n">${Object.keys(fmtCounts).length}</div><div class="l">Formats</div></div>
      <div class="stat-card"><div class="n">${escapeHtml(topFmt[0])}</div><div class="l">Most common</div></div>`;
  }

  libEmpty.hidden = docs.length > 0;
  $('#libTable').style.display = docs.length > 0 ? '' : 'none';

  libBody.innerHTML = docs.map((d) => {
    const lang = langName(d.lang);
    const statusBadge = d.status === 'indexed'
      ? '<span class="badge good">Indexed</span>'
      : d.status === 'failed'
        ? '<span class="badge bad">Failed</span>'
        : `<span class="badge dot">${escapeHtml(d.status)}</span>`;
    return `
      <tr data-id="${d.id}">
        <td><div class="doc-cell"><span class="t">${escapeHtml(d.title || d.fileName)}</span>
          <span class="s">${escapeHtml(d.filePath || d.fileName)}</span></div></td>
        <td><span class="badge fmt">${escapeHtml(d.format)}</span></td>
        <td>${lang ? `<span class="badge lang">${escapeHtml(lang)}</span>` : '<span style="color:var(--text-faint)">—</span>'}</td>
        <td>${fmtNum(d.wordCount)}</td>
        <td>${fmtBytes(d.fileSize)}</td>
        <td>${statusBadge}</td>
        <td><button class="del-btn" data-del="${d.id}" title="Delete">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m3 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/></svg>
        </button></td>
      </tr>`;
  }).join('');

  $$('#libBody tr').forEach((tr) => tr.addEventListener('click', (e) => {
    if (e.target.closest('[data-del]')) return;
    openDrawer(Number(tr.dataset.id));
  }));
  $$('#libBody [data-del]').forEach((btn) => btn.addEventListener('click', async (e) => {
    e.stopPropagation();
    await deleteDoc(Number(btn.dataset.del));
  }));
}

async function deleteDoc(id) {
  try {
    const res = await api.remove(id);
    if (res.ok) { toast('Document removed', 'ok'); loadLibrary(); closeDrawer(); }
    else toast('Delete failed', 'err');
  } catch { toast('Delete failed', 'err'); }
}

/* ===========================================================================
   DETAIL DRAWER
   =========================================================================== */
const drawer = $('#drawer');
const scrim = $('#drawerScrim');
$('#drawerClose').addEventListener('click', closeDrawer);
scrim.addEventListener('click', closeDrawer);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDrawer(); });

async function openDrawer(id) {
  scrim.hidden = false; drawer.hidden = false; drawer.setAttribute('aria-hidden', 'false');
  requestAnimationFrame(() => drawer.classList.add('open'));
  $('#drawerBody').innerHTML = '<div style="display:grid;place-items:center;padding:60px"><span class="spinner"></span></div>';

  const [{ document: d }, textRes] = await Promise.all([
    api.document(id).catch(() => ({ document: null })),
    api.documentText(id).catch(() => ({ text: '' })),
  ]);
  if (!d) { $('#drawerBody').innerHTML = '<div class="empty small"><h3>Not found</h3></div>'; return; }

  $('#drawerFormat').textContent = d.format;
  $('#drawerTitle').textContent = d.title || d.fileName;
  const lang = langName(d.lang);
  const text = (textRes.text || '').slice(0, 4000);

  const item = (k, v, mono) => v ? `<div class="meta-item"><div class="k">${k}</div><div class="v ${mono ? 'mono' : ''}">${escapeHtml(v)}</div></div>` : '';

  $('#drawerBody').innerHTML = `
    <div class="meta-grid">
      ${item('Author', d.author)}
      ${item('Language', lang)}
      ${item('Format', d.format)}
      ${item('Words', fmtNum(d.wordCount))}
      ${item('Size', fmtBytes(d.fileSize))}
      ${item('Status', d.status)}
      ${item('Subject', d.subject)}
      <div class="meta-item full"><div class="k">Source</div><div class="v mono">${escapeHtml(d.filePath || d.fileName)}</div></div>
      <div class="meta-item full"><div class="k">Content hash</div><div class="v mono">${escapeHtml(d.fileHash || '')}</div></div>
    </div>
    ${text ? `<div class="drawer-section-h">Extracted text</div><div class="text-preview">${escapeHtml(text)}${textRes.text && textRes.text.length > 4000 ? '\n\n…' : ''}</div>` : ''}
    <div class="drawer-actions">
      <button class="btn-danger" id="drawerDelete">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m3 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/></svg>
        Remove from index
      </button>
    </div>`;
  $('#drawerDelete').addEventListener('click', () => deleteDoc(id));
}

function closeDrawer() {
  drawer.classList.remove('open'); scrim.hidden = true; drawer.setAttribute('aria-hidden', 'true');
  setTimeout(() => { if (!drawer.classList.contains('open')) drawer.hidden = true; }, 360);
}

/* ===========================================================================
   CHAT  (retrieval-augmented, streaming)
   =========================================================================== */
const chatPane = $('#chatPane');
const chatForm = $('#chatForm');
const chatInput = $('#chatInput');
const chatSend = $('#chatSend');
const chatWelcome = $('#chatWelcome');
const chatBanner = $('#chatBanner');

const SUGGESTIONS = [
  'Summarize the key points across my documents',
  'What does it say about deductibles?',
  'List the main topics covered',
];
const ASSISTANT_AVATAR = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2M20 14h2M15 13v2M9 13v2"/></svg>';

let chatHistory = [];   // [{ role, content }]
let chatBusy = false;

/** Renders the suggestion chips and configuration banner. */
async function initChat() {
  $('#chatSuggestions').innerHTML = SUGGESTIONS
    .map((s) => `<button class="chat-suggestion">${escapeHtml(s)}</button>`).join('');
  $$('.chat-suggestion').forEach((b) =>
    b.addEventListener('click', () => { chatInput.value = b.textContent; sendChat(); }));

  try {
    const health = await api.chatHealth();
    if (health.configured) {
      chatBanner.hidden = true;
    } else {
      chatBanner.hidden = false;
      chatBanner.innerHTML =
        '<svg class="ic" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;color:var(--accent)"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/></svg>' +
        '<span><b>Extractive mode.</b> Answers are composed directly from retrieved passages. ' +
        'To enable full AI generation, set <code>DEEPPIPE_LLM_API_KEY</code> ' +
        '(and optionally <code>DEEPPIPE_LLM_MODEL</code>, <code>DEEPPIPE_LLM_BASE_URL</code>) and restart the server.</span>';
    }
  } catch { chatBanner.hidden = true; }
}

/** Auto-grows the composer textarea up to its max height. */
chatInput.addEventListener('input', () => {
  chatInput.style.height = 'auto';
  chatInput.style.height = `${Math.min(chatInput.scrollHeight, 180)}px`;
});
chatInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendChat(); }
});
chatForm.addEventListener('submit', (e) => { e.preventDefault(); sendChat(); });
$('#chatClear').addEventListener('click', () => {
  chatHistory = [];
  $$('.msg', chatPane).forEach((m) => m.remove());
  chatWelcome.hidden = false;
  chatInput.value = ''; chatInput.style.height = 'auto'; chatInput.focus();
});

/** Appends a message shell and returns its text + container elements. */
function appendMessage(role) {
  chatWelcome.hidden = true;
  const el = document.createElement('div');
  el.className = `msg ${role}`;
  el.innerHTML = `
    <div class="msg-avatar">${role === 'assistant' ? ASSISTANT_AVATAR : 'You'}</div>
    <div class="msg-body">
      <div class="msg-role">${role === 'assistant' ? 'DeepPipe Assistant' : 'You'}</div>
      <div class="msg-text"></div>
    </div>`;
  chatPane.appendChild(el);
  chatPane.scrollTop = chatPane.scrollHeight;
  return { el, text: $('.msg-text', el), body: $('.msg-body', el) };
}

/** Sends the composer's question and streams a grounded answer. */
async function sendChat() {
  if (chatBusy) return;
  const question = chatInput.value.trim();
  if (!question) return;

  appendMessage('user').text.textContent = question;
  chatHistory.push({ role: 'user', content: question });
  chatInput.value = ''; chatInput.style.height = 'auto';

  chatBusy = true; chatSend.disabled = true;
  const assistant = appendMessage('assistant');
  assistant.text.innerHTML = '<div class="typing"><span></span><span></span><span></span></div>';

  let answer = '';
  let sources = [];
  let started = false;

  try {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question, history: chatHistory.slice(0, -1) }),
    });

    if (!res.ok || !res.body) {
      let message = `Request failed (HTTP ${res.status})`;
      try { const j = await res.json(); message = j.error?.message ?? message; } catch { /* noop */ }
      assistant.text.innerHTML = `<span style="color:var(--bad)">${escapeHtml(message)}</span>`;
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let sep;
      while ((sep = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        const line = frame.split('\n').find((l) => l.startsWith('data:'));
        if (!line) continue;
        let evt;
        try { evt = JSON.parse(line.slice(5).trim()); } catch { continue; }

        if (evt.type === 'sources') {
          sources = evt.sources ?? [];
          assistant.el.dataset.sources = JSON.stringify(sources);
        } else if (evt.type === 'token') {
          if (!started) { assistant.text.innerHTML = ''; started = true; }
          answer += evt.value;
          assistant.text.innerHTML = renderAnswer(answer);
          chatPane.scrollTop = chatPane.scrollHeight;
        } else if (evt.type === 'error') {
          answer += `\n\n_${evt.message}_`;
          assistant.text.innerHTML = renderAnswer(answer);
        }
      }
    }

    if (!answer) assistant.text.innerHTML = '<span style="color:var(--text-faint)">No answer produced.</span>';
    if (sources.length) assistant.body.appendChild(renderSources(sources));
    chatHistory.push({ role: 'assistant', content: answer });
  } catch {
    assistant.text.innerHTML = '<span style="color:var(--bad)">Connection interrupted.</span>';
  } finally {
    chatBusy = false; chatSend.disabled = false; chatInput.focus();
    chatPane.scrollTop = chatPane.scrollHeight;
  }
}

/** Renders answer markdown-lite (bold, bullets) with clickable [n] citations. */
function renderAnswer(raw) {
  let html = escapeHtml(raw);
  html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/\[(\d+)\]/g, '<span class="cite" data-cite="$1">$1</span>');
  // Group consecutive "- " lines into a list.
  html = html.replace(/(?:^|\n)- (.+)(?=\n|$)/g, (_, item) => `\n<li>${item}</li>`);
  html = html.replace(/(<li>[\s\S]*?<\/li>)/g, (m) => `<ul>${m.replace(/\n/g, '')}</ul>`);
  return html;
}

/** Builds the clickable source list appended beneath an answer. */
function renderSources(sources) {
  const wrap = document.createElement('div');
  wrap.className = 'msg-sources';
  wrap.innerHTML = `<div class="msg-sources-h">Sources</div>` + sources.map((s) => `
    <div class="src-card" data-id="${s.documentId}">
      <span class="src-num">${s.index}</span>
      <div class="src-info">
        <div class="src-title">${escapeHtml(s.title || `Document ${s.documentId}`)}</div>
        <div class="src-path">${escapeHtml(s.sourcePath || '')}</div>
      </div>
      <span class="src-score">${typeof s.score === 'number' ? s.score.toFixed(3) : ''}</span>
    </div>`).join('');

  wrap.addEventListener('click', (e) => {
    const card = e.target.closest('.src-card');
    const cite = e.target.closest('.cite');
    const id = card?.dataset.id;
    if (id) openDrawer(Number(id));
    if (cite) {
      const match = sources.find((s) => String(s.index) === cite.dataset.cite);
      if (match) openDrawer(match.documentId);
    }
  });
  return wrap;
}

// Delegate clicks on inline [n] citations within answers to open the source.
chatPane.addEventListener('click', (e) => {
  const cite = e.target.closest('.cite');
  if (!cite) return;
  const sources = JSON.parse(cite.closest('.msg')?.dataset.sources ?? 'null');
  if (sources) {
    const match = sources.find((s) => String(s.index) === cite.dataset.cite);
    if (match) openDrawer(match.documentId);
  }
});

/* ---- boot ----------------------------------------------------------------- */
refreshStats();
initChat();
searchInput.focus();
