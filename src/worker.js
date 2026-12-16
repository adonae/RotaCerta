/* ============================================================
   RotaCerta v2 — API do Cloudflare Worker
   ============================================================ */

import {
  HttpError,
  all,
  batch,
  cep as cleanCep,
  coord,
  duplicateCodeError,
  fail,
  first,
  haversineM,
  hashPassword,
  hasCoords,
  invalidatePlan,
  isoDate,
  isId,
  json,
  newToken,
  nowIso,
  optimizeTrip,
  parseGeometry,
  phone as cleanPhone,
  readJson,
  recalcRouteStatus,
  run,
  safeEqual,
  setSetting,
  sha256Hex,
  STATUS_COUNTS,
  text,
  todayDate,
  verifyPassword,
  getSettings
} from './lib.js';
import { BRANCH_STOPS } from './branches.js';

const SESSION_DAYS = 30;
// Hash válido só para gastar o mesmo tempo de PBKDF2 quando o usuário não existe.
const DUMMY_HASH = 'pbkdf2$100000$00000000000000000000000000000000$' + '0'.repeat(64);

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) {
      if (!env.ASSETS) return new Response('Não encontrado', { status: 404 });
      return env.ASSETS.fetch(request);
    }
    try {
      return await handleApi(request, env, url);
    } catch (err) {
      if (err instanceof HttpError) {
        return fail(err.status, err.message, err.code, err.details);
      }
      console.error('Erro inesperado:', err);
      return fail(500, 'Erro interno. Tente novamente em instantes.');
    }
  }
};

/* ------------------------------- roteador ---------------------------- */

async function handleApi(request, env, url) {
  const path = url.pathname.replace(/\/+$/, '') || '/api';
  const method = request.method;

  if (path === '/api/health' && method === 'GET') {
    return json({ ok: true, app: 'RotaCerta', version: 2, time: nowIso() });
  }

  if (path === '/api/login' && method === 'POST') return login(request, env);
  if (path === '/api/logout' && method === 'POST') return logout(request, env);

  // Rotas públicas (token do motoboy / token do pedido)
  let m = path.match(/^\/api\/rota\/([A-Za-z0-9_-]+)$/);
  if (m && method === 'GET') return riderRoute(env, m[1]);

  m = path.match(/^\/api\/rota\/([A-Za-z0-9_-]+)\/position$/);
  if (m && method === 'POST') return riderPosition(request, env, m[1]);

  m = path.match(/^\/api\/rota\/([A-Za-z0-9_-]+)\/orders\/([A-Za-z0-9_-]+)\/(en-route|deliver|undo)$/);
  if (m && method === 'POST') return riderOrderAction(request, env, m[1], m[2], m[3]);

  m = path.match(/^\/api\/acompanhar\/([A-Za-z0-9_-]+)$/);
  if (m && method === 'GET') return customerTracking(env, m[1]);

  if (path === '/api/integrations/orders' && method === 'POST') {
    return integrationOrders(request, env);
  }

  // A partir daqui, tudo exige sessão do painel.
  const session = await requireAuth(request, env);

  if (path === '/api/me' && method === 'GET') return me(env, session);
  if (path === '/api/password' && method === 'POST') return changePassword(request, env, session);
  if (path === '/api/settings' && method === 'PUT') return updateSettings(request, env);

  if (path === '/api/integration' && method === 'GET') {
    requireAdmin(session);
    return integrationInfo(env);
  }
  if (path === '/api/integration/key' && method === 'POST') {
    requireAdmin(session);
    return rotateIntegrationKey(env);
  }

  if (path === '/api/users' && method === 'GET') {
    requireAdmin(session);
    return listUsers(env);
  }
  if (path === '/api/users' && method === 'POST') {
    requireAdmin(session);
    return createUser(request, env);
  }
  m = path.match(/^\/api\/users\/([A-Za-z0-9_-]+)$/);
  if (m && method === 'DELETE') {
    requireAdmin(session);
    return deleteUser(env, session, m[1]);
  }

  if (path === '/api/routes' && method === 'GET') return listRoutes(env, url);
  if (path === '/api/routes' && method === 'POST') return createRoute(request, env);

  m = path.match(/^\/api\/routes\/([A-Za-z0-9_-]+)$/);
  if (m) {
    if (method === 'GET') return routeDetail(env, m[1]);
    if (method === 'PATCH') return updateRoute(request, env, m[1]);
    if (method === 'DELETE') return deleteRoute(env, m[1]);
  }

  m = path.match(/^\/api\/routes\/([A-Za-z0-9_-]+)\/orders$/);
  if (m && method === 'POST') return addOrders(request, env, m[1]);

  m = path.match(/^\/api\/routes\/([A-Za-z0-9_-]+)\/optimize$/);
  if (m && method === 'POST') return optimizeRoute(request, env, m[1]);

  m = path.match(/^\/api\/orders\/([A-Za-z0-9_-]+)$/);
  if (m) {
    if (method === 'PATCH') return updateOrder(request, env, m[1]);
    if (method === 'DELETE') return deleteOrder(env, m[1]);
  }

  m = path.match(/^\/api\/orders\/([A-Za-z0-9_-]+)\/photo$/);
  if (m && method === 'GET') return orderPhoto(env, m[1]);

  throw new HttpError(404, 'Recurso não encontrado.');
}

/* ------------------------------- sessão ------------------------------ */

async function requireAuth(request, env) {
  const auth = request.headers.get('authorization') || '';
  const token = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
  if (!token || token.length < 24) throw new HttpError(401, 'Faça login para continuar.', 'unauthorized');
  const tokenHash = await sha256Hex(token);
  const session = await first(
    env,
    `SELECT s.token_hash, s.user_id, u.username, u.role, u.is_default
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > ?`,
    tokenHash,
    nowIso()
  );
  if (!session) throw new HttpError(401, 'Sessão expirada. Entre novamente.', 'unauthorized');
  return {
    tokenHash,
    token,
    user: {
      id: session.user_id,
      username: session.username,
      role: session.role,
      isDefault: session.is_default === 1
    }
  };
}

function requireAdmin(session) {
  if (session.user?.role !== 'admin') {
    throw new HttpError(403, 'Apenas o administrador pode gerenciar usuários.', 'forbidden');
  }
}

async function login(request, env) {
  const body = await readJson(request);
  const username = String(body.username || '').trim().toLowerCase();
  const password = String(body.password || '');
  if (!username || !password || password.length > 200) {
    throw new HttpError(400, 'Informe usuário e senha.');
  }

  const ip =
    request.headers.get('CF-Connecting-IP') ||
    (request.headers.get('x-forwarded-for') || '').split(',')[0].trim() ||
    'local';
  const windowStart = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  const attempts = await first(
    env,
    'SELECT COUNT(*) AS n FROM auth_attempts WHERE ip = ? AND ok = 0 AND created_at > ?',
    ip,
    windowStart
  );
  if (Number(attempts?.n || 0) >= 10) {
    throw new HttpError(429, 'Muitas tentativas. Aguarde 15 minutos e tente novamente.');
  }

  await ensureUsers(env);
  const user = await first(env, 'SELECT * FROM users WHERE username = ?', username);
  const ok = await verifyPassword(password, user?.password_hash || DUMMY_HASH);
  await run(
    env,
    'INSERT INTO auth_attempts (ip, ok, created_at) VALUES (?, ?, ?)',
    ip,
    ok ? 1 : 0,
    nowIso()
  );
  // Poda contínua, inclusive em tentativas falhas: a janela do bloqueio é de
  // 15 min, então 1h de histórico é suficiente e evita crescimento sem fim.
  await run(
    env,
    'DELETE FROM auth_attempts WHERE created_at < ?',
    new Date(Date.now() - 60 * 60 * 1000).toISOString()
  );

  if (!ok || !user) throw new HttpError(401, 'Usuário ou senha incorretos.', 'bad_password');

  const token = 'rc_' + newToken(24);
  const tokenHash = await sha256Hex(token);
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();
  await run(
    env,
    'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
    tokenHash,
    user.id,
    nowIso(),
    expiresAt
  );
  // Uma sessão por vez por usuário: entrar de novo encerra as anteriores.
  await run(
    env,
    'DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?',
    user.id,
    tokenHash
  );

  const settings = await getSettings(env);
  return json({
    token,
    expiresAt,
    user: { id: user.id, username: user.username, role: user.role },
    isDefaultPassword: user.is_default === 1,
    settings: publicSettings(settings)
  });
}

function normalizeUsername(value) {
  return String(value ?? '').trim().toLowerCase();
}

// Garante o admin: migra a senha única antiga na primeira vez e serve de
// recuperação quando a linha é apagada (o segredo ADMIN_PASSWORD volta a valer).
async function ensureUsers(env) {
  const existing = await first(env, "SELECT id FROM users WHERE username = 'admin'");
  if (existing) return;

  const settings = await getSettings(env);
  let hash = settings.password_hash;
  let isDefault = settings.password_is_default === '1';
  if (!hash) {
    const initial = String(env.ADMIN_PASSWORD ?? '');
    if (!initial.trim()) {
      throw new HttpError(
        503,
        'Painel não configurado: defina o segredo ADMIN_PASSWORD antes do primeiro login.',
        'admin_password_missing'
      );
    }
    hash = await hashPassword(initial);
    isDefault = true;
  }

  const now = nowIso();
  await run(
    env,
    `INSERT OR IGNORE INTO users
       (id, username, password_hash, role, is_default, created_at, updated_at)
     VALUES (?, 'admin', ?, 'admin', ?, ?, ?)`,
    'us_' + newToken(8),
    hash,
    isDefault ? 1 : 0,
    now,
    now
  );
}

async function logout(request, env) {
  const auth = request.headers.get('authorization') || '';
  const token = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
  if (token) {
    const hash = await sha256Hex(token);
    await run(env, 'DELETE FROM sessions WHERE token_hash = ?', hash);
  }
  return json({ ok: true });
}

async function me(env, session) {
  const settings = await getSettings(env);
  return json({
    ok: true,
    user: { id: session.user.id, username: session.user.username, role: session.user.role },
    settings: publicSettings(settings),
    isDefaultPassword: session.user.isDefault
  });
}

/* ----------------------------- configurações ------------------------- */

function publicSettings(s) {
  return {
    storeName: s.store_name || 'Minha Loja',
    driverName: s.driver_name || 'Entregador',
    driverPhone: s.driver_phone || '',
    drivers: driversFromSettings(s),
    pickupAddress: s.pickup_address || '',
    pickupCep: s.pickup_cep || '',
    pickupLat: coord(s.pickup_lat, -90, 90),
    pickupLng: coord(s.pickup_lng, -180, 180),
    city: s.city || 'João Pessoa, PB'
  };
}

function parseDrivers(raw) {
  try {
    const list = JSON.parse(raw || '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

// Instalações antigas têm um único driver_*; ele vira o primeiro motoboy da lista.
// A chave drivers existir (mesmo vazia) significa que a lista foi gerenciada.
function driversFromSettings(s) {
  if (Object.prototype.hasOwnProperty.call(s, 'drivers')) return parseDrivers(s.drivers);
  return s.driver_name
    ? [{ name: s.driver_name, phone: s.driver_phone || '', days: [1, 2, 3, 4, 5, 6, 7] }]
    : [];
}

// 1 = segunda ... 7 = domingo, sem depender do fuso do servidor.
function driverForDate(drivers, date) {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  const weekday = day === 0 ? 7 : day;
  return drivers.find((d) => Array.isArray(d.days) && d.days.includes(weekday)) || null;
}

async function updateSettings(request, env) {
  const body = await readJson(request);
  const current = publicSettings(await getSettings(env));

  const storeName = 'storeName' in body ? text(body.storeName, 80) : current.storeName;
  const driverName = 'driverName' in body ? text(body.driverName, 80) : current.driverName;
  const driverPhone = 'driverPhone' in body ? cleanPhone(body.driverPhone) : current.driverPhone;
  let drivers = current.drivers;
  if ('drivers' in body) {
    drivers = (Array.isArray(body.drivers) ? body.drivers : [])
      .map((item) => ({
        name: text(item?.name, 60),
        phone: cleanPhone(item?.phone),
        days: [...new Set((Array.isArray(item?.days) ? item.days : []).map(Number))]
          .filter((n) => n >= 1 && n <= 7)
          .sort()
      }))
      .filter((item) => item.name);
  }
  const pickupAddress =
    'pickupAddress' in body ? text(body.pickupAddress, 240) : current.pickupAddress;
  const pickupCep = 'pickupCep' in body ? cleanCep(body.pickupCep) : current.pickupCep;
  const city = 'city' in body ? text(body.city, 80) : current.city;

  let pickupLat = current.pickupLat;
  let pickupLng = current.pickupLng;
  if ('pickupLat' in body || 'pickupLng' in body) {
    pickupLat = coord(body.pickupLat, -90, 90);
    pickupLng = coord(body.pickupLng, -180, 180);
    if (pickupLat === null || pickupLng === null) {
      throw new HttpError(400, 'Coordenadas da retirada inválidas.');
    }
  }

  if (!storeName) throw new HttpError(400, 'Informe o nome da loja.');
  if (!pickupAddress) throw new HttpError(400, 'Informe o endereço de retirada.');
  // Endereço novo com coordenada antiga faria a rota começar no lugar errado.
  if (
    pickupAddress !== current.pickupAddress &&
    pickupLat === current.pickupLat &&
    pickupLng === current.pickupLng
  ) {
    throw new HttpError(
      400,
      'Endereço de retirada alterado. Busque as coordenadas novamente.',
      'stale_pickup'
    );
  }

  await setSetting(env, 'store_name', storeName);
  await setSetting(env, 'driver_name', driverName || 'Entregador');
  await setSetting(env, 'driver_phone', driverPhone);
  if ('drivers' in body) await setSetting(env, 'drivers', JSON.stringify(drivers));
  await setSetting(env, 'pickup_address', pickupAddress);
  await setSetting(env, 'pickup_cep', pickupCep);
  await setSetting(env, 'pickup_lat', pickupLat ?? '');
  await setSetting(env, 'pickup_lng', pickupLng ?? '');
  await setSetting(env, 'city', city || 'João Pessoa, PB');

  const settings = await getSettings(env);
  return json({ ok: true, settings: publicSettings(settings) });
}

function passwordProblem(value) {
  if (value.length < 6) return 'A nova senha precisa ter pelo menos 6 caracteres.';
  if (!/[a-z]/.test(value)) return 'Inclua ao menos uma letra minúscula na nova senha.';
  if (!/[A-Z]/.test(value)) return 'Inclua ao menos uma letra maiúscula na nova senha.';
  if (!/[^A-Za-z0-9]/.test(value)) return 'Inclua ao menos um caractere especial (ex.: ! @ # $ %).';
  return null;
}

async function changePassword(request, env, session) {
  const body = await readJson(request);
  const current = String(body.currentPassword || '');
  const next = String(body.newPassword || '');
  if (next.length > 200) throw new HttpError(400, 'Senha muito longa.');
  const problem = passwordProblem(next);
  if (problem) throw new HttpError(400, problem, 'weak_password');
  const user = await first(env, 'SELECT password_hash FROM users WHERE id = ?', session.user.id);
  const ok = await verifyPassword(current, user?.password_hash || '');
  if (!ok) throw new HttpError(400, 'Senha atual incorreta.');

  const hash = await hashPassword(next);
  await run(
    env,
    'UPDATE users SET password_hash = ?, is_default = 0, updated_at = ? WHERE id = ?',
    hash,
    nowIso(),
    session.user.id
  );
  await run(
    env,
    'DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?',
    session.user.id,
    session.tokenHash
  );
  return json({ ok: true });
}

/* -------------------------------- usuários --------------------------- */

function mapUser(u) {
  return {
    id: u.id,
    username: u.username,
    role: u.role,
    isDefault: u.is_default === 1,
    createdAt: u.created_at
  };
}

async function listUsers(env) {
  const rows = await all(env, 'SELECT * FROM users ORDER BY created_at');
  return json({ users: rows.map(mapUser) });
}

async function createUser(request, env) {
  const body = await readJson(request);
  const username = normalizeUsername(body.username);
  if (!/^[a-z0-9._-]{3,32}$/.test(username)) {
    throw new HttpError(
      400,
      'Usuário inválido: use de 3 a 32 caracteres (letras, números, ponto, hífen ou _).'
    );
  }
  const password = String(body.password || '');
  const problem = passwordProblem(password);
  if (problem) throw new HttpError(400, problem, 'weak_password');

  const now = nowIso();
  try {
    await run(
      env,
      `INSERT INTO users (id, username, password_hash, role, is_default, created_at, updated_at)
       VALUES (?, ?, ?, 'staff', 0, ?, ?)`,
      'us_' + newToken(8),
      username,
      await hashPassword(password),
      now,
      now
    );
  } catch (err) {
    if (/UNIQUE constraint failed/i.test(String(err?.message || err))) {
      throw new HttpError(409, 'Já existe um usuário com esse nome.', 'duplicate_user');
    }
    throw err;
  }
  const user = await first(env, 'SELECT * FROM users WHERE username = ?', username);
  return json({ ok: true, user: mapUser(user) }, { status: 201 });
}

async function deleteUser(env, session, id) {
  if (!isId(id)) throw new HttpError(404, 'Usuário não encontrado.');
  const user = await first(env, 'SELECT * FROM users WHERE id = ?', id);
  if (!user) throw new HttpError(404, 'Usuário não encontrado.');
  if (user.id === session.user.id) {
    throw new HttpError(409, 'Você não pode excluir o próprio usuário.', 'self_delete');
  }
  if (user.role === 'admin') {
    const admins = await first(env, "SELECT COUNT(*) AS n FROM users WHERE role = 'admin'");
    if (Number(admins?.n || 0) <= 1) {
      throw new HttpError(409, 'Mantenha ao menos um administrador ativo.', 'last_admin');
    }
  }
  await batch(env, [
    env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(id),
    env.DB.prepare('DELETE FROM users WHERE id = ?').bind(id)
  ]);
  return json({ ok: true });
}

/* -------------------------------- rotas ------------------------------ */

function mapRoute(r) {
  return {
    id: r.id,
    token: r.token,
    name: r.name,
    date: r.route_date,
    status: r.status,
    pickupAddress: r.pickup_address,
    pickupLat: coord(r.pickup_lat, -90, 90),
    pickupLng: coord(r.pickup_lng, -180, 180),
    driverName: r.driver_name || null,
    driverPhone: r.driver_phone || null,
    distanceM: r.distance_m === null || r.distance_m === undefined ? null : Number(r.distance_m),
    durationS: r.duration_s === null || r.duration_s === undefined ? null : Number(r.duration_s),
    geometry: parseGeometry(r.geometry),
    geometrySource: r.geometry_source || null,
    optimizedAt: r.optimized_at || null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    total: Number(r.total || 0) || 0,
    pending: Number(r.pending || 0) || 0,
    enRoute: Number(r.en_route || 0) || 0,
    delivered: Number(r.delivered || 0) || 0
  };
}

function mapOrder(o, includeToken = true) {
  const base = {
    id: o.id,
    code: o.code,
    kind: o.kind || 'delivery',
    customer: o.customer,
    phone: o.phone || '',
    address: o.address,
    cep: o.cep || '',
    reference: o.reference || '',
    notes: o.notes || '',
    lat: o.lat === null || o.lat === undefined ? null : Number(o.lat),
    lng: o.lng === null || o.lng === undefined ? null : Number(o.lng),
    geocodeSource: o.geocode_source || null,
    status: o.status,
    seq: o.seq === null || o.seq === undefined ? null : Number(o.seq),
    enRouteAt: o.en_route_at || null,
    deliveredAt: o.delivered_at || null,
    hasPhoto: hasFreshPhoto(o),
    photoAt: o.photo_at || null,
    createdAt: o.created_at,
    updatedAt: o.updated_at
  };
  if (includeToken) base.token = o.token;
  return base;
}

/* --------------------------- foto da entrega ------------------------- */

const PHOTO_TTL_SECONDS = 3 * 24 * 60 * 60;
const PHOTO_TTL_MS = PHOTO_TTL_SECONDS * 1000;
const PHOTO_MAX_BYTES = 3 * 1024 * 1024;
const PHOTO_JSON_LIMIT = 6 * 1024 * 1024;

function hasFreshPhoto(order) {
  if (!order?.photo_key || !order?.photo_at) return false;
  const at = Date.parse(order.photo_at);
  return Number.isFinite(at) && Date.now() - at < PHOTO_TTL_MS;
}

function photoKeyFor(routeId, orderId) {
  // Chave única por tentativa: desfazer/excluir apaga só a foto daquela entrega.
  return `delivery-photo/${routeId}/${orderId}-${newToken(4)}`;
}

function decodePhoto(body) {
  const raw = String(body?.photo || '');
  const match = raw.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/);
  if (!match) {
    throw new HttpError(400, 'Tire uma foto do local da entrega para concluir.', 'photo_required');
  }
  const mime = match[1];
  const base64 = match[2].replace(/\s+/g, '');
  let binary;
  try {
    binary = atob(base64);
  } catch {
    throw new HttpError(400, 'A foto enviada é inválida.', 'invalid_photo');
  }
  const bytes = binary.length;
  if (!bytes) throw new HttpError(400, 'A foto enviada está vazia.', 'invalid_photo');
  if (bytes > PHOTO_MAX_BYTES) {
    throw new HttpError(413, 'A foto é muito grande. Tente novamente.', 'photo_too_large');
  }
  const data = new Uint8Array(bytes);
  for (let i = 0; i < bytes; i += 1) data[i] = binary.charCodeAt(i);
  return { mime, bytes, data };
}

function readJsonPhoto(request) {
  return readJson(request, {
    limit: PHOTO_JSON_LIMIT,
    tooLarge: () => new HttpError(413, 'A foto é muito grande. Tente novamente.', 'photo_too_large')
  });
}

async function orderPhoto(env, id) {
  if (!isId(id)) throw new HttpError(404, 'Pedido não encontrado.');
  const order = await first(
    env,
    'SELECT id, photo_key, photo_mime, photo_at FROM orders WHERE id = ?',
    id
  );
  if (!order) throw new HttpError(404, 'Pedido não encontrado.');
  if (!order.photo_key) {
    throw new HttpError(404, 'Este pedido não tem foto de entrega.', 'photo_not_found');
  }
  const image = await env.PHOTOS.get(order.photo_key, { type: 'arrayBuffer' });
  if (!image) {
    throw new HttpError(
      404,
      'A foto desta entrega expirou. As fotos ficam guardadas por 3 dias.',
      'photo_expired'
    );
  }
  return new Response(image, {
    headers: {
      'content-type': order.photo_mime || 'image/jpeg',
      'cache-control': 'private, max-age=300',
      'content-disposition': 'inline; filename="entrega.jpg"',
      'x-content-type-options': 'nosniff'
    }
  });
}

async function routeStats(env, routeId) {
  const row = await first(env, `SELECT ${STATUS_COUNTS} FROM orders WHERE route_id = ?`, routeId);
  return {
    total: Number(row?.total || 0),
    pending: Number(row?.pending || 0),
    enRoute: Number(row?.en_route || 0),
    delivered: Number(row?.delivered || 0)
  };
}

async function listRoutes(env, url) {
  const PAGE = 60;
  const offset = Math.max(0, Number(url?.searchParams.get('offset')) || 0);
  const rows = await all(
    env,
    `SELECT r.*, s.total, s.pending, s.en_route, s.delivered
     FROM routes r
     LEFT JOIN (
       SELECT route_id, ${STATUS_COUNTS}
       FROM orders
       GROUP BY route_id
     ) s ON s.route_id = r.id
     ORDER BY r.route_date DESC, r.created_at DESC
     LIMIT ? OFFSET ?`,
    PAGE + 1,
    offset
  );
  return json({ routes: rows.slice(0, PAGE).map(mapRoute), hasMore: rows.length > PAGE });
}

async function ensureBranchStops(env, routeId) {
  const now = nowIso();
  const statements = BRANCH_STOPS.map((branch) =>
    env.DB.prepare(
      `INSERT OR IGNORE INTO orders
        (id, route_id, token, code, customer, phone, address, cep, reference, notes,
         lat, lng, geocode_source, status, kind, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, '', ?, ?, '', '', ?, ?, 'branch', 'pending', 'branch', ?, ?)`
    ).bind(
      'or_' + newToken(8),
      routeId,
      newToken(16),
      branch.code,
      branch.name,
      branch.address,
      branch.cep,
      branch.lat,
      branch.lng,
      now,
      now
    )
  );
  await batch(env, statements);
}

async function createRoute(request, env) {
  const body = await readJson(request);
  const settings = publicSettings(await getSettings(env));
  const rawDate = 'date' in body ? String(body.date ?? '').trim() : '';
  const requestedDate = rawDate ? isoDate(rawDate) : null;
  if (rawDate && !requestedDate) throw new HttpError(400, 'Data inválida.');
  const date = requestedDate || todayDate();
  const name = text(body.name, 80) || `Rota de ${date}`;
  if (!settings.pickupAddress) throw new HttpError(400, 'Configure o endereço de retirada.');

  let driver = driverForDate(settings.drivers, date);
  if ('driverName' in body) {
    const chosen = text(body.driverName, 60);
    driver = chosen ? { name: chosen, phone: cleanPhone(body.driverPhone) } : null;
  }

  const id = 'rt_' + newToken(8);
  const token = newToken(16);
  const now = nowIso();
  await run(
    env,
    `INSERT INTO routes
      (id, token, name, route_date, status, pickup_address, pickup_lat, pickup_lng, driver_name, driver_phone, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?)`,
    id,
    token,
    name,
    date,
    settings.pickupAddress,
    settings.pickupLat,
    settings.pickupLng,
    driver?.name ?? null,
    driver?.phone || null,
    now,
    now
  );
  await ensureBranchStops(env, id);
  const route = await first(env, 'SELECT * FROM routes WHERE id = ?', id);
  return json({ ok: true, route: mapRoute(route) }, { status: 201 });
}

async function routeDetail(env, id) {
  if (!isId(id)) throw new HttpError(404, 'Rota não encontrada.');
  const route = await first(env, 'SELECT * FROM routes WHERE id = ?', id);
  if (!route) throw new HttpError(404, 'Rota não encontrada.');
  const orders = await all(
    env,
    `SELECT * FROM orders WHERE route_id = ?
     ORDER BY CASE WHEN seq IS NULL THEN 1 ELSE 0 END, seq, created_at`,
    id
  );
  const position = await first(env, 'SELECT * FROM positions WHERE route_id = ?', id);
  const settings = await getSettings(env);
  const stats = await routeStats(env, id);
  return json({
    route: { ...mapRoute(route), ...stats },
    orders: orders.map((o) => mapOrder(o, true)),
    position: position
      ? {
          lat: Number(position.lat),
          lng: Number(position.lng),
          accuracy: position.accuracy === null ? null : Number(position.accuracy),
          updatedAt: position.updated_at
        }
      : null,
    settings: publicSettings(settings)
  });
}

async function updateRoute(request, env, id) {
  if (!isId(id)) throw new HttpError(404, 'Rota não encontrada.');
  const route = await first(env, 'SELECT * FROM routes WHERE id = ?', id);
  if (!route) throw new HttpError(404, 'Rota não encontrada.');
  const body = await readJson(request);
  const name = 'name' in body ? text(body.name, 80) : route.name;
  const date = 'date' in body ? isoDate(body.date) : route.route_date;
  if (!name) throw new HttpError(400, 'Informe um nome para a rota.');
  if (!date) throw new HttpError(400, 'Data inválida.');
  await run(
    env,
    'UPDATE routes SET name = ?, route_date = ?, updated_at = ? WHERE id = ?',
    name,
    date,
    nowIso(),
    id
  );
  return json({ ok: true });
}

async function deleteRoute(env, id) {
  if (!isId(id)) throw new HttpError(404, 'Rota não encontrada.');
  const route = await first(env, 'SELECT id FROM routes WHERE id = ?', id);
  if (!route) throw new HttpError(404, 'Rota não encontrada.');
  const photos = await all(
    env,
    'SELECT photo_key FROM orders WHERE route_id = ? AND photo_key IS NOT NULL',
    id
  );
  const removed = await run(
    env,
    `DELETE FROM routes
     WHERE id = ?
       AND NOT EXISTS (
         SELECT 1 FROM orders WHERE route_id = ? AND status = 'en_route'
       )`,
    id,
    id
  );
  if (!changed(removed)) {
    const active = await activeDelivery(env, id);
    if (active) {
      throw new HttpError(
        409,
        'Finalize a entrega em andamento antes de excluir a rota.',
        'active_delivery',
        { orderId: active.id }
      );
    }
    throw new HttpError(404, 'Rota não encontrada.');
  }
  for (const row of photos) {
    try {
      await env.PHOTOS.delete(row.photo_key);
    } catch (err) {
      console.warn('Não foi possível apagar a foto da rota excluída:', err);
    }
  }
  return json({ ok: true });
}

/* ------------------------------- pedidos ----------------------------- */

function prepareOrders(list, { requireExternalId = false } = {}) {
  const prepared = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const externalId = text(raw.externalId, 100);
    if (requireExternalId && !externalId) throw new HttpError(400, 'externalId é obrigatório.');
    const customer = text(raw.customer, 100);
    const address = text(raw.address, 240);
    if (!customer) throw new HttpError(400, 'Todo pedido precisa do nome do cliente.');
    if (!address) throw new HttpError(400, `Informe o endereço de ${customer}.`);
    const item = {
      customer,
      address,
      cep: cleanCep(raw.cep),
      phone: cleanPhone(raw.phone),
      reference: text(raw.reference, 160),
      notes: text(raw.notes, 200)
    };
    if (requireExternalId) item.externalId = externalId;
    prepared.push(item);
  }
  return prepared;
}

async function insertPreparedOrders(env, routeId, prepared, { invalidate = true } = {}) {
  const now = nowIso();
  // Corrida de MAX(code)+1: refaz do zero; o batch é atômico e o índice único
  // (route_id, code) garante que nenhum código duplica.
  const buildStatements = async () => {
    const maxRow = await first(
      env,
      'SELECT MAX(CAST(substr(code, 3) AS INTEGER)) AS max FROM orders WHERE route_id = ?',
      routeId
    );
    let n = Number(maxRow?.max || 0);
    return prepared.map((item) => {
      n += 1;
      return env.DB.prepare(
        `INSERT INTO orders
          (id, route_id, token, code, customer, phone, address, cep, reference, notes, external_id, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
      ).bind(
        'or_' + newToken(8),
        routeId,
        newToken(16),
        'P-' + String(n).padStart(3, '0'),
        item.customer,
        item.phone,
        item.address,
        item.cep,
        item.reference,
        item.notes,
        item.externalId || null,
        now,
        now
      );
    });
  };

  try {
    await batch(env, await buildStatements());
  } catch (err) {
    const duplicate = duplicateCodeError(err);
    if (!duplicate) throw err;
    try {
      await batch(env, await buildStatements());
    } catch (retryErr) {
      throw duplicateCodeError(retryErr) || retryErr;
    }
  }
  if (invalidate) await invalidatePlan(env, routeId);
}

/* --------------------------- integração (loja) ----------------------- */

// Chave gerada pelo painel tem prioridade sobre o segredo do Worker.
async function integrationAuth(request, env) {
  const settings = await getSettings(env);
  const expected = String(settings.integration_key || env.INTEGRATION_KEY || '');
  if (!expected) {
    throw new HttpError(503, 'Integração não configurada: gere uma chave no painel ou defina INTEGRATION_KEY.', 'integration_unconfigured');
  }
  if (!safeEqual(request.headers.get('x-api-key') || '', expected)) {
    throw new HttpError(401, 'Chave de integração inválida.', 'unauthorized');
  }
}

async function integrationInfo(env) {
  const settings = await getSettings(env);
  const key = settings.integration_key || null;
  const secret = Boolean(env.INTEGRATION_KEY);
  return json({
    configured: Boolean(key || secret),
    key,
    source: key ? 'panel' : secret ? 'secret' : null
  });
}

async function rotateIntegrationKey(env) {
  const key = 'rc_' + newToken(24);
  await setSetting(env, 'integration_key', key);
  return json({ ok: true, key });
}

async function routeForToday(env) {
  const date = todayDate();
  let route = await first(
    env,
    'SELECT * FROM routes WHERE route_date = ? ORDER BY created_at DESC LIMIT 1',
    date
  );
  if (route) return route;

  const settings = await getSettings(env);
  const driver = driverForDate(driversFromSettings(settings), date);
  const id = 'rt_' + newToken(8);
  const now = nowIso();
  // INSERT condicional evita duas rotas se dois pedidos chegarem juntos.
  await run(
    env,
    `INSERT INTO routes
       (id, token, name, route_date, status, pickup_address, pickup_lat, pickup_lng, driver_name, driver_phone, created_at, updated_at)
     SELECT ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?
     WHERE NOT EXISTS (SELECT 1 FROM routes WHERE route_date = ?)`,
    id,
    newToken(16),
    `Rota de ${date}`,
    date,
    settings.pickup_address,
    settings.pickup_lat,
    settings.pickup_lng,
    driver?.name ?? null,
    driver?.phone || null,
    now,
    now,
    date
  );
  route =
    (await first(env, 'SELECT * FROM routes WHERE id = ?', id)) ||
    (await first(env, 'SELECT * FROM routes WHERE route_date = ? ORDER BY created_at DESC LIMIT 1', date));
  await ensureBranchStops(env, route.id);
  return route;
}

async function integrationOrders(request, env) {
  await integrationAuth(request, env);
  const body = await readJson(request);
  const list = Array.isArray(body.orders) ? body.orders : [body];
  if (!list.length) throw new HttpError(400, 'Nenhum pedido para importar.');
  if (list.length > 60) throw new HttpError(400, 'Importe no máximo 60 pedidos por vez.');

  const prepared = prepareOrders(list, { requireExternalId: true });
  if (!prepared.length) throw new HttpError(400, 'Nenhum pedido válido foi enviado.');

  const route = await routeForToday(env);
  // Não bloqueia entrega em andamento: o pedido novo não pode se perder.
  const active = await activeDelivery(env, route.id);

  let created = 0;
  let duplicates = 0;
  for (const item of prepared) {
    const seen = await first(env, 'SELECT id FROM orders WHERE external_id = ?', item.externalId);
    if (seen) {
      duplicates += 1;
      continue;
    }
    try {
      await insertPreparedOrders(env, route.id, [item], { invalidate: !active });
      created += 1;
    } catch (err) {
      const duplicate = duplicateCodeError(err);
      if (!duplicate) throw err;
      const now = await first(env, 'SELECT id FROM orders WHERE external_id = ?', item.externalId);
      if (now) {
        duplicates += 1;
        continue;
      }
      throw duplicate;
    }
  }

  return json({ ok: true, routeId: route.id, created, duplicates }, { status: created ? 201 : 200 });
}

async function addOrders(request, env, routeId) {
  if (!isId(routeId)) throw new HttpError(404, 'Rota não encontrada.');
  const route = await first(env, 'SELECT id FROM routes WHERE id = ?', routeId);
  if (!route) throw new HttpError(404, 'Rota não encontrada.');

  const body = await readJson(request);
  const list = Array.isArray(body.orders) ? body.orders : [body];
  if (!list.length) throw new HttpError(400, 'Nenhum pedido para adicionar.');
  if (list.length > 60) throw new HttpError(400, 'Adicione no máximo 60 pedidos por vez.');

  const prepared = prepareOrders(list);
  if (!prepared.length) throw new HttpError(400, 'Nenhum pedido válido foi enviado.');

  // Com entrega ativa o pedido entra no fim, sem derrubar a rota em andamento
  // (mesmo critério da integração).
  const active = await activeDelivery(env, routeId);
  await insertPreparedOrders(env, routeId, prepared, { invalidate: !active });
  return json({ ok: true, created: prepared.length }, { status: 201 });
}

async function updateOrder(request, env, id) {
  if (!isId(id)) throw new HttpError(404, 'Pedido não encontrado.');
  const order = await first(env, 'SELECT * FROM orders WHERE id = ?', id);
  if (!order) throw new HttpError(404, 'Pedido não encontrado.');
  ensureOrderEditable(order);
  await ensureNoActiveDelivery(env, order.route_id);
  const body = await readJson(request);

  const sets = [];
  const params = [];
  let geographyChanged = false;

  if ('customer' in body) {
    const customer = text(body.customer, 100);
    if (!customer) throw new HttpError(400, 'Informe o nome do cliente.');
    sets.push('customer = ?');
    params.push(customer);
  }
  if ('phone' in body) {
    sets.push('phone = ?');
    params.push(cleanPhone(body.phone));
  }
  if ('address' in body) {
    const address = text(body.address, 240);
    if (!address) throw new HttpError(400, 'Informe o endereço.');
    geographyChanged = address !== order.address;
    sets.push('address = ?');
    params.push(address);
  }
  if ('reference' in body) {
    sets.push('reference = ?');
    params.push(text(body.reference, 160));
  }
  if ('cep' in body) {
    sets.push('cep = ?');
    params.push(cleanCep(body.cep));
  }
  if ('notes' in body) {
    sets.push('notes = ?');
    params.push(text(body.notes, 200));
  }

  if ('lat' in body || 'lng' in body) {
    const lat = coord(body.lat, -90, 90);
    const lng = coord(body.lng, -180, 180);
    if (lat === null || lng === null) throw new HttpError(400, 'Localização inválida.');
    sets.push('lat = ?', 'lng = ?', 'geocode_source = ?');
    params.push(lat, lng, text(body.geocodeSource, 20) || 'manual');
    geographyChanged = true;
  } else if (geographyChanged) {
    sets.push('lat = NULL', 'lng = NULL', 'geocode_source = NULL');
  }

  if (!sets.length) return json({ ok: true, order: mapOrder(order, true) });

  sets.push('updated_at = ?');
  params.push(nowIso());
  params.push(id);
  await run(env, `UPDATE orders SET ${sets.join(', ')} WHERE id = ?`, ...params);

  // Só endereço/coordenada muda o traçado; telefone, nome ou observação não
  // podem derrubar a rota já calculada.
  if (geographyChanged) await invalidatePlan(env, order.route_id);
  const updated = await first(env, 'SELECT * FROM orders WHERE id = ?', id);
  return json({ ok: true, order: mapOrder(updated, true) });
}

async function deleteOrder(env, id) {
  if (!isId(id)) throw new HttpError(404, 'Pedido não encontrado.');
  const order = await first(env, 'SELECT * FROM orders WHERE id = ?', id);
  if (!order) throw new HttpError(404, 'Pedido não encontrado.');
  ensureOrderEditable(order);
  await ensureNoActiveDelivery(env, order.route_id);
  const photoKey = order.photo_key || null;
  await run(env, 'DELETE FROM orders WHERE id = ?', id);
  await invalidatePlan(env, order.route_id);
  if (photoKey) {
    try {
      await env.PHOTOS.delete(photoKey);
    } catch (err) {
      console.warn('Não foi possível apagar a foto do pedido:', err);
    }
  }
  return json({ ok: true });
}

/* ------------------------------ otimização --------------------------- */

async function optimizeRoute(request, env, routeId) {
  if (!isId(routeId)) throw new HttpError(404, 'Rota não encontrada.');
  const route = await first(env, 'SELECT * FROM routes WHERE id = ?', routeId);
  if (!route) throw new HttpError(404, 'Rota não encontrada.');
  await ensureBranchStops(env, routeId);

  let body = {};
  try {
    body = await readJson(request);
  } catch {
    body = {};
  }

  const orders = await all(
    env,
    `SELECT * FROM orders WHERE route_id = ?
     ORDER BY CASE WHEN seq IS NULL THEN 1 ELSE 0 END, seq, created_at`,
    routeId
  );

  await ensureNoActiveDelivery(
    env,
    routeId,
    'Finalize a entrega em andamento antes de recalcular a rota.'
  );

  const delivered = orders.filter((o) => o.status === 'delivered');
  const pending = orders.filter((o) => o.status === 'pending');

  if (!pending.length) {
    throw new HttpError(400, 'Não há entregas pendentes para otimizar.');
  }

  const withCoords = pending.filter(hasCoords);
  const missing = pending.filter((o) => !hasCoords(o));
  if (!withCoords.length) {
    throw new HttpError(
      400,
      'Nenhum pedido tem localização. Busque os endereços ou ajuste os pinos no mapa.',
      'missing_coords'
    );
  }

  const pickup = {
    lat: coord(route.pickup_lat, -90, 90),
    lng: coord(route.pickup_lng, -180, 180)
  };
  if (!hasCoords(pickup)) {
    throw new HttpError(400, 'O endereço de retirada está sem localização. Configure nas opções.');
  }

  let start = pickup;
  if (delivered.length) {
    // Entregas feitas antes de calcular não têm seq; a última é a de delivered_at maior.
    const last = [...delivered]
      .sort((a, b) => String(a.delivered_at || '').localeCompare(String(b.delivered_at || '')))
      .pop();
    if (hasCoords(last)) start = { lat: Number(last.lat), lng: Number(last.lng) };
  }

  if (missing.length && !body.allowMissing) {
    // O painel confirma antes; a API também protege contra esquecimento.
    throw new HttpError(
      409,
      `${missing.length} pedido(s) sem localização. Ajuste no mapa ou confirme para deixá-los no fim da rota.`,
      'missing_coords',
      { missing: missing.map((o) => ({ id: o.id, code: o.code, customer: o.customer, address: o.address })) }
    );
  }

  const points = withCoords.map((o) => ({ lat: Number(o.lat), lng: Number(o.lng) }));
  const trip = await optimizeTrip(start, points);
  const orderedPending = trip.order.map((i) => withCoords[i]);
  const finalPending = [...orderedPending, ...missing];

  const statements = [];
  let seq = 0;
  for (const o of [...delivered].sort((a, b) => (a.seq || 0) - (b.seq || 0))) {
    seq += 1;
    if (o.seq !== seq) {
      statements.push(env.DB.prepare('UPDATE orders SET seq = ? WHERE id = ?').bind(seq, o.id));
    }
  }
  for (const o of finalPending) {
    seq += 1;
    statements.push(
      env.DB.prepare('UPDATE orders SET seq = ?, updated_at = ? WHERE id = ?').bind(seq, nowIso(), o.id)
    );
  }

  const now = nowIso();
  statements.push(
    env.DB.prepare(
      `UPDATE routes SET
         distance_m = ?, duration_s = ?, geometry = ?, geometry_source = ?,
         optimized_at = ?, status = CASE WHEN status IN ('open','planned') THEN 'planned' ELSE status END,
         updated_at = ?
       WHERE id = ?`
    ).bind(
      trip.distance,
      trip.duration,
      trip.geometry ? JSON.stringify(trip.geometry) : null,
      trip.source,
      now,
      now,
      routeId
    )
  );

  await batch(env, statements);

  return json({
    ok: true,
    optimized: {
      count: finalPending.length,
      missing: missing.length,
      distanceM: trip.distance,
      durationS: trip.duration,
      source: trip.source
    }
  });
}

/* ----------------------------- motoboy (token) ----------------------- */

function changed(result) {
  return Number(result?.meta?.changes || 0) > 0;
}

async function activeDelivery(env, routeId, excludeOrderId = null) {
  return await first(
    env,
    `SELECT id, customer FROM orders
     WHERE route_id = ? AND status = 'en_route' AND id <> ?`,
    routeId,
    excludeOrderId || ''
  );
}

async function ensureNoActiveDelivery(
  env,
  routeId,
  message = 'Finalize a entrega em andamento antes de alterar a rota.'
) {
  const active = await activeDelivery(env, routeId);
  if (active) {
    throw new HttpError(409, message, 'active_delivery', { orderId: active.id });
  }
}

function ensureOrderEditable(order) {
  if (order.kind === 'branch') {
    throw new HttpError(
      409,
      'As paradas das filiais fazem parte da rota e não podem ser editadas nem excluídas.',
      'branch_stop'
    );
  }
  if (order.status === 'en_route' || order.status === 'delivered') {
    throw new HttpError(
      409,
      'Pedidos em rota ou entregues não podem ser editados nem excluídos.',
      'order_locked'
    );
  }
}

async function routeByToken(env, token) {
  if (!token || token.length < 16) return null;
  return await first(env, 'SELECT * FROM routes WHERE token = ?', token);
}

async function riderRoute(env, token) {
  const route = await routeByToken(env, token);
  if (!route) throw new HttpError(404, 'Link da rota inválido ou expirado.', 'invalid_token');

  const orders = await all(
    env,
    `SELECT * FROM orders WHERE route_id = ?
     ORDER BY CASE WHEN seq IS NULL THEN 1 ELSE 0 END, seq, created_at`,
    route.id
  );
  const stats = await routeStats(env, route.id);
  const position = await first(env, 'SELECT * FROM positions WHERE route_id = ?', route.id);
  const settings = publicSettings(await getSettings(env));

  const map = { ...mapRoute(route), ...stats };
  return json({
    route: map,
    orders: orders.map((o) => mapOrder(o, false)),
    position: position
      ? {
          lat: Number(position.lat),
          lng: Number(position.lng),
          accuracy: position.accuracy === null ? null : Number(position.accuracy),
          updatedAt: position.updated_at
        }
      : null,
    settings: {
      storeName: settings.storeName,
      driverName: route.driver_name || settings.driverName,
      driverPhone: route.driver_phone || settings.driverPhone,
      pickupAddress: route.pickup_address,
      pickupLat: coord(route.pickup_lat, -90, 90),
      pickupLng: coord(route.pickup_lng, -180, 180)
    }
  });
}

async function riderPosition(request, env, token) {
  const route = await routeByToken(env, token);
  if (!route) throw new HttpError(404, 'Link da rota inválido.', 'invalid_token');
  const body = await readJson(request);
  const lat = coord(body.lat, -90, 90);
  const lng = coord(body.lng, -180, 180);
  if (lat === null || lng === null) throw new HttpError(400, 'Posição inválida.');
  const accuracy = coord(body.accuracy, 0, 100000);
  const heading = coord(body.heading, 0, 360);
  const speed = coord(body.speed, 0, 200);
  const now = nowIso();
  await run(
    env,
    `INSERT INTO positions (route_id, lat, lng, accuracy, heading, speed, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(route_id) DO UPDATE SET
       lat = excluded.lat, lng = excluded.lng, accuracy = excluded.accuracy,
       heading = excluded.heading, speed = excluded.speed, updated_at = excluded.updated_at`,
    route.id,
    lat,
    lng,
    accuracy,
    heading,
    speed,
    now
  );
  return json({ ok: true, updatedAt: now });
}

async function riderOrderAction(request, env, token, orderId, action) {
  const route = await routeByToken(env, token);
  if (!route) throw new HttpError(404, 'Link da rota inválido.', 'invalid_token');
  if (!isId(orderId)) throw new HttpError(404, 'Pedido não encontrado.');
  const order = await first(
    env,
    'SELECT * FROM orders WHERE id = ? AND route_id = ?',
    orderId,
    route.id
  );
  if (!order) throw new HttpError(404, 'Pedido não encontrado.');

  const now = nowIso();

  if (action === 'en-route') {
    if (order.kind === 'branch') {
      throw new HttpError(
        409,
        'Esta parada é uma filial. Use “Concluir parada” para registrar a passagem.',
        'branch_stop'
      );
    }
    const started = await run(
      env,
      `UPDATE orders SET status = 'en_route', en_route_at = ?, updated_at = ?
       WHERE id = ? AND status = 'pending'
         AND NOT EXISTS (
           SELECT 1 FROM orders
           WHERE route_id = ? AND status = 'en_route' AND id <> ?
         )`,
      now,
      now,
      order.id,
      route.id,
      order.id
    );
    if (!changed(started)) {
      const current = await first(env, 'SELECT status FROM orders WHERE id = ?', order.id);
      const active = await activeDelivery(env, route.id, order.id);
      if (active && current?.status === 'pending') {
        throw new HttpError(
          409,
          `Finalize a entrega de ${active.customer} antes de iniciar outra.`,
          'active_delivery',
          { orderId: active.id }
        );
      }
      throw new HttpError(409, 'Este pedido não está mais pendente.', 'invalid_status');
    }
  } else if (action === 'deliver') {
    if (order.kind === 'branch') {
      const done = await run(
        env,
        `UPDATE orders
         SET status = 'delivered', delivered_at = ?, updated_at = ?,
             photo_key = NULL, photo_mime = NULL, photo_at = NULL
         WHERE id = ? AND status = 'pending'`,
        now,
        now,
        order.id
      );
      if (!changed(done)) {
        throw new HttpError(409, 'Esta parada já foi concluída.', 'invalid_status');
      }
    } else {
      if (order.status === 'delivered') {
        throw new HttpError(409, 'Este pedido já foi entregue.', 'invalid_status');
      }
      const preActive = await activeDelivery(env, route.id, order.id);
      if (preActive) {
        throw new HttpError(
          409,
          `Finalize a entrega de ${preActive.customer} antes de concluir outra.`,
          'active_delivery',
          { orderId: preActive.id }
        );
      }

      const photo = decodePhoto(await readJsonPhoto(request));
      const photoKey = photoKeyFor(route.id, order.id);
      try {
        await env.PHOTOS.put(photoKey, photo.data, {
          expirationTtl: PHOTO_TTL_SECONDS,
          metadata: {
            mime: photo.mime,
            bytes: photo.bytes,
            routeId: route.id,
            orderId: order.id,
            createdAt: now
          }
        });
      } catch (err) {
        console.error('Falha ao guardar a foto da entrega:', err);
        throw new HttpError(503, 'Não foi possível guardar a foto. Tente novamente.', 'photo_storage');
      }

      const delivered = await run(
        env,
        `UPDATE orders
         SET status = 'delivered', delivered_at = ?, updated_at = ?,
             photo_key = ?, photo_mime = ?, photo_at = ?
         WHERE id = ? AND status <> 'delivered'
           AND NOT EXISTS (
             SELECT 1 FROM orders
             WHERE route_id = ? AND status = 'en_route' AND id <> ?
           )`,
        now,
        now,
        photoKey,
        photo.mime,
        now,
        order.id,
        route.id,
        order.id
      );
      if (!changed(delivered)) {
        // Chave única: apagar esta tentativa nunca atinge a foto de outra entrega.
        try {
          await env.PHOTOS.delete(photoKey);
        } catch (err) {
          console.warn('Não foi possível apagar a foto órfã da entrega:', err);
        }
        const current = await first(env, 'SELECT status FROM orders WHERE id = ?', order.id);
        if (current?.status === 'delivered') {
          throw new HttpError(409, 'Este pedido já foi entregue.', 'invalid_status');
        }
        const active = await activeDelivery(env, route.id, order.id);
        if (active) {
          throw new HttpError(
            409,
            `Finalize a entrega de ${active.customer} antes de concluir outra.`,
            'active_delivery',
            { orderId: active.id }
          );
        }
        throw new HttpError(409, 'Este pedido não pode ser entregue agora.', 'invalid_status');
      }
    }
  } else if (action === 'undo') {
    if (order.kind === 'branch') {
      const undone = await run(
        env,
        `UPDATE orders
         SET status = 'pending', delivered_at = NULL, en_route_at = NULL,
             photo_key = NULL, photo_mime = NULL, photo_at = NULL,
             updated_at = ?
         WHERE id = ? AND status = 'delivered'`,
        now,
        order.id
      );
      if (!changed(undone)) {
        throw new HttpError(409, 'Esta parada ainda não foi concluída.', 'invalid_status');
      }
    } else if (order.status === 'delivered') {
      const undone = await run(
        env,
        `UPDATE orders
         SET status = 'en_route', delivered_at = NULL, en_route_at = ?,
             photo_key = NULL, photo_mime = NULL, photo_at = NULL,
             updated_at = ?
         WHERE id = ? AND status = 'delivered'
           AND NOT EXISTS (
             SELECT 1 FROM orders
             WHERE route_id = ? AND status = 'en_route' AND id <> ?
           )`,
        now,
        now,
        order.id,
        route.id,
        order.id
      );
      if (!changed(undone)) {
        const active = await activeDelivery(env, route.id, order.id);
        if (active) {
          throw new HttpError(
            409,
            `Já existe outra entrega em andamento (${active.customer}).`,
            'active_delivery',
            { orderId: active.id }
          );
        }
        throw new HttpError(409, 'Este pedido não pode ser revertido.', 'invalid_status');
      }
      // O D1 já voltou o pedido; apagar o KV depois evita foto órfã visível.
      if (order.photo_key) {
        try {
          await env.PHOTOS.delete(order.photo_key);
        } catch (err) {
          console.warn('Não foi possível apagar a foto da entrega:', err);
        }
      }
    } else if (order.status === 'en_route') {
      const undone = await run(
        env,
        `UPDATE orders SET status = 'pending', en_route_at = NULL, updated_at = ?
         WHERE id = ? AND status = 'en_route'`,
        now,
        order.id
      );
      if (!changed(undone)) {
        throw new HttpError(409, 'Este pedido não pode ser revertido.', 'invalid_status');
      }
    } else {
      throw new HttpError(409, 'Este pedido não pode ser revertido.', 'invalid_status');
    }
  } else {
    throw new HttpError(404, 'Ação não encontrada.');
  }

  await recalcRouteStatus(env, route.id);
  await run(env, 'UPDATE routes SET updated_at = ? WHERE id = ?', now, route.id);

  const updated = await first(env, 'SELECT * FROM orders WHERE id = ?', order.id);
  const stats = await routeStats(env, route.id);
  const statusRow = await first(env, 'SELECT status FROM routes WHERE id = ?', route.id);
  return json({
    ok: true,
    order: mapOrder(updated, false),
    stats,
    routeStatus: statusRow?.status || null
  });
}

/* ------------------------------ cliente ------------------------------ */

async function customerTracking(env, token) {
  if (!token || token.length < 16) throw new HttpError(404, 'Link inválido.', 'invalid_token');
  const order = await first(
    env,
    `SELECT o.*, r.name AS route_name, r.status AS route_status,
            r.pickup_address, r.pickup_lat, r.pickup_lng, r.geometry,
            r.driver_name, r.driver_phone
     FROM orders o JOIN routes r ON r.id = o.route_id
     WHERE o.token = ?`,
    token
  );
  if (!order) throw new HttpError(404, 'Link inválido ou expirado.', 'invalid_token');

  const settings = publicSettings(await getSettings(env));
  const stats = await routeStats(env, order.route_id);

  let queuePosition = null;
  if (order.seq !== null && order.seq !== undefined) {
    const row = await first(
      env,
      `SELECT COUNT(*) AS n FROM orders
       WHERE route_id = ? AND seq IS NOT NULL AND seq <= ? AND status <> 'delivered'`,
      order.route_id,
      order.seq
    );
    queuePosition = Number(row?.n || 0);
  }

  const active = order.status === 'en_route';
  let position = null;
  if (active) {
    const pos = await first(env, 'SELECT * FROM positions WHERE route_id = ?', order.route_id);
    if (pos && Number.isFinite(Number(pos.lat))) {
      position = {
        lat: Number(pos.lat),
        lng: Number(pos.lng),
        accuracy: pos.accuracy === null ? null : Number(pos.accuracy),
        updatedAt: pos.updated_at
      };
    }
  }

  let remainingM = null;
  if (active && position && hasCoords(order)) {
    remainingM = haversineM(position, { lat: Number(order.lat), lng: Number(order.lng) });
  }

  return json({
    order: {
      code: order.code,
      customer: order.customer,
      address: order.address,
      reference: order.reference || '',
      lat: order.lat === null || order.lat === undefined ? null : Number(order.lat),
      lng: order.lng === null || order.lng === undefined ? null : Number(order.lng),
      status: order.status,
      seq: order.seq === null ? null : Number(order.seq),
      enRouteAt: order.en_route_at || null,
      deliveredAt: order.delivered_at || null,
      createdAt: order.created_at,
      queuePosition,
      remainingM
    },
    route: {
      status: order.route_status,
      geometry: active ? parseGeometry(order.geometry) : null,
      pickupAddress: order.pickup_address,
      total: stats.total,
      delivered: stats.delivered
    },
    driver:
      active || order.status === 'delivered'
        ? {
            name: order.driver_name || settings.driverName,
            phone: order.driver_phone || settings.driverPhone
          }
        : null,
    store: { name: settings.storeName },
    position,
    serverTime: nowIso()
  });
}
