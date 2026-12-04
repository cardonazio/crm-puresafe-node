/*
 * Adaptador do CRM PureSafe para servidor próprio.
 * O CRM foi feito para rodar dentro do Claude, que oferece base de dados, identidade e downloads.
 * Este arquivo oferece as mesmas funções, ligadas ao server.js. Dentro do Claude ele não faz nada.
 */
(function () {
  'use strict';
  if (window.claude) return;
  window.PS_SERVIDOR = true;
  try { sessionStorage.setItem('ps-in', '1'); } catch (e) {}   // o login já foi feito na página do servidor

  async function api(method, url, body) {
    const r = await fetch(url, { method, credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-PS': '1' }, body: body === undefined ? undefined : JSON.stringify(body) });
    if (r.status === 401) { location.href = '/login'; throw { code: 'revoked', message: 'Sessão expirada' }; }
    if (r.status === 403 || r.status === 400) throw { code: 'invalid_argument', message: 'Sem permissão' };
    if (r.status === 413) throw { code: 'quota_exceeded', message: 'Documento grande demais' };
    if (!r.ok) throw { code: 'unavailable', message: 'Servidor indisponível' };
    return r.json();
  }
  const enc = encodeURIComponent;

  /* assinaturas: consulta periódica, e imediata depois de cada gravação */
  const subs = new Set();
  function subscribe(load, next, error) {
    let last = null, stop = false, timer = null;
    const tick = async () => {
      if (stop) return; clearTimeout(timer);
      try { const d = await load(); const s = JSON.stringify(d); if (s !== last) { last = s; next(d); } }
      catch (e) { if (e && e.code === 'revoked') { stop = true; error && error(e); return; } }
      if (!stop) timer = setTimeout(tick, document.hidden ? 15000 : 4000);
    };
    const sub = { tick }; subs.add(sub); tick();
    return () => { stop = true; clearTimeout(timer); subs.delete(sub); };
  }
  const kick = () => subs.forEach(s => s.tick());
  document.addEventListener('visibilitychange', () => { if (!document.hidden) kick(); });

  const meta = { fromCache: false, hasPendingWrites: false };
  const docSnap = (id, d) => ({ id, exists: !!d.exists, data: () => (d.exists ? d.data : undefined), metadata: meta });
  function docRef(p) {
    const id = p.split('/').pop();
    return {
      id, path: p,
      get: async () => docSnap(id, await api('GET', '/api/doc?path=' + enc(p))),
      set: async data => { await api('PUT', '/api/doc?path=' + enc(p), data); kick(); },
      update: async data => { const cur = await api('GET', '/api/doc?path=' + enc(p)); if (!cur.exists) throw { code: 'invalid_argument' }; await api('PUT', '/api/doc?path=' + enc(p), Object.assign({}, cur.data, data)); kick(); },
      delete: async () => { await api('DELETE', '/api/doc?path=' + enc(p)); kick(); },
      onSnapshot: (next, error) => subscribe(() => api('GET', '/api/doc?path=' + enc(p)), d => next(docSnap(id, d)), error),
      collection: sub => collRef(p + '/' + sub)
    };
  }
  function collRef(p) {
    const q = {
      path: p,
      doc: id => docRef(p + '/' + (id || ('d' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8)))),
      add: async data => { const r = q.doc(); await r.set(data); return r; },
      where: () => q, orderBy: () => q, limit: () => q,
      get: async () => { const d = await api('GET', '/api/col?path=' + enc(p)); return mk(d); },
      onSnapshot: (next, error) => subscribe(() => api('GET', '/api/col?path=' + enc(p)), d => next(mk(d)), error)
    };
    const mk = d => { const docs = d.docs.map(x => ({ id: x.id, exists: true, data: () => x.data, metadata: meta })); return { docs, size: docs.length, empty: !docs.length, docChanges: () => [], metadata: meta }; };
    return q;
  }
  const db = { doc: docRef, collection: collRef };

  /* identidade */
  let eu = null;
  const euP = api('GET', '/api/eu').then(x => (eu = x)).catch(() => null);
  const cores = ['#55770F', '#1F5FCC', '#7A4FB5', '#B5562F', '#2F8C7A', '#8C6D1F'];
  function avatar(id, nome) {
    const ini = (nome || '?').trim().split(/\s+/).map(w => w[0]).slice(0, 2).join('').toUpperCase().replace(/[^A-ZÀ-Ý0-9]/g, '');
    let h = 0; for (const c of String(id)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><rect width="40" height="40" fill="${cores[h % cores.length]}"/><text x="20" y="25" font-family="Arial" font-size="15" font-weight="700" fill="#fff" text-anchor="middle">${ini || '?'}</text></svg>`;
    return 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(svg)));
  }
  const prof = (id, nome) => ({ id, name: nome || '', avatarUrl: avatar(id, nome), color: '#55770F', email: null, isMe: !!(eu && eu.id === id), guest: false, roles: null });
  const user = {
    id: async () => { await euP; return eu ? eu.id : null; },
    isOwner: async () => { await euP; return !!(eu && eu.papel === 'dono'); },
    canEdit: async () => { await euP; return !!(eu && eu.papel === 'dono'); },
    can: async () => true,
    name: async () => { await euP; return eu ? eu.nome : ''; },
    email: async () => { await euP; return eu ? eu.email : null; },
    me: async () => { await euP; return eu ? { id: eu.id, name: eu.nome, avatarUrl: avatar(eu.id, eu.nome), color: '#55770F', email: eu.email, isOwner: eu.papel === 'dono', canEdit: eu.papel === 'dono' } : { id: null, name: '', avatarUrl: avatar('x', ''), color: '#999', email: null, isOwner: false, canEdit: false }; },
    profiles: async ids => { const list = [...new Set([].concat(ids).filter(Boolean))]; const o = {}; if (!list.length) return o; let r = {}; try { r = await api('GET', '/api/perfis?ids=' + enc(list.join(','))); } catch (e) {} list.forEach(id => (o[id] = prof(id, r[id] && r[id].nome))); return o; },
    search: async q => { try { const r = await api('GET', '/api/busca?q=' + enc(q || '')); return r.map(x => prof(x.id, x.nome)); } catch (e) { return []; } }
  };

  /* downloads (PDF do relatório) */
  const downloads = {
    save: async ({ filename, data }) => {
      const blob = data instanceof Blob ? data : new Blob([data]);
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = filename || 'arquivo';
      document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
      return { status: 'saved' };
    }
  };

  const caps = { db, user, downloads };
  window.claude = { use: async name => caps[name] || null };
})();
