import test from 'node:test';
import assert from 'node:assert/strict';

import {
  cep,
  coord,
  duplicateCodeError,
  estimateTrip,
  hasCoords,
  haversineM,
  isId,
  isoDate,
  newToken,
  optimizeTrip,
  parseGeometry,
  phone,
  randomHex,
  safeEqual,
  text
} from '../src/lib.js';

/* ------------------------------ validação ---------------------------- */

test('text normaliza espaços e limita o tamanho', () => {
  assert.equal(text('  Rua   das   Flores  '), 'Rua das Flores');
  assert.equal(text('abcdef', 3), 'abc');
  assert.equal(text(null), '');
});

test('phone mantém apenas caracteres úteis', () => {
  assert.equal(phone('(83) 99999-0000'), '(83) 99999-0000');
  assert.equal(phone('83 9<script>9999'), '83 99999');
  assert.equal(phone(undefined), '');
});

test('cep devolve 8 dígitos ou vazio', () => {
  assert.equal(cep('58051-022'), '58051022');
  assert.equal(cep('580.51022'), '58051022');
  assert.equal(cep('1234'), '');
  assert.equal(cep('580510221'), '58051022');
  assert.equal(cep(null), '');
});

test('coord aceita apenas números dentro da faixa', () => {
  assert.equal(coord('-7.1466', -90, 90), -7.1466);
  assert.equal(coord('', -90, 90), null);
  assert.equal(coord('abc', -90, 90), null);
  assert.equal(coord('91', -90, 90), null);
  assert.equal(coord(0, -90, 90), 0);
});

test('isoDate aceita apenas datas reais em AAAA-MM-DD', () => {
  assert.equal(isoDate('2026-11-26'), '2026-11-26');
  assert.equal(isoDate('2024-02-29'), '2024-02-29');
  assert.equal(isoDate('26/11/2026'), null);
  assert.equal(isoDate('2026-13-01'), null);
  assert.equal(isoDate('2026-02-30'), null);
  assert.equal(isoDate('2025-02-29'), null);
  assert.equal(isoDate(null), null);
});

test('isId valida o formato dos identificadores', () => {
  assert.equal(isId('or_123456'), true);
  assert.equal(isId('abc'), false);
  assert.equal(isId('com espaço'), false);
  assert.equal(isId(123456), false);
});

test('duplicateCodeError mapeia violação UNIQUE para 409 duplicate_code', () => {
  const err = duplicateCodeError(
    new Error('D1_ERROR: UNIQUE constraint failed: orders.route_id, orders.code')
  );
  assert.equal(err.status, 409);
  assert.equal(err.code, 'duplicate_code');
  assert.match(err.message, /ao mesmo tempo/);
  assert.equal(duplicateCodeError(new Error('network down')), null);
  assert.equal(duplicateCodeError(null), null);
});

/* ------------------------------ segurança ---------------------------- */

test('safeEqual compara sem vazar o tamanho', () => {
  assert.equal(safeEqual('abc', 'abc'), true);
  assert.equal(safeEqual('abc', 'abd'), false);
  assert.equal(safeEqual('abc', 'abcd'), false);
  assert.equal(safeEqual('', ''), true);
  assert.equal(safeEqual(null, ''), true);
});

test('randomHex/newToken geram hexadecimal do tamanho pedido', () => {
  assert.match(randomHex(8), /^[0-9a-f]{16}$/);
  assert.match(newToken(), /^[0-9a-f]{24}$/);
  assert.notEqual(newToken(), newToken());
});

/* ------------------------------ geografia ---------------------------- */

test('hasCoords rejeita pontos incompletos', () => {
  assert.equal(hasCoords({ lat: -7.1, lng: -34.8 }), true);
  assert.equal(hasCoords({ lat: '0', lng: '0' }), true);
  assert.equal(hasCoords({ lat: null, lng: -34.8 }), false);
  assert.equal(hasCoords({ lat: -7.1, lng: '' }), false);
  assert.equal(hasCoords({ lat: 'x', lng: -34.8 }), false);
  assert.equal(hasCoords(null), false);
});

test('haversineM mede distância aproximada em metros', () => {
  const a = { lat: -7.1466257, lng: -34.8484656 };
  const b = { lat: -7.0975186, lng: -34.8353504 };
  const d = haversineM(a, b);
  assert.ok(d > 5000 && d < 6000, `distância inesperada: ${d}`);
  assert.equal(haversineM(a, a), 0);
});

test('estimateTrip devolve permutação, distância e geometria', () => {
  const start = { lat: -7.1466, lng: -34.8485 };
  const points = [
    { lat: -7.13, lng: -34.84 },
    { lat: -7.10, lng: -34.83 },
    { lat: -7.16, lng: -34.86 }
  ];
  const trip = estimateTrip(start, points);
  assert.equal(trip.source, 'estimate');
  assert.deepEqual([...trip.order].sort(), [0, 1, 2]);
  assert.ok(trip.distance > 0);
  assert.ok(trip.duration > 0);
  assert.equal(trip.geometry.type, 'LineString');
  assert.equal(trip.geometry.coordinates.length, points.length + 1);
  assert.deepEqual(trip.geometry.coordinates[0], [start.lng, start.lat]);
});

test('optimizeTrip com um ponto não chama o OSRM', async () => {
  const start = { lat: -7.1466, lng: -34.8485 };
  const trip = await optimizeTrip(start, [{ lat: -7.13, lng: -34.84 }]);
  assert.equal(trip.source, 'estimate');
  assert.deepEqual(trip.order, [0]);
  assert.ok(trip.distance > 0);
});

test('optimizeTrip sem pontos falha com 400', async () => {
  await assert.rejects(
    () => optimizeTrip({ lat: 0, lng: 0 }, []),
    (err) => err.status === 400
  );
});

/* ------------------------------ geometria ---------------------------- */

test('parseGeometry só aceita LineString válido', () => {
  assert.equal(parseGeometry(null), null);
  assert.equal(parseGeometry(''), null);
  assert.equal(parseGeometry('não é json'), null);
  assert.equal(parseGeometry('{"type":"Point"}'), null);
  const geo = { type: 'LineString', coordinates: [[0, 0], [1, 1]] };
  assert.deepEqual(parseGeometry(JSON.stringify(geo)), geo);
});
