/*
 * CRM PureSafe: servidor próprio
 * ------------------------------------------------------------
 * Requisitos: Node.js 18 ou mais novo. Nenhuma biblioteca externa.
 * Iniciar:    node server.js            (porta 8080 por padrão)
 * Variáveis:  PORT=8080   HTTPS=1 (quando atrás de um proxy com HTTPS, marca o cookie como Secure)
 *
 * O que ele faz:
 *  - Login por e-mail e senha (senhas guardadas com scrypt, nunca em texto).
 *  - Base de dados compartilhada (arquivo dados/banco.json, com cópia de segurança diária).
 *  - As mesmas regras de acesso do CRM:
 *      dono      -> tudo (acesso master, pagamentos, metas, equipe, vendedores, logins)
 *      vendedor  -> negócios (funil), o próprio cadastro de equipe e a própria foto
 *  - Serve o CRM (public/) com o adaptador runtime.js, que liga a página a este servidor.
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 8080;
const SECURE = process.env.HTTPS === '1';
const ROOT = __dirname;
const PUB = path.join(ROOT, 'public');
const DIR = path.join(ROOT, 'dados');
const DB_FILE = path.join(DIR, 'banco.json');
const SEED_FILE = path.join(DIR, 'dados-iniciais.json');
const BKP = path.join(DIR, 'backups');
const SESSION_DAYS = 30;
const MAX_BODY = 1024 * 1024;       // 1 MB por requisição
const MAX_DOC = 256 * 1024;         // 256 KB por documento
const SEG = /^[A-Za-z0-9_\-.~:@+]{1,200}$/;

/* ---------------- armazenamento ---------------- */
fs.mkdirSync(BKP, { recursive: true });
let db;
if (fs.existsSync(DB_FILE)) {
  db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
} else {
  const seed = fs.existsSync(SEED_FILE) ? JSON.parse(fs.readFileSync(SEED_FILE, 'utf8')) : { docs: {} };
  db = { docs: seed.docs || {}, users: [], sessions: {}, donoId: seed.donoId || null, donoNome: seed.donoNome || '' };
}
db.docs = db.docs || {}; db.users = db.users || []; db.sessions = db.sessions || {};
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, DB_FILE);              // gravação atômica: nunca deixa o arquivo pela metade
  }, 150);
}
function backup() {
  if (!fs.existsSync(DB_FILE)) return;
  const day = new Date().toISOString().slice(0, 10);
  const f = path.join(BKP, `banco-${day}.json`);
  if (!fs.existsSync(f)) fs.copyFileSync(DB_FILE, f);
  const old = fs.readdirSync(BKP).filter(n => n.startsWith('banco-')).sort();
  while (old.length > 60) fs.unlinkSync(path.join(BKP, old.shift()));   // guarda 60 dias
}
if (!fs.existsSync(DB_FILE)) fs.writeFileSync(DB_FILE, JSON.stringify(db));
backup(); setInterval(backup, 6 * 3600 * 1000);
process.on('SIGINT', () => { clearTimeout(saveTimer); fs.writeFileSync(DB_FILE, JSON.stringify(db)); process.exit(0); });
process.on('SIGTERM', () => { clearTimeout(saveTimer); fs.writeFileSync(DB_FILE, JSON.stringify(db)); process.exit(0); });

/* ---------------- senhas e sessões ---------------- */
function hashSenha(senha, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(String(senha), salt, 64).toString('hex') };
}
function confere(senha, u) {
  const h = crypto.scryptSync(String(senha), u.salt, 64);
  const ref = Buffer.from(u.hash, 'hex');
  return ref.length === h.length && crypto.timingSafeEqual(ref, h);
}
function novaSessao(uid) {
  const t = crypto.randomBytes(32).toString('hex');
  db.sessions[t] = { uid, exp: Date.now() + SESSION_DAYS * 864e5 };
  save(); return t;
}
function cookies(req) {
  const o = {}; (req.headers.cookie || '').split(';').forEach(p => { const i = p.indexOf('='); if (i > 0) o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); });
  return o;
}
function usuario(req) {
  const t = cookies(req).ps_sessao; const s = t && db.sessions[t];
  if (!s) return null;
  if (s.exp < Date.now()) { delete db.sessions[t]; save(); return null; }
  const u = db.users.find(x => x.id === s.uid);
  return u && u.ativo !== false ? u : null;
}
const setCookie = (res, t, maxAge) => res.setHeader('Set-Cookie',
  `ps_sessao=${t}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${SECURE ? '; Secure' : ''}`);

/* limite de tentativas de login: 10 por 15 minutos por IP */
const tent = new Map();
function bloqueado(ip) {
  const n = Date.now(), r = (tent.get(ip) || []).filter(t => n - t < 15 * 60e3);
  tent.set(ip, r); return r.length >= 10;
}

/* ---------------- regras de acesso (as mesmas do CRM no Claude) ---------------- */
const dono = u => u && u.papel === 'dono';
function podeGravar(u, segs) {
  if (!u) return false;
  const [c, id] = segs;
  if (c === 'deals') return true;                                   // funil: dono e vendedores
  if (c === 'equipe' || c === 'fotos') return dono(u) || id === u.id; // cada um o seu
  return dono(u);                                                    // pagamentos, config e o resto: só o dono
}

/* ---------------- utilidades HTTP ---------------- */
function json(res, code, obj) {
  const b = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(b);
}
function corpo(req) {
  return new Promise((ok, no) => {
    let n = 0; const parts = [];
    req.on('data', c => { n += c.length; if (n > MAX_BODY) { no(new Error('grande')); req.destroy(); } else parts.push(c); });
    req.on('end', () => { try { const s = Buffer.concat(parts).toString('utf8'); ok(s ? JSON.parse(s) : {}); } catch (e) { no(e); } });
    req.on('error', no);
  });
}
function caminho(p, par) {
  const segs = String(p || '').split('/');
  if (!segs.length || !segs.every(s => SEG.test(s) && s !== '.' && s !== '..')) return null;
  if ((segs.length % 2 === 0) !== par) return null;
  return segs;
}
const perfil = u => ({ id: u.id, nome: u.nome, email: u.email, papel: u.papel, ativo: u.ativo !== false });
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.png': 'image/png', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
function arquivo(res, nome, injetar) {
  const f = path.join(PUB, nome);
  if (!f.startsWith(PUB) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('Não encontrado'); }
  let data = fs.readFileSync(f);
  if (injetar) data = Buffer.from(data.toString('utf8').replace('<head>', '<head>\n<script src="/runtime.js"></script>'), 'utf8');
  res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream', 'Cache-Control': nome.endsWith('.png') ? 'public, max-age=86400' : 'no-cache' });
  res.end(data);
}
function redirect(res, to) { res.writeHead(302, { Location: to }); res.end(); }

/* ---------------- rotas ---------------- */
const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  const url = new URL(req.url, 'http://x');
  const p = url.pathname, m = req.method;
  const u = usuario(req);
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  try {
    /* páginas */
    if (m === 'GET' && (p === '/' || p === '/index.html')) {
      if (!db.users.length) return redirect(res, '/configurar');
      if (!u) return redirect(res, '/login');
      return arquivo(res, 'index.html', true);
    }
    if (m === 'GET' && p === '/login') { if (!db.users.length) return redirect(res, '/configurar'); return arquivo(res, 'login.html'); }
    if (m === 'GET' && p === '/configurar') { if (db.users.length) return redirect(res, '/login'); return arquivo(res, 'configurar.html'); }
    if (m === 'GET' && p === '/usuarios') { if (!dono(u)) return redirect(res, '/'); return arquivo(res, 'usuarios.html'); }
    if (m === 'GET' && ['/runtime.js', '/logo.png', '/marca.png'].includes(p)) return arquivo(res, p.slice(1));

    /* API: toda gravação exige o cabeçalho X-PS (proteção contra envio a partir de outros sites) */
    if (!p.startsWith('/api/')) { res.writeHead(404); return res.end('Não encontrado'); }
    if (m !== 'GET' && req.headers['x-ps'] !== '1') return json(res, 403, { erro: 'Requisição recusada.' });

    if (p === '/api/configurar' && m === 'POST') {
      if (db.users.length) return json(res, 403, { erro: 'O CRM já foi configurado.' });
      const b = await corpo(req), nome = String(b.nome || '').trim().slice(0, 80), email = String(b.email || '').trim().toLowerCase().slice(0, 120);
      if (!nome || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || String(b.senha || '').length < 8) return json(res, 400, { erro: 'Informe nome, e-mail válido e senha com pelo menos 8 caracteres.' });
      const id = db.donoId || 'u_' + crypto.randomBytes(9).toString('base64url');
      db.users.push({ id, nome, email, papel: 'dono', ativo: true, ...hashSenha(b.senha), criado: new Date().toISOString() });
      setCookie(res, novaSessao(id), SESSION_DAYS * 86400); save();
      return json(res, 200, { ok: true });
    }
    if (p === '/api/login' && m === 'POST') {
      if (bloqueado(ip)) return json(res, 429, { erro: 'Muitas tentativas. Aguarde 15 minutos.' });
      const b = await corpo(req), email = String(b.email || '').trim().toLowerCase();
      const x = db.users.find(z => z.email === email && z.ativo !== false);
      if (!x || !confere(b.senha || '', x)) { tent.get(ip).push(Date.now()); return json(res, 401, { erro: 'E-mail ou senha incorretos.' }); }
      setCookie(res, novaSessao(x.id), SESSION_DAYS * 86400);
      return json(res, 200, { ok: true });
    }
    if (p === '/api/logout' && m === 'POST') {
      const t = cookies(req).ps_sessao; if (t) { delete db.sessions[t]; save(); }
      setCookie(res, '', 0); return json(res, 200, { ok: true });
    }

    if (!u) return json(res, 401, { erro: 'Faça login.' });

    if (p === '/api/eu' && m === 'GET') return json(res, 200, perfil(u));
    if (p === '/api/senha' && m === 'POST') {
      const b = await corpo(req);
      if (!confere(b.atual || '', u)) return json(res, 400, { erro: 'Senha atual incorreta.' });
      if (String(b.nova || '').length < 8) return json(res, 400, { erro: 'A nova senha precisa ter pelo menos 8 caracteres.' });
      Object.assign(u, hashSenha(b.nova)); save(); return json(res, 200, { ok: true });
    }
    if (p === '/api/perfis' && m === 'GET') {
      const ids = String(url.searchParams.get('ids') || '').split(',').filter(Boolean).slice(0, 500), o = {};
      ids.forEach(id => { const x = db.users.find(z => z.id === id); o[id] = { id, nome: x ? x.nome : '' }; });
      return json(res, 200, o);
    }
    if (p === '/api/busca' && m === 'GET') {
      if (!dono(u)) return json(res, 200, []);
      const q = String(url.searchParams.get('q') || '').toLowerCase();
      return json(res, 200, db.users.filter(x => x.ativo !== false && (!q || x.nome.toLowerCase().includes(q) || x.email.includes(q))).slice(0, 8).map(x => ({ id: x.id, nome: x.nome })));
    }
    /* base de dados */
    if (p === '/api/col' && m === 'GET') {
      const segs = caminho(url.searchParams.get('path'), false); if (!segs) return json(res, 400, { erro: 'Caminho inválido.' });
      const pre = segs.join('/') + '/', docs = [];
      for (const [k, v] of Object.entries(db.docs)) if (k.startsWith(pre) && !k.slice(pre.length).includes('/')) docs.push({ id: k.slice(pre.length), data: v });
      docs.sort((a, b) => (a.id < b.id ? -1 : 1));
      return json(res, 200, { docs });
    }
    if (p === '/api/doc') {
      const segs = caminho(url.searchParams.get('path'), true); if (!segs) return json(res, 400, { erro: 'Caminho inválido.' });
      const k = segs.join('/');
      if (m === 'GET') return json(res, 200, k in db.docs ? { exists: true, data: db.docs[k] } : { exists: false });
      if (!podeGravar(u, segs)) return json(res, 403, { erro: 'Sem permissão para alterar isto.' });
      if (m === 'PUT') {
        const b = await corpo(req);
        if (!b || typeof b !== 'object' || Array.isArray(b)) return json(res, 400, { erro: 'Documento inválido.' });
        if (Buffer.byteLength(JSON.stringify(b)) > MAX_DOC) return json(res, 413, { erro: 'Documento grande demais.' });
        db.docs[k] = b; save(); return json(res, 200, { ok: true });
      }
      if (m === 'DELETE') { delete db.docs[k]; save(); return json(res, 200, { ok: true }); }
    }
    /* logins (só o dono) */
    if (p.startsWith('/api/usuarios')) {
      if (!dono(u)) return json(res, 403, { erro: 'Só o dono gerencia logins.' });
      if (m === 'GET' && p === '/api/usuarios') return json(res, 200, db.users.map(perfil));
      if (m === 'POST' && p === '/api/usuarios') {
        const b = await corpo(req), nome = String(b.nome || '').trim().slice(0, 80), email = String(b.email || '').trim().toLowerCase().slice(0, 120), papel = b.papel === 'dono' ? 'dono' : 'vendedor';
        if (!nome || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json(res, 400, { erro: 'Informe nome e e-mail válido.' });
        if (String(b.senha || '').length < 8) return json(res, 400, { erro: 'A senha precisa ter pelo menos 8 caracteres.' });
        if (db.users.some(x => x.email === email)) return json(res, 400, { erro: 'Já existe um login com esse e-mail.' });
        const id = 'u_' + crypto.randomBytes(9).toString('base64url');
        db.users.push({ id, nome, email, papel, ativo: true, ...hashSenha(b.senha), criado: new Date().toISOString() }); save();
        return json(res, 200, { id });
      }
      const id = decodeURIComponent(p.split('/')[3] || ''), x = db.users.find(z => z.id === id);
      if (m === 'PATCH' && x) {
        const b = await corpo(req);
        const donosAtivos = db.users.filter(z => z.papel === 'dono' && z.ativo !== false);
        const perdeDono = x.papel === 'dono' && ((b.papel && b.papel !== 'dono') || b.ativo === false);
        if (perdeDono && donosAtivos.length <= 1) return json(res, 400, { erro: 'O CRM precisa ter pelo menos um dono ativo.' });
        if (typeof b.nome === 'string' && b.nome.trim()) x.nome = b.nome.trim().slice(0, 80);
        if (b.papel === 'dono' || b.papel === 'vendedor') x.papel = b.papel;
        if (typeof b.ativo === 'boolean') { x.ativo = b.ativo; if (!b.ativo) for (const [t, s] of Object.entries(db.sessions)) if (s.uid === x.id) delete db.sessions[t]; }
        if (b.senha) { if (String(b.senha).length < 8) return json(res, 400, { erro: 'A senha precisa ter pelo menos 8 caracteres.' }); Object.assign(x, hashSenha(b.senha)); }
        save(); return json(res, 200, perfil(x));
      }
    }
    return json(res, 404, { erro: 'Não encontrado.' });
  } catch (e) {
    return json(res, 400, { erro: 'Requisição inválida.' });
  }
});
server.listen(PORT, () => console.log(`CRM PureSafe rodando em http://localhost:${PORT}`));
