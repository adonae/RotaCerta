import test from 'node:test';
// Requer Node 22.5+ (node:sqlite). Os testes de lib.js rodam em qualquer Node 18+.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import worker from '../src/worker.js';
import { hashPassword, sha256Hex, todayDate } from '../src/lib.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ROUTE_TOKEN = 'route-token-0123456789';

// D1 mínimo sobre node:sqlite: só o que lib.js usa (prepare/bind/all/first/run/batch).
function makeD1(db) {
  const makeStmt = (sql, params = []) => ({
    sql,
    params,
    bind(...next) {
      return makeStmt(sql, next);
    },
    async all() {
      return { results: db.prepare(sql).all(...params) };
    },
    async first() {
      return db.prepare(sql).get(...params) ?? null;
    },
    async run() {
      const r = db.prepare(sql).run(...params);
      return { success: true, meta: { changes: Number(r.changes) } };
    }
  });

  return {
    prepare: (sql) => makeStmt(sql),
    // batch do D1 é atômico; reproduzimos com transação.
    async batch(statements) {
      db.exec('BEGIN');
      try {
        const out = statements.map((s) => {
          const r = db.prepare(s.sql).run(...s.params);
          return { success: true, meta: { changes: Number(r.changes) } };
        });
        db.exec('COMMIT');
        return out;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    }
  };
}

function makeEnv() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  for (const file of readdirSync(path.join(root, 'migrations')).sort()) {
    db.exec(readFileSync(path.join(root, 'migrations', file), 'utf8'));
  }
  const photos = new Map();
  return {
    DB: makeD1(db),
    INTEGRATION_KEY: 'test-key',
    PHOTOS: {
      async put(key, data) {
        photos.set(key, data);
      },
      async delete(key) {
        photos.delete(key);
      }
    },
    _db: db,
    _photos: photos
  };
}

function seedRoute(env) {
  const now = new Date().toISOString();
  env._db
    .prepare(
      `INSERT INTO routes (id, token, name, route_date, status, pickup_address, created_at, updated_at)
       VALUES ('rt_test1', ?, 'Rota', ?, 'open', 'Loja', ?, ?)`
    )
    .run(ROUTE_TOKEN, todayDate(), now, now);
}

function seedOrder(env, id, code, kind = 'delivery') {
  const now = new Date().toISOString();
  env._db
    .prepare(
      `INSERT INTO orders (id, route_id, token, code, customer, address, status, kind, created_at, updated_at)
       VALUES (?, 'rt_test1', ?, ?, ?, 'Rua 1', 'pending', ?, ?, ?)`
    )
    .run(id, 'tok_' + id, code, 'Cliente ' + code, kind, now, now);
}

async function seedUser(env, { id = 'us_admin', username = 'admin', password = 'segredo', role = 'admin' } = {}) {
  const now = new Date().toISOString();
  env._db
    .prepare(
      'INSERT INTO users (id, username, password_hash, role, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)'
    )
    .run(id, username, await hashPassword(password), role, now, now);
  return id;
}

async function seedSession(env, userId, token) {
  env._db
    .prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(await sha256Hex(token), userId, new Date().toISOString(), new Date(Date.now() + 86400000).toISOString());
  return token;
}

function post(pathname, body) {
  const init = { method: 'POST' };
  if (body !== undefined) {
    init.headers = { 'content-type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  return new Request('http://test' + pathname, init);
}

async function call(env, request) {
  const res = await worker.fetch(request, env, {});
  return { status: res.status, body: await res.json() };
}

const rider = (orderId, action) => `/api/rota/${ROUTE_TOKEN}/orders/${orderId}/${action}`;

test('só uma entrega ativa por rota', async () => {
  const env = makeEnv();
  seedRoute(env);
  seedOrder(env, 'or_aaaa01', 'P-001');
  seedOrder(env, 'or_aaaa02', 'P-002');

  let res = await call(env, post(rider('or_aaaa01', 'en-route')));
  assert.equal(res.status, 200);

  res = await call(env, post(rider('or_aaaa02', 'en-route')));
  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'active_delivery');

  res = await call(env, post(rider('or_aaaa02', 'deliver')));
  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'active_delivery');
});

test('entregar exige foto e desfazer libera a rota', async () => {
  const env = makeEnv();
  seedRoute(env);
  seedOrder(env, 'or_aaaa01', 'P-001');
  await call(env, post(rider('or_aaaa01', 'en-route')));

  let res = await call(env, post(rider('or_aaaa01', 'deliver'), {}));
  assert.equal(res.status, 400);
  assert.equal(res.body.code, 'photo_required');

  const photo = 'data:image/jpeg;base64,' + Buffer.from('foto').toString('base64');
  res = await call(env, post(rider('or_aaaa01', 'deliver'), { photo }));
  assert.equal(res.status, 200);
  assert.equal(env._photos.size, 1);
  assert.equal(env._db.prepare('SELECT status FROM orders WHERE id = ?').get('or_aaaa01').status, 'delivered');

  res = await call(env, post(rider('or_aaaa01', 'undo')));
  assert.equal(res.status, 200);
  assert.equal(env._photos.size, 0);
  assert.equal(env._db.prepare('SELECT status FROM orders WHERE id = ?').get('or_aaaa01').status, 'en_route');

  // Segundo desfazer devolve para pendente (libera a rota).
  res = await call(env, post(rider('or_aaaa01', 'undo')));
  assert.equal(res.status, 200);
  assert.equal(env._db.prepare('SELECT status FROM orders WHERE id = ?').get('or_aaaa01').status, 'pending');
});

test('parada de filial conclui sem foto e não entra em rota', async () => {
  const env = makeEnv();
  seedRoute(env);
  seedOrder(env, 'or_bbbb01', 'F-BAN', 'branch');

  let res = await call(env, post(rider('or_bbbb01', 'en-route')));
  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'branch_stop');

  res = await call(env, post(rider('or_bbbb01', 'deliver'), {}));
  assert.equal(res.status, 200);
  assert.equal(env._db.prepare('SELECT status FROM orders WHERE id = ?').get('or_bbbb01').status, 'delivered');
});

test('login com senha errada não cria sessão; correta cria', async () => {
  const env = makeEnv();
  env._db
    .prepare('UPDATE settings SET value = ? WHERE key = ?')
    .run(await hashPassword('segredo'), 'password_hash');

  let res = await call(env, post('/api/login', { password: 'segredo' }));
  assert.equal(res.status, 400);

  res = await call(env, post('/api/login', { username: 'admin', password: 'errada' }));
  assert.equal(res.status, 401);
  assert.equal(env._db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 0);

  res = await call(env, post('/api/login', { username: 'admin', password: 'segredo' }));
  assert.equal(res.status, 200);
  assert.ok(res.body.token);
  assert.equal(res.body.user.username, 'admin');
  assert.equal(res.body.user.role, 'admin');
  assert.equal(env._db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 1);
});

test('novo login encerra as sessões anteriores', async () => {
  const env = makeEnv();
  env._db
    .prepare('UPDATE settings SET value = ? WHERE key = ?')
    .run(await hashPassword('segredo123'), 'password_hash');

  const first = await call(env, post('/api/login', { username: 'admin', password: 'segredo123' }));
  assert.equal(first.status, 200);
  const second = await call(env, post('/api/login', { username: 'admin', password: 'segredo123' }));
  assert.equal(second.status, 200);
  assert.notEqual(first.body.token, second.body.token);
  assert.equal(env._db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 1);

  const me = (token) =>
    new Request('http://test/api/me', { headers: { authorization: 'Bearer ' + token } });
  assert.equal((await call(env, me(first.body.token))).status, 401);
  assert.equal((await call(env, me(second.body.token))).status, 200);
});

test('troca de senha exige maiúscula, minúscula e caractere especial', async () => {
  const env = makeEnv();
  const userId = await seedUser(env, { username: 'admin', password: 'atual12345' });
  const token = await seedSession(env, userId, 'sess-' + 'd'.repeat(30));

  const change = (newPassword) =>
    new Request('http://test/api/password', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify({ currentPassword: 'atual12345', newPassword })
    });

  let res = await call(env, change('Ab@1'));
  assert.equal(res.status, 400);

  res = await call(env, change('abcdef@'));
  assert.equal(res.status, 400);
  assert.equal(res.body.code, 'weak_password');

  res = await call(env, change('ABCDEF@'));
  assert.equal(res.status, 400);

  res = await call(env, change('Abcdefg'));
  assert.equal(res.status, 400);

  res = await call(env, change('Forte@1'));
  assert.equal(res.status, 200);
});

test('admin cria funcionário que acessa o painel, mas não gerencia usuários', async () => {
  const env = makeEnv();
  const adminId = await seedUser(env, { password: 'Admin@123' });
  const token = await seedSession(env, adminId, 'sess-' + 'e'.repeat(30));
  const auth = { 'content-type': 'application/json', authorization: 'Bearer ' + token };

  let res = await call(
    env,
    new Request('http://test/api/users', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ username: 'maria', password: 'Senha@1' })
    })
  );
  assert.equal(res.status, 201);
  assert.equal(res.body.user.role, 'staff');

  res = await call(
    env,
    new Request('http://test/api/users', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ username: 'maria', password: 'Senha@1' })
    })
  );
  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'duplicate_user');

  const login = await call(env, post('/api/login', { username: 'maria', password: 'Senha@1' }));
  assert.equal(login.status, 200);
  assert.equal(login.body.user.role, 'staff');

  res = await call(
    env,
    new Request('http://test/api/users', {
      headers: { authorization: 'Bearer ' + login.body.token }
    })
  );
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'forbidden');

  res = await call(
    env,
    new Request('http://test/api/me', {
      headers: { authorization: 'Bearer ' + login.body.token }
    })
  );
  assert.equal(res.status, 200);
});

test('preferências guardam CEP e endereço do ponto de retirada', async () => {
  const env = makeEnv();
  const adminId = await seedUser(env);
  const token = await seedSession(env, adminId, 'sess-' + 'a'.repeat(30));
  const auth = { 'content-type': 'application/json', authorization: 'Bearer ' + token };

  const res = await call(
    env,
    new Request('http://test/api/settings', {
      method: 'PUT',
      headers: auth,
      body: JSON.stringify({
        storeName: 'Loja',
        city: 'João Pessoa - PB',
        pickupAddress: 'Rua das Flores, 120, Centro',
        pickupCep: '58013-270',
        pickupLat: -7.1,
        pickupLng: -34.8
      })
    })
  );
  assert.equal(res.status, 200);
  assert.equal(res.body.settings.pickupCep, '58013270');
  assert.equal(res.body.settings.pickupAddress, 'Rua das Flores, 120, Centro');
  assert.equal(res.body.settings.city, 'João Pessoa - PB');
});

test('admin não exclui a si mesmo e exclusão encerra a sessão', async () => {
  const env = makeEnv();
  const adminId = await seedUser(env);
  const token = await seedSession(env, adminId, 'sess-' + 'f'.repeat(30));
  const auth = (id) =>
    new Request('http://test/api/users/' + id, {
      method: 'DELETE',
      headers: { authorization: 'Bearer ' + token }
    });

  let res = await call(env, auth(adminId));
  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'self_delete');

  const created = await call(
    env,
    new Request('http://test/api/users', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify({ username: 'maria', password: 'Senha@1' })
    })
  );
  assert.equal(created.status, 201);
  const mariaId = created.body.user.id;

  const mariaLogin = await call(env, post('/api/login', { username: 'maria', password: 'Senha@1' }));
  assert.equal(mariaLogin.status, 200);

  res = await call(env, auth(mariaId));
  assert.equal(res.status, 200);

  res = await call(
    env,
    new Request('http://test/api/me', {
      headers: { authorization: 'Bearer ' + mariaLogin.body.token }
    })
  );
  assert.equal(res.status, 401);
});

test('addOrders numera pedidos em sequência', async () => {
  const env = makeEnv();
  seedRoute(env);

  const userId = await seedUser(env);
  const token = await seedSession(env, userId, 'sess-' + 'a'.repeat(30));

  const request = new Request('http://test/api/routes/rt_test1/orders', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify({
      orders: [
        { customer: 'Ana', address: 'Rua 1' },
        { customer: 'Bia', address: 'Rua 2' }
      ]
    })
  });

  const res = await call(env, request);
  assert.equal(res.status, 201);

  const codes = env._db
    .prepare('SELECT code FROM orders WHERE route_id = ? ORDER BY code')
    .all('rt_test1')
    .map((row) => row.code);
  assert.deepEqual(codes, ['P-001', 'P-002']);
});

function integrationPost(body, key = 'test-key') {
  return new Request('http://test/api/integrations/orders', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': key },
    body: JSON.stringify(body)
  });
}

test('integração cria a rota do dia e insere o pedido', async () => {
  const env = makeEnv();
  const res = await call(
    env,
    integrationPost({ externalId: 'LOJA-1', customer: 'Ana', address: 'Rua 1', cep: '58000-000' })
  );
  assert.equal(res.status, 201);
  assert.equal(res.body.created, 1);

  const route = env._db.prepare('SELECT * FROM routes WHERE route_date = ?').get(todayDate());
  assert.ok(route);
  const order = env._db.prepare('SELECT * FROM orders WHERE external_id = ?').get('LOJA-1');
  assert.equal(order.route_id, route.id);
  assert.equal(order.code, 'P-001');
  assert.equal(order.customer, 'Ana');
  assert.equal(order.cep, '58000000');
});

test('integração é idempotente pelo externalId', async () => {
  const env = makeEnv();
  const payload = { externalId: 'LOJA-1', customer: 'Ana', address: 'Rua 1' };
  assert.equal((await call(env, integrationPost(payload))).status, 201);

  const again = await call(env, integrationPost(payload));
  assert.equal(again.status, 200);
  assert.equal(again.body.created, 0);
  assert.equal(again.body.duplicates, 1);
  assert.equal(
    env._db.prepare('SELECT COUNT(*) AS n FROM orders WHERE external_id = ?').get('LOJA-1').n,
    1
  );
});

test('integração rejeita chave inválida', async () => {
  const env = makeEnv();
  const res = await call(
    env,
    integrationPost({ externalId: 'X', customer: 'A', address: 'R' }, 'errada')
  );
  assert.equal(res.status, 401);
  assert.equal(env._db.prepare('SELECT COUNT(*) AS n FROM routes').get().n, 0);
});

test('admin gera chave de integração que substitui o segredo', async () => {
  const env = makeEnv();
  const adminId = await seedUser(env);
  const token = await seedSession(env, adminId, 'sess-' + 'g'.repeat(30));
  const auth = { authorization: 'Bearer ' + token };

  let res = await call(env, new Request('http://test/api/integration', { headers: auth }));
  assert.equal(res.status, 200);
  assert.equal(res.body.configured, true);
  assert.equal(res.body.source, 'secret');
  assert.equal(res.body.key, null);

  const rotated = await call(
    env,
    new Request('http://test/api/integration/key', { method: 'POST', headers: auth })
  );
  assert.equal(rotated.status, 200);
  const key = rotated.body.key;
  assert.match(key, /^rc_[0-9a-f]{48}$/);

  res = await call(env, new Request('http://test/api/integration', { headers: auth }));
  assert.equal(res.body.source, 'panel');
  assert.equal(res.body.key, key);

  assert.equal(
    (await call(env, integrationPost({ externalId: 'PAINEL-1', customer: 'A', address: 'R' }, 'test-key'))).status,
    401
  );
  const created = await call(
    env,
    integrationPost({ externalId: 'PAINEL-1', customer: 'A', address: 'R' }, key)
  );
  assert.equal(created.status, 201);
});

test('funcionário não acessa a integração', async () => {
  const env = makeEnv();
  const staffId = await seedUser(env, { id: 'us_maria', username: 'maria', role: 'staff' });
  const token = await seedSession(env, staffId, 'sess-' + 'h'.repeat(30));
  const res = await call(
    env,
    new Request('http://test/api/integration', { headers: { authorization: 'Bearer ' + token } })
  );
  assert.equal(res.status, 403);
});

test('excluir rota apaga as fotos das entregas', async () => {
  const env = makeEnv();
  seedRoute(env);
  seedOrder(env, 'or_cccc01', 'P-001');
  env._db
    .prepare("UPDATE orders SET status = 'delivered', photo_key = 'k1' WHERE id = 'or_cccc01'")
    .run();
  env._photos.set('k1', Buffer.from('x'));

  const userId = await seedUser(env);
  const token = await seedSession(env, userId, 'sess-' + 'b'.repeat(30));

  const res = await call(
    env,
    new Request('http://test/api/routes/rt_test1', {
      method: 'DELETE',
      headers: { authorization: 'Bearer ' + token }
    })
  );
  assert.equal(res.status, 200);
  assert.equal(env._photos.size, 0);
  assert.equal(env._db.prepare('SELECT COUNT(*) AS n FROM routes').get().n, 0);
});

test('otimizar rejeita rota sem coordenada de retirada (null não vira 0,0)', async () => {
  const env = makeEnv();
  seedRoute(env);
  seedOrder(env, 'or_dddd01', 'P-001');
  env._db.prepare("UPDATE orders SET lat = -7.13, lng = -34.84 WHERE id = 'or_dddd01'").run();

  const userId = await seedUser(env);
  const token = await seedSession(env, userId, 'sess-' + 'c'.repeat(30));

  const res = await call(
    env,
    new Request('http://test/api/routes/rt_test1/optimize', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: '{}'
    })
  );
  assert.equal(res.status, 400);
  assert.match(res.body.error, /retirada/);
});

test('integração insere mesmo com entrega ativa e preserva a sequência', async () => {
  const env = makeEnv();
  seedRoute(env);
  seedOrder(env, 'or_aaaa01', 'P-001');
  env._db.prepare("UPDATE orders SET seq = 1 WHERE id = 'or_aaaa01'").run();
  await call(env, post(rider('or_aaaa01', 'en-route')));

  const res = await call(
    env,
    integrationPost({ externalId: 'LOJA-2', customer: 'Bia', address: 'Rua 2' })
  );
  assert.equal(res.status, 201);
  assert.equal(
    env._db.prepare("SELECT status FROM orders WHERE id = 'or_aaaa01'").get().status,
    'en_route'
  );
  assert.equal(env._db.prepare("SELECT seq FROM orders WHERE id = 'or_aaaa01'").get().seq, 1);
});

test('editar só a observação preserva a rota calculada', async () => {
  const env = makeEnv();
  seedRoute(env);
  seedOrder(env, 'or_eeee01', 'P-001');
  const geometry = JSON.stringify({
    type: 'LineString',
    coordinates: [[-34.85, -7.14], [-34.86, -7.15]]
  });
  env._db
    .prepare("UPDATE orders SET seq = 1, lat = -7.14, lng = -34.85 WHERE id = 'or_eeee01'")
    .run();
  env._db
    .prepare('UPDATE routes SET distance_m = 1200, geometry = ?, optimized_at = ? WHERE id = ?')
    .run(geometry, new Date().toISOString(), 'rt_test1');

  const userId = await seedUser(env);
  const token = await seedSession(env, userId, 'sess-' + 'd'.repeat(30));

  const res = await call(
    env,
    new Request('http://test/api/orders/or_eeee01', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify({ notes: 'portão azul' })
    })
  );
  assert.equal(res.status, 200);
  assert.equal(env._db.prepare('SELECT seq FROM orders WHERE id = ?').get('or_eeee01').seq, 1);
  assert.equal(
    env._db.prepare('SELECT geometry FROM routes WHERE id = ?').get('rt_test1').geometry,
    geometry
  );

  const moved = await call(
    env,
    new Request('http://test/api/orders/or_eeee01', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify({ address: 'Rua Nova, 90' })
    })
  );
  assert.equal(moved.status, 200);
  const row = env._db.prepare('SELECT seq, lat, lng FROM orders WHERE id = ?').get('or_eeee01');
  assert.equal(row.seq, null);
  assert.equal(row.lat, null);
  assert.equal(row.lng, null);
  assert.equal(env._db.prepare('SELECT geometry FROM routes WHERE id = ?').get('rt_test1').geometry, null);
});

test('acompanhamento conta só paradas ainda não entregues', async () => {
  const env = makeEnv();
  seedRoute(env);
  seedOrder(env, 'or_ffff000001', 'P-001');
  seedOrder(env, 'or_ffff000002', 'P-002');
  seedOrder(env, 'or_ffff000003', 'P-003');
  const now = new Date().toISOString();
  env._db
    .prepare("UPDATE orders SET seq = 1, status = 'delivered', delivered_at = ? WHERE id = 'or_ffff000001'")
    .run(now);
  env._db
    .prepare("UPDATE orders SET seq = 2, status = 'delivered', delivered_at = ? WHERE id = 'or_ffff000002'")
    .run(now);
  env._db.prepare("UPDATE orders SET seq = 3 WHERE id = 'or_ffff000003'").run();

  const res = await call(env, new Request('http://test/api/acompanhar/tok_or_ffff000003'));
  assert.equal(res.status, 200);
  assert.equal(res.body.order.queuePosition, 1);
  assert.equal(res.body.order.seq, 3);
});

test('adicionar pedido com entrega ativa entra no fim e preserva a ordem', async () => {
  const env = makeEnv();
  seedRoute(env);
  seedOrder(env, 'or_gggg0001', 'P-001');
  env._db.prepare("UPDATE orders SET seq = 1 WHERE id = 'or_gggg0001'").run();
  await call(env, post(rider('or_gggg0001', 'en-route')));

  const userId = await seedUser(env);
  const token = await seedSession(env, userId, 'sess-' + 'e'.repeat(30));

  const res = await call(
    env,
    new Request('http://test/api/routes/rt_test1/orders', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify({ orders: [{ customer: 'Bia', address: 'Rua 2' }] })
    })
  );
  assert.equal(res.status, 201);
  assert.equal(env._db.prepare("SELECT seq FROM orders WHERE id = 'or_gggg0001'").get().seq, 1);
  assert.equal(env._db.prepare("SELECT seq FROM orders WHERE customer = 'Bia'").get().seq, null);
});

test('lista de rotas pagina e mantém as antigas acessíveis', async () => {
  const env = makeEnv();
  seedRoute(env);
  const now = new Date().toISOString();
  const insert = env._db.prepare(
    'INSERT INTO routes (id, token, name, route_date, status, pickup_address, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)'
  );
  for (let i = 1; i <= 60; i += 1) {
    const date = `2025-02-${String((i % 28) + 1).padStart(2, '0')}`;
    insert.run(`rt_hist_${String(i).padStart(2, '0')}`, `tok_hist_${i}_0123456789`, `Rota ${i}`, date, 'open', 'Loja', now, now);
  }

  const userId = await seedUser(env);
  const token = await seedSession(env, userId, 'sess-' + 'f'.repeat(30));
  const headers = { authorization: 'Bearer ' + token };

  let res = await call(env, new Request('http://test/api/routes', { headers }));
  assert.equal(res.status, 200);
  assert.equal(res.body.routes.length, 60);
  assert.equal(res.body.hasMore, true);

  res = await call(env, new Request('http://test/api/routes?offset=60', { headers }));
  assert.equal(res.status, 200);
  assert.equal(res.body.routes.length, 1);
  assert.equal(res.body.hasMore, false);
});

test('trocar o endereço de retirada exige coordenadas novas', async () => {
  const env = makeEnv();
  const adminId = await seedUser(env);
  const token = await seedSession(env, adminId, 'sess-' + 'b'.repeat(30));

  const save = (body) =>
    call(
      env,
      new Request('http://test/api/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
        body: JSON.stringify(body)
      })
    );

  let res = await save({ pickupAddress: 'Rua A, 10', pickupLat: -7.1, pickupLng: -34.8 });
  assert.equal(res.status, 200);

  res = await save({ pickupAddress: 'Rua B, 20', pickupLat: -7.1, pickupLng: -34.8 });
  assert.equal(res.status, 400);
  assert.equal(res.body.code, 'stale_pickup');

  res = await save({ pickupAddress: 'Rua B, 20', pickupLat: -7.2, pickupLng: -34.9 });
  assert.equal(res.status, 200);
  assert.equal(res.body.settings.pickupLat, -7.2);
});

test('motoboys são salvos com dias normalizados', async () => {
  const env = makeEnv();
  const adminId = await seedUser(env);
  const token = await seedSession(env, adminId, 'sess-' + 'g'.repeat(30));

  const res = await call(
    env,
    new Request('http://test/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify({
        drivers: [
          { name: 'Allandson', phone: '(83) 99999-1111', days: [2, 1, 2] },
          { name: '  ', days: [3] },
          { name: 'Rafael', phone: '83999992222', days: [3, 4, 5, 9] }
        ]
      })
    })
  );
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.settings.drivers, [
    { name: 'Allandson', phone: '(83) 99999-1111', days: [1, 2] },
    { name: 'Rafael', phone: '83999992222', days: [3, 4, 5] }
  ]);
});

test('rota recebe o motoboy do dia ou o escolhido', async () => {
  const env = makeEnv();
  const adminId = await seedUser(env);
  const token = await seedSession(env, adminId, 'sess-' + 'h'.repeat(30));
  const headers = { 'content-type': 'application/json', authorization: 'Bearer ' + token };

  await call(
    env,
    new Request('http://test/api/settings', {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        drivers: [
          { name: 'Allandson', phone: '83999991111', days: [1, 2] },
          { name: 'Rafael', phone: '83999992222', days: [3, 4, 5] }
        ]
      })
    })
  );

  const create = (body) =>
    call(env, new Request('http://test/api/routes', { method: 'POST', headers, body: JSON.stringify(body) }));

  // 2026-12-14 é segunda; 16 é quarta; 13 é domingo.
  let res = await create({ name: 'Seg', date: '2026-12-14' });
  assert.equal(res.body.route.driverName, 'Allandson');
  res = await create({ name: 'Qua', date: '2026-12-16' });
  assert.equal(res.body.route.driverName, 'Rafael');
  res = await create({ name: 'Dom', date: '2026-12-13' });
  assert.equal(res.body.route.driverName, null);
  res = await create({
    name: 'Manual',
    date: '2026-12-14',
    driverName: 'Rafael',
    driverPhone: '83999992222'
  });
  assert.equal(res.body.route.driverName, 'Rafael');
});

test('cliente vê o motoboy da rota', async () => {
  const env = makeEnv();
  seedRoute(env);
  env._db
    .prepare("UPDATE routes SET driver_name = 'Allandson', driver_phone = '83999991111' WHERE id = 'rt_test1'")
    .run();
  seedOrder(env, 'or_hhhh000001', 'P-001');
  await call(env, post(rider('or_hhhh000001', 'en-route')));

  const res = await call(env, new Request('http://test/api/acompanhar/tok_or_hhhh000001'));
  assert.equal(res.status, 200);
  assert.equal(res.body.driver.name, 'Allandson');
  assert.equal(res.body.driver.phone, '83999991111');
});
