'use strict';
const $app = document.getElementById('app');
const state = { books: [], notes: [], bookId: null, adding: false, editing: null, addingBook: false, mode: (localStorage.getItem('libros-mode') === 'all' ? 'all' : 'list'), open: {} };
const noteTitle = (n) => n.title || (n.text.length > 60 ? n.text.slice(0, 60).trim() + '…' : n.text);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const KIND = { nota: 'Nota', cita: 'Cita', idea: 'Idea' };

async function api(method, path, body) {
  const r = await fetch(path, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin' });
  let data = {}; try { data = await r.json(); } catch {}
  if (!r.ok) { const e = new Error(data.error || 'error'); e.status = r.status; e.data = data; throw e; }
  return data;
}
function toast(t) { const d = document.createElement('div'); d.className = 'toast'; d.textContent = t; document.body.appendChild(d); setTimeout(() => d.remove(), 2200); }

async function boot() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  const setup = new URLSearchParams(location.hash.slice(1)).get('setup');
  if (setup) return viewSetup(setup);
  try { await api('GET', '/api/session'); } catch (e) {
    if (e.status === 401) { const s = await api('GET', '/api/setup/status').catch(() => ({})); return s.configured === false ? viewMsg('Falta configurar la clave. Abre el enlace de configuración que te envié.') : viewLogin(); }
    return viewMsg('No se pudo conectar. Si tarda en abrir, espera un minuto y recarga: el servidor se despierta solo.');
  }
  await load(); render();
}
async function load() {
  const [b, n] = await Promise.all([api('GET', '/api/books'), api('GET', '/api/notes')]);
  state.books = b.books; state.notes = n.notes;
}
function viewMsg(m) { $app.innerHTML = `<div class="center"><h1>Mis libros</h1><p>${esc(m)}</p><button class="btn" id="r">Reintentar</button></div>`; document.getElementById('r').onclick = () => location.reload(); }
function viewLogin() {
  $app.innerHTML = `<div class="center"><h1>Mis libros</h1><label for="k">Clave</label><input id="k" type="password" autocomplete="current-password"><div class="err" id="e"></div><button class="btn pri" id="go" style="width:100%">Entrar</button></div>`;
  const go = async () => { try { await api('POST', '/api/login', { secret: document.getElementById('k').value }); await load(); render(); } catch (e) { document.getElementById('e').textContent = e.status === 429 ? 'Demasiados intentos. Espera 15 minutos.' : 'Clave incorrecta.'; } };
  document.getElementById('go').onclick = go; document.getElementById('k').onkeydown = (e) => { if (e.key === 'Enter') go(); };
}
function viewSetup(token) {
  $app.innerHTML = `<div class="center"><h1>Mis libros</h1><p>Elige tu clave (mínimo 12 caracteres). No se la envías a nadie: solo queda un hash en el servidor.</p><label for="k">Clave</label><input id="k" type="password" autocomplete="new-password"><div class="err" id="e"></div><button class="btn pri" id="go" style="width:100%">Guardar clave</button></div>`;
  document.getElementById('go').onclick = async () => {
    try { await api('POST', '/api/setup', { secret: document.getElementById('k').value, setupToken: token }); history.replaceState(null, '', '/'); await load(); render(); }
    catch (e) { document.getElementById('e').textContent = e.data?.error === 'weak_secret' ? 'Mínimo 12 caracteres.' : 'Enlace no válido o ya usado.'; }
  };
}

function coverHtml(b, cls = 'cover') {
  return b.has_cover ? `<img class="${cls}" src="/api/books/${b.id}/cover" alt="Portada de ${esc(b.title)}" loading="lazy">` : `<div class="ph">${esc(b.title)}</div>`;
}
function render() { state.bookId ? renderBook() : renderShelf(); window.scrollTo(0, 0); }

function renderShelf() {
  const cards = state.books.map((b) => {
    const n = state.notes.filter((x) => x.book_id === b.id).length;
    return `<button class="book" data-id="${b.id}" aria-label="${esc(b.title)}">${coverHtml(b)}<span class="t">${esc(b.title)}</span><span class="a">${esc(b.author)}</span><span class="count">${n} ${n === 1 ? 'anotación' : 'anotaciones'}</span></button>`;
  }).join('');
  $app.innerHTML = `<header><h1>Mis libros</h1><button class="btn" id="out">Salir</button></header><main>
    ${state.books.length ? `<div class="grid">${cards}</div>` : '<div class="empty">Aún no hay libros. Toca + para añadir uno.</div>'}
    ${state.addingBook ? bookForm() : ''}</main><button class="fab" id="addb" aria-label="Añadir libro">+</button>`;
  $app.querySelectorAll('.book').forEach((el) => el.onclick = () => { state.bookId = el.dataset.id; state.adding = false; state.editing = null; render(); });
  document.getElementById('addb').onclick = () => { state.addingBook = !state.addingBook; renderShelf(); };
  document.getElementById('out').onclick = async () => { await api('POST', '/api/logout').catch(() => {}); location.reload(); };
  if (state.addingBook) document.getElementById('bsave').onclick = async () => {
    const title = document.getElementById('bt').value.trim(); if (!title) return;
    await api('POST', '/api/books', { title, author: document.getElementById('ba').value.trim() });
    state.addingBook = false; await load(); renderShelf(); toast('Libro añadido (sin portada: dile a tu asistente cuál es)');
  };
}
function bookForm() { return `<div class="sheet"><h2>Nuevo libro</h2><label for="bt">Título</label><input id="bt"><label for="ba">Autor</label><input id="ba"><div style="margin-top:14px"><button class="btn pri" id="bsave">Guardar</button></div></div>`; }

function renderBook() {
  const b = state.books.find((x) => x.id === state.bookId);
  if (!b) { state.bookId = null; return renderShelf(); }
  const notes = state.notes.filter((x) => x.book_id === b.id);
  const noteBody = (n) => `<p>${esc(n.text)}</p><div class="meta"><span class="chip">${KIND[n.kind] || 'Nota'}</span>${n.page ? `<span>p. ${esc(n.page)}</span>` : ''}<span class="sp"></span><button data-e="${n.id}">Editar</button><button data-d="${n.id}" style="color:#b3262e">Borrar</button></div>${n.info ? `<div class="info">${esc(n.info)}</div>` : `<div class="info">${esc(n.created_at.slice(0, 10))}</div>`}`;
  const list = notes.map((n) => {
    if (state.editing === n.id) return noteForm(n);
    if (state.mode === 'all') return `<div class="note ${n.kind}"><h3 class="nt">${esc(noteTitle(n))}</h3>${noteBody(n)}</div>`;
    const op = !!state.open[n.id];
    return `<div class="note ${n.kind}"><button class="nh" data-o="${n.id}" aria-expanded="${op}"><span>${esc(noteTitle(n))}</span><span class="car">${op ? '▾' : '▸'}</span></button>${op ? noteBody(n) : ''}</div>`;
  }).join('');
  const modes = notes.length ? `<div class="modes" role="group" aria-label="Modo de vista"><button data-m="list" class="${state.mode === 'list' ? 'on' : ''}">Listado</button><button data-m="all" class="${state.mode === 'all' ? 'on' : ''}">Todo el texto</button></div>` : '';
  $app.innerHTML = `<header><button class="icon" id="back" aria-label="Volver">←</button><h1 style="font-size:20px">Mis libros</h1></header><main>
    <div class="head">${coverHtml(b)}<div><h2>${esc(b.title)}</h2><div class="a" style="margin-top:6px">${esc(b.author)}</div><div class="count" style="margin-top:6px">${notes.length} ${notes.length === 1 ? 'anotación' : 'anotaciones'}</div></div></div>
    <h2 style="font-size:20px;margin-bottom:12px">Anotaciones</h2>${modes}
    ${state.adding ? noteForm() : ''}${list || (state.adding ? '' : '<div class="empty">Sin anotaciones todavía.</div>')}
    <div style="margin-top:28px"><button class="btn danger" id="delb">Borrar libro y sus notas</button></div></main>
    <button class="fab" id="addn" aria-label="Añadir anotación">+</button>`;
  document.getElementById('back').onclick = () => { state.bookId = null; render(); };
  document.getElementById('addn').onclick = () => { state.adding = true; state.editing = null; renderBook(); setTimeout(() => document.getElementById('nt')?.focus(), 0); };
  $app.querySelectorAll('[data-m]').forEach((el) => el.onclick = () => { state.mode = el.dataset.m; localStorage.setItem('libros-mode', state.mode); renderBook(); });
  $app.querySelectorAll('[data-o]').forEach((el) => el.onclick = () => { state.open[el.dataset.o] = !state.open[el.dataset.o]; renderBook(); });
  $app.querySelectorAll('[data-e]').forEach((el) => el.onclick = () => { state.editing = el.dataset.e; state.adding = false; renderBook(); });
  $app.querySelectorAll('[data-d]').forEach((el) => el.onclick = async () => { if (!confirm('¿Borrar esta anotación?')) return; await api('DELETE', `/api/notes/${el.dataset.d}`); await load(); renderBook(); });
  document.getElementById('delb').onclick = async () => { if (!confirm('¿Borrar el libro y todas sus anotaciones?')) return; await api('DELETE', `/api/books/${b.id}`); state.bookId = null; await load(); render(); };
  const save = document.getElementById('nsave'), cancel = document.getElementById('ncancel');
  if (cancel) cancel.onclick = () => { state.adding = false; state.editing = null; renderBook(); };
  if (save) save.onclick = async () => {
    const text = document.getElementById('nt').value.trim(); if (!text) return;
    const body = { text, title: document.getElementById('ntt').value.trim(), info: document.getElementById('ni').value.trim(), kind: document.getElementById('nk').value, page: document.getElementById('np').value.trim() };
    if (state.editing) await api('PUT', `/api/notes/${state.editing}`, body); else await api('POST', '/api/notes', { ...body, book_id: b.id });
    state.adding = false; state.editing = null; await load(); renderBook();
  };
}
function noteForm(n) {
  const sel = (k) => (n && n.kind === k ? 'selected' : '');
  return `<div class="sheet"><label for="ntt">Título</label><input id="ntt" maxlength="120" value="${esc(n?.title || '')}"><label for="nt">Anotación</label><textarea id="nt">${esc(n?.text || '')}</textarea><div class="row"><div><label for="nk">Tipo</label><select id="nk">${Object.entries(KIND).map(([k, v]) => `<option value="${k}" ${sel(k)}>${v}</option>`).join('')}</select></div><div><label for="np">Página</label><input id="np" value="${esc(n?.page || '')}" inputmode="numeric"></div></div><label for="ni">Información (fecha de dictado, etc.)</label><input id="ni" maxlength="200" value="${esc(n?.info || '')}"><div class="row" style="margin-top:14px"><button class="btn pri" id="nsave">Guardar</button><button class="btn" id="ncancel">Cancelar</button></div></div>`;
}
boot();
