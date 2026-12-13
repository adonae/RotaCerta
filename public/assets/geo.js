/* ============================================================
   RotaCerta — geolocalização, geocodificação e CEP

   Módulo coeso usado pelo painel (e por `hasCoords` no
   acompanhamento). Não depende do estado da tela.
   ============================================================ */

import { formatCep, validCoord } from './common.js';

export function hasCoords(point) {
  return Boolean(point) && validCoord(point.lat) && validCoord(point.lng);
}

/* ------------------------------ geocodificação ---------------------- */

export function buildGeocodeQuery(address, city) {
  const clean = String(address || '').replace(/\s+/g, ' ').trim();
  const hasCity = /jo[aã]o pessoa/i.test(clean);
  const hasCountry = /brasil/i.test(clean);
  return [clean, hasCity ? null : city, hasCountry ? null : 'Brasil'].filter(Boolean).join(', ');
}

let lastNominatimAt = 0;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function geocodeQuery(query) {
  if (!query) return null;
  const wait = 1100 - (Date.now() - lastNominatimAt);
  if (wait > 0) await sleep(wait);
  lastNominatimAt = Date.now();

  const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&countrycodes=br&q=${encodeURIComponent(query)}`;
  const res = await fetch(url, {
    headers: { 'accept-language': 'pt-BR' },
    signal: AbortSignal.timeout(30000),
    referrerPolicy: 'strict-origin-when-cross-origin'
  });
  if (!res.ok) throw new Error(`Busca de endereço indisponível (${res.status}).`);
  const list = await res.json();
  if (!Array.isArray(list) || !list.length) return null;
  const lat = Number(list[0].lat);
  const lng = Number(list[0].lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return { lat, lng, label: list[0].display_name || '' };
}

async function geocodeAwesomeCep(cep) {
  const digits = validCep(cep);
  if (!digits) return null;
  const res = await fetch(`https://cep.awesomeapi.com.br/json/${digits}`, {
    signal: AbortSignal.timeout(10000),
    referrerPolicy: 'strict-origin-when-cross-origin'
  });
  if (!res.ok) return null;
  const data = await res.json();
  const lat = Number(data?.lat);
  const lng = Number(data?.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return { lat, lng, label: data?.address || '' };
}

export async function geocodeOrder(order, city) {
  let nominatimDown = false;

  try {
    const full = await geocodeQuery(buildGeocodeQuery(order.address, city));
    if (full) return { ...full, source: 'nominatim' };
  } catch (err) {
    nominatimDown = true;
    console.warn('Busca pelo endereço falhou:', order.address, err);
  }

  const cep = validCep(order.cep);
  if (!cep) return null;

  if (!nominatimDown) {
    try {
      const byCep = await geocodeQuery(buildGeocodeQuery(formatCep(cep), city));
      if (byCep) return { ...byCep, source: 'cep' };
    } catch (err) {
      console.warn('Busca pelo CEP falhou:', cep, err);
    }
  }

  try {
    const byCep = await geocodeAwesomeCep(cep);
    if (byCep) return { ...byCep, source: 'cep' };
  } catch (err) {
    console.warn('Busca pelo CEP (AwesomeAPI) falhou:', cep, err);
  }

  return null;
}

/* -------------------------------- CEP -------------------------------- */

const cepCache = new Map();

function cepDigits(value) {
  return String(value || '').replace(/\D/g, '').slice(0, 8);
}

export function validCep(value) {
  const digits = cepDigits(value);
  return digits.length === 8 ? digits : '';
}

function normalizeCep(raw) {
  return {
    cep: cepDigits(raw?.cep),
    street: String(raw?.street || '').trim(),
    neighborhood: String(raw?.neighborhood || '').trim(),
    city: String(raw?.city || '').trim(),
    state: String(raw?.state || '').trim().toUpperCase()
  };
}

export function composeAddress(info, number = '') {
  if (!info) return '';
  const parts = [];
  const houseNumber = String(number || '').trim();
  if (info.street) parts.push(houseNumber ? `${info.street}, ${houseNumber}` : info.street);
  if (info.neighborhood) parts.push(info.neighborhood);
  const city = [info.city, String(info.state || '').trim().toUpperCase()].filter(Boolean).join(' - ');
  if (city) parts.push(city);
  return parts.join(', ');
}

// Separa o endereço salvo para editar em campos. O número só é assumido
// quando a parte seguinte tem dígito; senão ela fica no bairro.
export function splitAddress(value) {
  const parts = String(value || '').split(',').map((p) => p.trim()).filter(Boolean);
  let city = '';
  let state = '';
  const last = parts[parts.length - 1] || '';
  const cityState = last.match(/^(.*?)\s+-\s+([A-Za-z]{2})$/);
  if (cityState) {
    city = cityState[1].trim();
    state = cityState[2].toUpperCase();
    parts.pop();
  }
  const street = parts.shift() || '';
  let number = '';
  if (parts.length && /\d/.test(parts[0])) number = parts.shift();
  return { street, number, neighborhood: parts.join(', '), city, state };
}

// Cidade e UF ficam juntas nas configurações ("Cidade - UF" ou "Cidade, UF").
export function splitCity(value) {
  const parts = String(value || '').split(/\s+-\s+|,\s*/).map((p) => p.trim()).filter(Boolean);
  const last = parts[parts.length - 1] || '';
  if (parts.length > 1 && /^[A-Za-z]{2}$/.test(last)) {
    return { city: parts.slice(0, -1).join(', '), state: last.toUpperCase() };
  }
  return { city: parts.join(', '), state: '' };
}

async function lookupCep(value) {
  const digits = validCep(value);
  if (!digits) return null;
  if (cepCache.has(digits)) return cepCache.get(digits);

  const viaCep = async () => {
    const res = await fetch(`https://viacep.com.br/ws/${digits}/json/`, {
      signal: AbortSignal.timeout(10000),
      referrerPolicy: 'strict-origin-when-cross-origin'
    });
    if (!res.ok) throw new Error(`ViaCEP ${res.status}`);
    const data = await res.json();
    if (!data || data.erro) return null;
    return normalizeCep({
      cep: data.cep,
      street: data.logradouro,
      neighborhood: data.bairro,
      city: data.localidade,
      state: data.uf
    });
  };

  const brasilApi = async () => {
    const res = await fetch(`https://brasilapi.com.br/api/cep/v1/${digits}`, {
      signal: AbortSignal.timeout(10000),
      referrerPolicy: 'strict-origin-when-cross-origin'
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`BrasilAPI ${res.status}`);
    const data = await res.json();
    return normalizeCep({
      cep: data.cep,
      street: data.street,
      neighborhood: data.neighborhood,
      city: data.city,
      state: data.state
    });
  };

  let info = null;
  try {
    info = await viaCep();
  } catch (err) {
    console.warn('Consulta de CEP falhou no ViaCEP:', err);
  }
  if (!info) {
    try {
      info = await brasilApi();
    } catch (err) {
      console.warn('Consulta de CEP falhou no BrasilAPI:', err);
    }
  }

  if (info && info.cep) cepCache.set(digits, info);
  return info && info.cep ? info : null;
}

export function wireCepField(dialog, { addressName = 'address', numberName = 'number' } = {}) {
  const input = dialog.querySelector('[name="cep"]');
  const address = dialog.querySelector(`[name="${addressName}"]`);
  const number = numberName ? dialog.querySelector(`[name="${numberName}"]`) : null;
  const street = dialog.querySelector('[name="street"]');
  const neighborhood = dialog.querySelector('[name="neighborhood"]');
  const city = dialog.querySelector('[name="city"]');
  const state = dialog.querySelector('[name="state"]');
  const structured = Boolean(street && neighborhood && city && state);
  const status = dialog.querySelector('[data-cep-status]');
  if (!input || (!address && !structured) || !status) return;

  const hint = 'Digite o CEP para preencher rua, bairro e cidade.';
  const setStatus = (message, tone = '') => {
    status.textContent = message;
    status.className = `hint field-status${tone === 'error' ? ' error' : tone === 'ok' ? ' ok' : ''}`;
  };
  let dirty = false;
  let timer = null;
  let inFlight = null;
  let inFlightDigits = '';
  let lastComposed = '';

  input.value = formatCep(input.value);

  const applyAddress = (info) => {
    if (structured) {
      street.value = info.street;
      neighborhood.value = info.neighborhood;
      city.value = info.city;
      state.value = info.state;
      for (const el of [street, neighborhood, city, state]) {
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
      return;
    }
    lastComposed = composeAddress(info, number ? number.value : '');
    address.value = lastComposed;
    address.dispatchEvent(new Event('input', { bubbles: true }));
  };

  const run = async () => {
    const digits = validCep(input.value);
    if (!digits) { setStatus(hint); return; }
    if (inFlight && inFlightDigits === digits) return inFlight;

    inFlightDigits = digits;
    const task = (async () => {
      setStatus('Buscando endereço…');
      try {
        const info = await lookupCep(digits);
        if (validCep(input.value) !== digits) return;
        if (!info) {
          setStatus('CEP não encontrado. Confira o número ou preencha o endereço manualmente.', 'error');
          return;
        }
        input.value = formatCep(info.cep);
        applyAddress(info);
        if (number) {
          setStatus(`Endereço encontrado em ${info.city} - ${info.state}. Confira ou complete o número.`, 'ok');
        } else {
          setStatus('Endereço preenchido. Ajuste o número e o complemento se precisar.', 'ok');
        }
      } catch (err) {
        console.warn('Consulta de CEP indisponível:', err);
        setStatus('Não foi possível consultar o CEP agora. Preencha o endereço manualmente.', 'error');
      }
    })();

    inFlight = task;
    try {
      await task;
    } finally {
      if (inFlight === task) {
        inFlight = null;
        inFlightDigits = '';
      }
      dirty = false;
    }
    return task;
  };

  dialog.__cepFill = run;

  input.addEventListener('input', () => {
    input.value = formatCep(input.value);
    dirty = true;
    clearTimeout(timer);
    if (validCep(input.value)) {
      timer = setTimeout(run, 450);
    } else {
      setStatus(hint);
    }
  });
  input.addEventListener('blur', () => {
    clearTimeout(timer);
    if (dirty && validCep(input.value)) run();
  });

  if (number && !structured) {
    number.addEventListener('input', () => {
      const info = validCep(input.value) ? cepCache.get(validCep(input.value)) : null;
      if (!info) return;
      if (address.value.trim() && address.value !== lastComposed) return;
      lastComposed = composeAddress(info, number.value);
      address.value = lastComposed;
      address.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
}
