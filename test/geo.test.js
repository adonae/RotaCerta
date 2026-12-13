import test from 'node:test';
import assert from 'node:assert/strict';

import { composeAddress, splitAddress } from '../public/assets/geo.js';

test('composeAddress junta rua, número, bairro, cidade e estado', () => {
  const info = { street: 'Rua das Flores', neighborhood: 'Centro', city: 'João Pessoa', state: 'pb' };
  assert.equal(composeAddress(info, '120'), 'Rua das Flores, 120, Centro, João Pessoa - PB');
  assert.equal(composeAddress(info, ''), 'Rua das Flores, Centro, João Pessoa - PB');
});

test('splitAddress separa o endereço salvo', () => {
  assert.deepEqual(splitAddress('Rua das Flores, 120, Centro, João Pessoa - PB'), {
    street: 'Rua das Flores', number: '120', neighborhood: 'Centro', city: 'João Pessoa', state: 'PB'
  });
  assert.deepEqual(splitAddress('Rua das Flores, Centro, João Pessoa - PB'), {
    street: 'Rua das Flores', number: '', neighborhood: 'Centro', city: 'João Pessoa', state: 'PB'
  });
});

test('split e compose preservam o endereço existente', () => {
  for (const value of [
    'Rua das Flores, 120, Centro, João Pessoa - PB',
    'Rua A, 10 - Centro, João Pessoa - PB',
    'Av. Epitácio Pessoa, 1500, Miramar',
    'Rua Sem Número, Centro'
  ]) {
    const parts = splitAddress(value);
    assert.equal(composeAddress(parts, parts.number), value);
  }
});
