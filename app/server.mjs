#!/usr/bin/env node
/**
 * Mosaico Vistas - servidor local.
 *
 * Por que existe: a API do COR exige o header Origin (same-origin) e nao
 * libera CORS, entao o navegador nao consegue falar com ela direto.
 * Este processo faz tres coisas:
 *   1. serve os arquivos de public/
 *   2. busca a lista de cameras e repassa a sinalizacao WebRTC (WHEP)
 *      injetando Origin/Referer
 *   3. guarda a configuracao em config.json
 *
 * A midia (video) NAO passa por aqui: o navegador conecta direto nos
 * servidores do COR via ICE/TURN.
 *
 * Uso: node server.mjs   (ou iniciar.cmd)
 */
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exec, execFile } from 'node:child_process';
import os from 'node:os';
import { getProvider, publicProviders, DEFAULT_PROVIDER } from './providers/index.mjs';
import { COR_HEADERS, COR_PLAYER } from './providers/cor-rio.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const CONFIG_FILE = path.join(ROOT, 'config.json');

// Pasta de onde o app foi extraido pode ser somente leitura (Program Files,
// pendrive protegido). Nesse caso a configuracao vai para o perfil do usuario.
const CONFIG_FALLBACK = path.join(
  process.env.LOCALAPPDATA || process.env.APPDATA || os.tmpdir(),
  'MosaicoCOR',
  'config.json'
);
let configFile = CONFIG_FILE;

const LIST_TTL_MS = 5 * 60 * 1000;
const MAX_BODY = 1024 * 1024;
const SNAPSHOT_MAX = 200;

const DEFAULT_CONFIG = (() => {
  const meta = getProvider(DEFAULT_PROVIDER);
  return {
    provider: DEFAULT_PROVIDER,
    center: { ...(meta?.defaultCenter || { lat: 0, lon: 0, label: '' }) },
    radiusKm: meta?.defaultRadiusKm || 10,
    layout: { cols: 2, rows: 2 },
    cameras: [],
  };
})();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ */
/*  Configuracao                                                       */
/* ------------------------------------------------------------------ */

function sanitizeConfig(input) {
  const cfg = structuredClone(DEFAULT_CONFIG);
  if (!input || typeof input !== 'object') return cfg;

  const providerId = typeof input.provider === 'string' ? input.provider.trim() : '';
  // A cidade escolhida saiu do app (ex.: o COR fechou): recomeca inteiro na
  // cidade padrao, em vez de misturar centro/raio/cameras da cidade antiga.
  if (providerId && !getProvider(providerId)) return cfg;
  if (getProvider(providerId)) cfg.provider = providerId;

  if (input.center && typeof input.center === 'object') {
    const lat = Number(input.center.lat);
    const lon = Number(input.center.lon);
    if (Number.isFinite(lat) && lat >= -90 && lat <= 90) cfg.center.lat = lat;
    if (Number.isFinite(lon) && lon >= -180 && lon <= 180) cfg.center.lon = lon;
    if (typeof input.center.label === 'string' && input.center.label.trim()) {
      cfg.center.label = input.center.label.trim().slice(0, 120);
    }
  }

  const provider = getProvider(cfg.provider);
  const maxRadius = provider?.maxRadiusKm || 10;

  const radius = Number(input.radiusKm);
  if (Number.isFinite(radius)) cfg.radiusKm = Math.min(maxRadius, Math.max(0.1, radius));

  if (input.layout && typeof input.layout === 'object') {
    const cols = Number(input.layout.cols);
    const rows = Number(input.layout.rows);
    if (Number.isInteger(cols) && cols >= 1 && cols <= 4) cfg.layout.cols = cols;
    if (Number.isInteger(rows) && rows >= 1 && rows <= 4) cfg.layout.rows = rows;
  }

  if (Array.isArray(input.cameras)) {
    const seen = new Set();
    const cameras = [];
    for (const item of input.cameras) {
      if (!item || typeof item !== 'object') continue;
      let apiId = String(item.apiId ?? '').trim().slice(0, 64);

      // Configs antigas do COR podem ter o id sem os zeros a esquerda.
      if (cfg.provider === 'cor-rio' && /^\d+$/.test(apiId)) {
        apiId = apiId.padStart(6, '0');
      }

      if (!apiId || !/^[A-Za-z0-9_.:-]+$/.test(apiId) || seen.has(apiId)) continue;
      seen.add(apiId);
      const nome = typeof item.nome === 'string' ? item.nome.slice(0, 160) : '';
      cameras.push({ apiId, nome });
      if (cameras.length >= 16) break;
    }
    cfg.cameras = cameras;
  }

  return cfg;
}

async function loadConfig() {
  for (const file of [CONFIG_FILE, CONFIG_FALLBACK]) {
    try {
      const raw = await fsp.readFile(file, 'utf8');
      configFile = file;
      return sanitizeConfig(JSON.parse(raw));
    } catch {
      /* tenta o proximo */
    }
  }
  return structuredClone(DEFAULT_CONFIG);
}

async function saveConfig(cfg) {
  const clean = sanitizeConfig(cfg);
  const data = JSON.stringify(clean, null, 2) + '\n';

  const write = async (file) => {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    await fsp.writeFile(tmp, data, 'utf8');
    await fsp.rename(tmp, file);
  };

  try {
    await write(CONFIG_FILE);
    configFile = CONFIG_FILE;
  } catch {
    await write(CONFIG_FALLBACK);
    configFile = CONFIG_FALLBACK;
  }
  return clean;
}

/* ------------------------------------------------------------------ */
/*  Providers de cameras                                               */
/* ------------------------------------------------------------------ */

const cameraLists = new Map(); // providerId -> { at, data }
const snapshotCache = new Map(); // provider:id:frame -> { at, buf, type, ttl }

function requireProvider(id) {
  const provider = getProvider(id);
  if (!provider) {
    const err = new Error('Cidade (provider) desconhecida');
    err.status = 400;
    throw err;
  }
  return provider;
}

async function providerCameras(providerId, force = false) {
  const provider = requireProvider(providerId);
  const hit = cameraLists.get(provider.id);
  if (!force && hit && Date.now() - hit.at < LIST_TTL_MS) return hit.data;

  const data = await provider.listCameras(force);
  cameraLists.set(provider.id, { at: Date.now(), data });
  return data;
}

async function findCamera(providerId, cameraId) {
  const list = await providerCameras(providerId);
  return list.find((c) => c.id === cameraId) || null;
}

async function streamInfo(providerId, cameraId) {
  const provider = requireProvider(providerId);
  const camera = await findCamera(providerId, cameraId);
  if (!camera) {
    const err = new Error('Camera nao encontrada nesta cidade');
    err.status = 404;
    throw err;
  }
  const stream = await provider.stream(camera);

  if (stream.kind === 'snapshot') {
    return {
      kind: 'snapshot',
      refreshMs: stream.refreshMs || 5000,
      frames: stream.frames || 1,
      url:
        `/api/snapshot?provider=${encodeURIComponent(provider.id)}` +
        `&id=${encodeURIComponent(cameraId)}&frame={frame}`,
    };
  }

  // Clipe de video (MP4 regravado periodicamente, ex.: Nittrans): o tile
  // pergunta o clipe atual ao servidor, toca direto do host da fonte e, ao
  // terminar, espera o proximo arquivo. A foto publica serve de reserva.
  if (stream.kind === 'clip') {
    return {
      kind: 'clip',
      url:
        `/api/clip?provider=${encodeURIComponent(provider.id)}` +
        `&id=${encodeURIComponent(cameraId)}`,
      poster:
        `/api/snapshot?provider=${encodeURIComponent(provider.id)}` +
        `&id=${encodeURIComponent(cameraId)}&frame=1`,
      refreshMs: stream.refreshMs || 60000,
      pollMs: stream.pollMs || 10000,
    };
  }

  // HLS de terceiros: a playlist e os segmentos passam pelo proxy local,
  // que resolve o Referer exigido pela fonte e o CORS.
  if (stream.kind === 'hls' && stream.proxy) {
    return {
      kind: 'hls',
      url:
        `/api/hls?provider=${encodeURIComponent(provider.id)}` +
        `&id=${encodeURIComponent(cameraId)}` +
        `&u=${encodeURIComponent(stream.url)}`,
    };
  }

  return { kind: stream.kind, url: stream.url || null };
}

const IMAGE_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36';

/** Evita que o CDN da fonte devolva uma copia em cache. */
function cacheBust(url) {
  return `${url}${url.includes('?') ? '&' : '?'}t=${Date.now()}`;
}

/**
 * Um HEAD no arquivo da foto diz se ela mudou, sem baixar a imagem.
 * Em caso de erro de rede, mantem o quadro atual (true).
 */
async function unchanged(baseUrl, hit, provider) {
  try {
    const r = await fetch(cacheBust(baseUrl), {
      method: 'HEAD',
      headers: {
        'User-Agent': IMAGE_UA,
        Accept: 'image/jpeg,image/*;q=0.9,*/*;q=0.8',
        ...(provider.imageHeaders || {}),
      },
      signal: AbortSignal.timeout(10000),
      cache: 'no-store',
    });
    if (!r.ok) return false;

    const etag = r.headers.get('etag');
    const lastMod = r.headers.get('last-modified');
    if (hit.etag && etag) return hit.etag === etag;
    if (hit.lastModified && lastMod) return hit.lastModified === lastMod;
    return false;
  } catch {
    return true;
  }
}

async function getSnapshot(providerId, cameraId, frame) {
  const provider = requireProvider(providerId);
  const camera = await findCamera(providerId, cameraId);
  if (!camera) {
    const err = new Error('Camera nao encontrada nesta cidade');
    err.status = 404;
    throw err;
  }

  const stream = await provider.stream(camera);
  // Clipe de video: a foto de reserva vem do mesmo provider, no mesmo cache.
  const image =
    stream.kind === 'snapshot'
      ? stream
      : stream.kind === 'clip' && stream.posterUrl
        ? {
            kind: 'snapshot',
            url: stream.posterUrl,
            frames: 1,
            refreshMs: stream.refreshMs || 60000,
            revalidate: true, // a fonte manda Last-Modified
          }
        : null;
  if (!image) throw new Error('Esta camera nao usa imagem estatica');

  const n = Math.max(1, Math.min(Number(frame) || 1, image.frames || 1));
  const key = `${provider.id}:${camera.id}:${n}`;
  const hit = snapshotCache.get(key);
  const baseUrl = image.url.replace('{frame}', String(n));

  if (hit) {
    if (Date.now() - hit.at < hit.ttl) return { img: hit, source: 'hit' };

    /*
     * Fontes que publicam a foto em um arquivo fixo (Madrid, Caltrans) aceitam
     * revalidacao: um HEAD barato diz se a imagem mudou. So baixamos os
     * ~500 KB quando o ETag/Last-Modified realmente mudou.
     */
    if (image.revalidate && (await unchanged(baseUrl, hit, provider))) {
      hit.at = Date.now();
      return { img: hit, source: 'revalidated' };
    }
  }

  const url = image.revalidate ? cacheBust(baseUrl) : baseUrl;
  let r;
  try {
    r = await fetch(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
          '(KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36',
        Accept: 'image/jpeg,image/*;q=0.9,*/*;q=0.8',
        ...(provider.imageHeaders || {}),
      },
      signal: AbortSignal.timeout(20000),
    });
  } catch (err) {
    // Fonte instavel: mantem o ultimo quadro em vez de apagar o tile.
    if (hit) return { img: hit, source: 'stale' };
    throw err;
  }

  if (!r.ok) {
    // 403/5xx intermitente (comum em Madrid): serve a foto anterior.
    if (hit) return { img: hit, source: 'stale' };
    throw new Error(`Imagem respondeu HTTP ${r.status}`);
  }

  const entry = {
    at: Date.now(),
    type: r.headers.get('content-type') || 'image/jpeg',
    buf: Buffer.from(await r.arrayBuffer()),
    ttl: Math.max(1000, image.refreshMs || 5000),
    etag: r.headers.get('etag'),
    lastModified: r.headers.get('last-modified'),
  };

  if (snapshotCache.size >= SNAPSHOT_MAX) {
    let oldestKey = null;
    let oldestAt = Infinity;
    for (const [k, v] of snapshotCache) {
      if (v.at < oldestAt) {
        oldestAt = v.at;
        oldestKey = k;
      }
    }
    if (oldestKey) snapshotCache.delete(oldestKey);
  }
  snapshotCache.set(key, entry);
  return { img: entry, source: 'miss' };
}

/* ------------------------------------------------------------------ */
/*  Clipe de video (MP4 regravado periodicamente)                      */
/* ------------------------------------------------------------------ */

/*
 * A Nittrans publica o "ultimo minuto" de cada camera em um MP4 fixo. O
 * arquivo e regravado a cada ~1 min, mas nao tem nome/URL novos, entao o
 * navegador nao sabe quando trocar. O servidor responde com a URL do clipe
 * atual (marcada com o `Last-Modified`) e o tile pergunta de novo quando o
 * video termina, em vez de baixar o mesmo arquivo outra vez.
 *
 * O HEAD e barato; o video em si vai direto da fonte para o navegador.
 */

const clipCache = new Map(); // provider:id -> { at, data }
const CLIP_INFO_TTL_MS = 5000;

async function getClip(providerId, cameraId) {
  const provider = requireProvider(providerId);
  const camera = await findCamera(providerId, cameraId);
  if (!camera) {
    const err = new Error('Camera nao encontrada nesta cidade');
    err.status = 404;
    throw err;
  }

  const stream = await provider.stream(camera);
  if (stream.kind !== 'clip') {
    const err = new Error('Esta camera nao usa video em clipe');
    err.status = 409;
    throw err;
  }

  const key = `${provider.id}:${camera.id}`;
  const hit = clipCache.get(key);
  if (hit && Date.now() - hit.at < CLIP_INFO_TTL_MS) return hit.data;

  let r;
  try {
    r = await fetch(stream.url, {
      method: 'HEAD',
      headers: {
        'User-Agent': IMAGE_UA,
        Accept: 'video/mp4,video/*;q=0.9,*/*;q=0.8',
      },
      signal: AbortSignal.timeout(10000),
      cache: 'no-store',
    });
  } catch {
    if (hit) return hit.data; // rede instavel: mantem o clipe que ja tocava
    const err = new Error('Falha ao consultar o video da camera');
    err.status = 502;
    throw err;
  }

  if (!r.ok) {
    // Camera que so publica foto (ou saiu do ar): o tile cai para a imagem.
    const err = new Error('Esta camera nao publica video no momento');
    err.status = 404;
    throw err;
  }

  const lastModified = r.headers.get('last-modified') || '';
  const length = Number(r.headers.get('content-length')) || 0;
  const stamp = Date.parse(lastModified);
  const token = Number.isFinite(stamp) ? String(stamp) : String(length);
  const data = {
    // A marca evita que o navegador reaproveite o clipe anterior do cache.
    url: `${stream.url}${stream.url.includes('?') ? '&' : '?'}v=${token}`,
    lastModified,
    length,
    token,
  };

  clipCache.set(key, { at: Date.now(), data });
  return data;
}

/* ------------------------------------------------------------------ */
/*  Proxy de HLS (playlists e segmentos de terceiros)                  */
/* ------------------------------------------------------------------ */

/*
 * Alguns orgaos (Caltrans) publicam HLS sem CORS e exigem Referer.
 * O navegador nao consegue buscar direto, entao o servidor busca e
 * reescreve a playlist para que os segmentos tambem passem por aqui.
 */

const HLS_MAX_BYTES = 32 * 1024 * 1024;

const HLS_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36';

function hlsLocalUrl(providerId, cameraId, upstream) {
  return (
    `/api/hls?provider=${encodeURIComponent(providerId)}` +
    `&id=${encodeURIComponent(cameraId)}` +
    `&u=${encodeURIComponent(upstream)}`
  );
}

/** Troca cada URL da playlist (relativa ou absoluta) pela rota local. */
function rewritePlaylist(text, baseUrl, providerId, cameraId) {
  return text
    .split(/\r?\n/)
    .map((line) => {
      const t = line.trim();
      if (!t) return line;

      if (t.startsWith('#')) {
        return t.replace(/URI="([^"]+)"/g, (match, uri) => {
          if (uri.startsWith('data:')) return match;
          try {
            return `URI="${hlsLocalUrl(providerId, cameraId, new URL(uri, baseUrl).href)}"`;
          } catch {
            return match;
          }
        });
      }

      try {
        return hlsLocalUrl(providerId, cameraId, new URL(t, baseUrl).href);
      } catch {
        return line;
      }
    })
    .join('\n');
}

async function getHls(providerId, cameraId, upstream) {
  const provider = requireProvider(providerId);
  const hosts = provider.hlsHosts || [];

  if (!hosts.length) {
    const err = new Error('Esta cidade nao usa video HLS');
    err.status = 400;
    throw err;
  }

  const camera = await findCamera(providerId, cameraId);
  if (!camera) {
    const err = new Error('Camera nao encontrada nesta cidade');
    err.status = 404;
    throw err;
  }

  let target = upstream;
  if (!target) {
    const stream = await provider.stream(camera);
    if (stream.kind !== 'hls') {
      const err = new Error('Esta camera nao esta transmitindo video');
      err.status = 409;
      throw err;
    }
    target = stream.url;
  }

  let parsed;
  try {
    parsed = new URL(target);
  } catch {
    const err = new Error('URL de video invalida');
    err.status = 400;
    throw err;
  }

  // So os hosts declarados pelo provider: evita virar proxy aberto.
  if (parsed.protocol !== 'https:' || !hosts.includes(parsed.hostname)) {
    const err = new Error('Host de video nao permitido');
    err.status = 403;
    throw err;
  }

  const r = await fetch(parsed.href, {
    headers: {
      'User-Agent': HLS_UA,
      Accept: '*/*',
      ...(provider.hlsReferer ? { Referer: provider.hlsReferer } : {}),
    },
    signal: AbortSignal.timeout(20000),
    cache: 'no-store',
  });

  if (!r.ok) {
    const err = new Error(`Video respondeu HTTP ${r.status}`);
    err.status = 502;
    throw err;
  }

  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > HLS_MAX_BYTES) {
    const err = new Error('Trecho de video grande demais');
    err.status = 502;
    throw err;
  }

  const type = r.headers.get('content-type') || 'application/octet-stream';
  const isPlaylist = /mpegurl/i.test(type) || buf.subarray(0, 7).toString() === '#EXTM3U';
  if (!isPlaylist) return { type, buf, playlist: false };

  return {
    type: 'application/vnd.apple.mpegurl',
    buf: Buffer.from(rewritePlaylist(buf.toString('utf8'), parsed.href, provider.id, cameraId), 'utf8'),
    playlist: true,
  };
}

/* ------------------------------------------------------------------ */
/*  Geocodificacao (buscar regiao por CEP / endereco)                  */
/* ------------------------------------------------------------------ */

/*
 * Nominatim (OpenStreetMap) e ViaCEP sao servicos publicos e gratuitos.
 * Eles pedem identificacao no User-Agent e no maximo 1 requisicao por
 * segundo, por isso guardamos as respostas em memoria por 10 minutos.
 */

const NOMINATIM = 'https://nominatim.openstreetmap.org';
const VIACEP = 'https://viacep.com.br/ws';
const GEO_TTL_MS = 10 * 60 * 1000;
const GEO_UA = 'MosaicoCOR/1.0 (aplicativo local de uso pessoal)';

const geoCache = new Map();

function cacheGet(key) {
  const hit = geoCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > GEO_TTL_MS) {
    geoCache.delete(key);
    return null;
  }
  return hit.value;
}

function cacheSet(key, value) {
  if (geoCache.size > 300) geoCache.clear();
  geoCache.set(key, { at: Date.now(), value });
  return value;
}

async function geoJson(url) {
  const r = await fetch(url, {
    headers: { 'User-Agent': GEO_UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(12000),
  });
  if (!r.ok) throw new Error(`Servico de mapas respondeu ${r.status}`);
  return r.json();
}

/** Busca livre: rua, bairro, ponto de referencia. */
async function geoSearch(q, limit = 6, cc = 'br') {
  const key = `s:${cc}:${q.toLowerCase()}:${limit}`;
  const cached = cacheGet(key);
  if (cached) return cached;

  const url = new URL(NOMINATIM + '/search');
  url.searchParams.set('q', q);
  url.searchParams.set('format', 'jsonv2');
  url.searchParams.set('limit', String(limit));
  url.searchParams.set('addressdetails', '1');
  url.searchParams.set('accept-language', 'pt-BR');
  if (cc) url.searchParams.set('countrycodes', cc);

  const raw = await geoJson(url);
  const results = (Array.isArray(raw) ? raw : []).map((r) => ({
    label: String(r.display_name || '').replace(/, Brasil$/, ''),
    lat: Number(r.lat),
    lon: Number(r.lon),
    bbox: Array.isArray(r.boundingbox) ? r.boundingbox.map(Number) : null,
    tipo: r.type || r.category || '',
  }));

  return cacheSet(key, results.filter((r) => Number.isFinite(r.lat) && Number.isFinite(r.lon)));
}

/** CEP: o ViaCEP diz qual e o logradouro, o Nominatim diz onde ele fica. */
async function geoCep(cep) {
  const digits = String(cep).replace(/\D+/g, '');
  if (digits.length !== 8) throw new Error('CEP precisa ter 8 digitos');

  const key = `c:${digits}`;
  const cached = cacheGet(key);
  if (cached) return cached;

  const dados = await geoJson(`${VIACEP}/${digits}/json/`);
  if (!dados || dados.erro) return cacheSet(key, []);

  const partes = [dados.logradouro, dados.bairro, dados.localidade, dados.uf, 'Brasil']
    .filter(Boolean)
    .join(', ');

  const results = await geoSearch(partes, 8);
  if (!results.length) return cacheSet(key, []);

  // O Nominatim devolve varios trechos da mesma rua. O CEP de cada trecho
  // aparece no rotulo, entao escolhemos o numericamente mais proximo.
  const alvo = Number(digits);
  let melhor = results[0];
  let menorDistancia = Infinity;
  for (const r of results) {
    const m = /(\d{5})-?(\d{3})/.exec(r.label);
    if (!m) continue;
    const diff = Math.abs(Number(m[1] + m[2]) - alvo);
    if (diff < menorDistancia) {
      menorDistancia = diff;
      melhor = r;
    }
  }

  const rotulo = [dados.logradouro, dados.bairro, `${dados.localidade} - ${dados.uf}`]
    .filter(Boolean)
    .join(' · ');

  return cacheSet(key, [
    {
      ...melhor,
      label: `${rotulo} (CEP ${digits.slice(0, 5)}-${digits.slice(5)})`,
      cep: digits,
      aproximado: true,
    },
  ]);
}

/** Coordenada -> nome do lugar (para rotular o ponto escolhido). */
async function geoReverse(lat, lon) {
  const key = `r:${lat.toFixed(4)}:${lon.toFixed(4)}`;
  const cached = cacheGet(key);
  if (cached) return cached;

  const url = new URL(NOMINATIM + '/reverse');
  url.searchParams.set('lat', String(lat));
  url.searchParams.set('lon', String(lon));
  url.searchParams.set('format', 'jsonv2');
  url.searchParams.set('accept-language', 'pt-BR');
  url.searchParams.set('zoom', '16');

  try {
    const raw = await geoJson(url);
    const label = String(raw?.display_name || '').replace(/, Brasil$/, '');
    return cacheSet(key, label || null);
  } catch {
    return null;
  }
}

async function proxySignal(targetUrl, contentType, body, extraHeaders = {}) {
  const r = await fetch(targetUrl, {
    method: 'POST',
    headers: { ...COR_HEADERS, 'Content-Type': contentType, ...extraHeaders },
    body,
  });
  const text = await r.text();
  const headers = {
    'Content-Type': r.headers.get('content-type') || 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
  };
  const link = r.headers.get('link');
  if (link) headers.Link = link;
  return { status: r.status, headers, body: text };
}

/* ------------------------------------------------------------------ */
/*  Encerramento automatico (pagina fechada -> servico para)           */
/* ------------------------------------------------------------------ */

/*
 * O app portatil roda sem janela de console, entao nao existe um "X"
 * para fechar. A pagina avisa que esta viva a cada poucos segundos e
 * manda um adeus no pagehide. Quando nao sobra nenhuma pagina, o
 * processo termina sozinho.
 *
 * A carencia de 8 s existe porque trocar de index.html para mosaic.html
 * tambem dispara pagehide: a pagina nova chega antes do prazo e cancela.
 *
 * O limite de 120 s cobre o navegador em segundo plano, que estrangula
 * temporizadores para 1 por minuto.
 */

const AUTO_CLOSE = process.env.MOSAICO_AUTOCLOSE === '1';
const DEBUG = process.env.MOSAICO_DEBUG === '1';
const ALIVE_STALE_MS = 90 * 1000;
const EXIT_GRACE_MS = 8 * 1000;
const TOMBSTONE_MS = 60 * 1000;

const clients = new Map();
const deadClients = new Map();
const sessions = new Set();

let watchdogArmed = false;
let exitTimer = null;
let shuttingDown = false;

function clearExitTimer() {
  if (exitTimer) {
    clearTimeout(exitTimer);
    exitTimer = null;
  }
}

function scheduleExit(ms) {
  if (!AUTO_CLOSE || shuttingDown || exitTimer) return;
  exitTimer = setTimeout(() => {
    exitTimer = null;
    shutdown('a pagina foi fechada');
  }, ms);
}

function noteAlive(id) {
  // Um ping atrasado pode chegar depois do adeus da mesma pagina (o
  // navegador dispara visibilitychange e pagehide quase juntos ao sair).
  // Sem o tombstone, esse ping ressuscitaria um cliente que nunca mais
  // responde e o servico ficaria vivo para sempre.
  const mortoEm = deadClients.get(id);
  if (mortoEm && Date.now() - mortoEm < TOMBSTONE_MS) return;

  clients.set(id, Date.now());
  watchdogArmed = true;
  clearExitTimer();
  if (DEBUG) console.log(`[vida] ${id.slice(0, 8)} (${clients.size} aberta(s))`);
}

function noteBye(id) {
  clients.delete(id);
  deadClients.set(id, Date.now());
  if (deadClients.size > 200) deadClients.clear();
  if (DEBUG) console.log(`[adeus] ${id.slice(0, 8)} (${clients.size} aberta(s))`);
  if (watchdogArmed && clients.size === 0) scheduleExit(EXIT_GRACE_MS);
}

/** Guarda o sessionId para encerrar no COR caso a pagina morra sem avisar. */
function rememberSession(text) {
  try {
    const j = JSON.parse(text);
    const sid = j && (j.sessionId || j.session_id);
    if (typeof sid === 'string' && sid) sessions.add(sid);
  } catch {
    /* resposta sem JSON */
  }
}

async function stopAllSessions() {
  if (!sessions.size) return;
  const list = [...sessions];
  sessions.clear();
  const stop = Promise.allSettled(
    list.map((sid) =>
      proxySignal(`${COR_PLAYER}/session/stop/`, 'application/json', JSON.stringify({ sessionId: sid }))
    )
  );
  await Promise.race([stop, sleep(2500)]);
}

/* ------------------------------------------------------------------ */
/*  HTTP                                                               */
/* ------------------------------------------------------------------ */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

function sendJSON(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendText(res, status, text, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function serveStatic(res, pathname) {
  let rel = decodeURIComponent(pathname).replace(/^\/+/, '');
  if (rel === '' || rel === 'index.html') rel = 'index.html';
  if (rel === 'mosaic' || rel === 'mosaic/') rel = 'mosaic.html';

  const file = path.resolve(PUBLIC_DIR, rel);
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) {
    return sendText(res, 403, 'Forbidden');
  }

  let stat;
  try {
    stat = await fsp.stat(file);
  } catch {
    return sendText(res, 404, 'Not found');
  }
  if (!stat.isFile()) return sendText(res, 404, 'Not found');

  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': 'no-cache',
  });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;

  try {
    /* ---- cidades disponiveis ---- */
    if (req.method === 'GET' && p === '/api/providers') {
      return sendJSON(res, 200, {
        providers: publicProviders(),
        default: DEFAULT_PROVIDER,
      });
    }

    /* ---- lista de cameras ---- */
    if (req.method === 'GET' && p === '/api/cameras') {
      const providerId = url.searchParams.get('provider') || DEFAULT_PROVIDER;
      const force = url.searchParams.get('refresh') === '1';
      const data = await providerCameras(providerId, force);

      // O resto do app sempre falou "apiId"; mantemos o nome para nao
      // espalhar mudanca pelo seletor e pela configuracao.
      return sendJSON(
        res,
        200,
        data.map((c) => ({ apiId: c.id, nome: c.nome, lat: c.lat, lon: c.lon }))
      );
    }

    /* ---- como assistir esta camera (whep / hls / clip / snapshot) ---- */
    if (req.method === 'GET' && p === '/api/stream') {
      const providerId = url.searchParams.get('provider') || DEFAULT_PROVIDER;
      const id = (url.searchParams.get('id') || '').trim();
      if (!id) return sendJSON(res, 400, { error: 'id ausente' });
      return sendJSON(res, 200, await streamInfo(providerId, id));
    }

    /* ---- proxy de imagem (snapshot) ---- */
    if (req.method === 'GET' && p === '/api/snapshot') {
      const providerId = url.searchParams.get('provider') || DEFAULT_PROVIDER;
      const id = (url.searchParams.get('id') || '').trim();
      const frame = url.searchParams.get('frame') || '1';
      if (!id) return sendJSON(res, 400, { error: 'id ausente' });

      const { img, source } = await getSnapshot(providerId, id, frame);
      res.writeHead(200, {
        'Content-Type': img.type,
        'Content-Length': img.buf.length,
        'Cache-Control': `public, max-age=${Math.round(img.ttl / 1000)}`,
        // diagnostico: hit | revalidated | stale | miss
        'X-Snapshot': source,
      });
      return res.end(img.buf);
    }

    /* ---- clipe de video (MP4 regravado periodicamente) ---- */
    if (req.method === 'GET' && p === '/api/clip') {
      const providerId = url.searchParams.get('provider') || DEFAULT_PROVIDER;
      const id = (url.searchParams.get('id') || '').trim();
      if (!id) return sendJSON(res, 400, { error: 'id ausente' });

      return sendJSON(res, 200, await getClip(providerId, id));
    }

    /* ---- proxy de video HLS ---- */
    if (req.method === 'GET' && p === '/api/hls') {
      const providerId = url.searchParams.get('provider') || DEFAULT_PROVIDER;
      const id = (url.searchParams.get('id') || '').trim();
      const upstream = url.searchParams.get('u') || '';
      if (!id) return sendJSON(res, 400, { error: 'id ausente' });

      const out = await getHls(providerId, id, upstream);
      res.writeHead(200, {
        'Content-Type': out.type,
        'Content-Length': out.buf.length,
        // Playlist muda a cada segmento; segmento publicado nao muda.
        'Cache-Control': out.playlist ? 'no-store' : 'public, max-age=60',
      });
      return res.end(out.buf);
    }

    /* ---- geocodificacao ---- */
    if (req.method === 'GET' && p === '/api/geo/search') {
      const q = (url.searchParams.get('q') || '').trim();
      if (q.length < 3) return sendJSON(res, 400, { error: 'busca muito curta' });
      const cc = (url.searchParams.get('cc') || 'br').replace(/[^a-z]/gi, '').slice(0, 2);
      const results = await geoSearch(q.slice(0, 160), 6, cc);
      return sendJSON(res, 200, { results });
    }

    if (req.method === 'GET' && p === '/api/geo/cep') {
      const cep = (url.searchParams.get('cep') || '').replace(/\D+/g, '');
      if (cep.length !== 8) return sendJSON(res, 400, { error: 'CEP invalido' });
      const results = await geoCep(cep);
      return sendJSON(res, 200, { results });
    }

    if (req.method === 'GET' && p === '/api/geo/reverse') {
      const lat = Number(url.searchParams.get('lat'));
      const lon = Number(url.searchParams.get('lon'));
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
        return sendJSON(res, 400, { error: 'coordenada invalida' });
      }
      return sendJSON(res, 200, { label: await geoReverse(lat, lon) });
    }

    /* ---- configuracao ---- */
    if (p === '/api/config') {
      if (req.method === 'GET') return sendJSON(res, 200, await loadConfig());
      if (req.method === 'PUT' || req.method === 'POST') {
        const body = await readBody(req);
        const saved = await saveConfig(JSON.parse(body || '{}'));
        return sendJSON(res, 200, saved);
      }
      return sendJSON(res, 405, { error: 'metodo nao permitido' });
    }

    /* ---- sinalizacao WHEP ---- */
    if (req.method === 'POST') {
      const body = await readBody(req);

      /* ---- pagina viva / pagina fechada ---- */
      if (p === '/api/alive' || p === '/api/bye') {
        let id = 'anon';
        try {
          const j = JSON.parse(body || '{}');
          if (typeof j.id === 'string' && j.id) id = j.id.slice(0, 64);
        } catch {
          /* corpo vazio */
        }
        if (p === '/api/alive') noteAlive(id);
        else noteBye(id);
        return sendJSON(res, 200, { ok: true, clients: clients.size });
      }

      if (p.startsWith('/api/session/start/')) {
        const rest = decodeURIComponent(p.slice('/api/session/start/'.length));
        const parts = rest.split('/').filter(Boolean);
        const providerId = parts.length > 1 ? parts[0] : DEFAULT_PROVIDER;
        const id = parts.length > 1 ? parts[1] : parts[0];

        const provider = getProvider(providerId);
        if (!provider || provider.kind !== 'whep') {
          return sendJSON(res, 400, { error: 'esta cidade nao usa video WebRTC' });
        }
        if (!/^[A-Za-z0-9_-]+$/.test(id)) return sendJSON(res, 400, { error: 'id invalido' });

        const r = await proxySignal(
          `${COR_PLAYER}/session/start/${encodeURIComponent(id)}/`,
          'application/json',
          '{}'
        );
        rememberSession(r.body);
        return sendText(res, r.status, r.body, r.headers['Content-Type']);
      }

      if (p === '/api/whep') {
        const providerId = url.searchParams.get('provider') || DEFAULT_PROVIDER;
        const provider = getProvider(providerId);
        if (!provider || provider.kind !== 'whep') {
          return sendJSON(res, 400, { error: 'esta cidade nao usa video WebRTC' });
        }

        const sid = req.headers['x-camera-session'];
        if (typeof sid !== 'string' || !/^[A-Za-z0-9_-]+$/.test(sid)) {
          return sendJSON(res, 400, { error: 'sessao invalida' });
        }
        sessions.add(sid);
        const r = await proxySignal(`${COR_PLAYER}/whep/`, 'application/sdp', body, {
          'X-Camera-Session': sid,
        });
        res.writeHead(r.status, r.headers);
        return res.end(r.body);
      }

      if (p === '/api/heartbeat' || p === '/api/stop') {
        let payload;
        try {
          payload = JSON.parse(body || '{}');
        } catch {
          return sendJSON(res, 400, { error: 'json invalido' });
        }
        if (typeof payload.sessionId !== 'string' || !payload.sessionId) {
          return sendJSON(res, 400, { error: 'sessionId ausente' });
        }
        if (p === '/api/stop') sessions.delete(payload.sessionId);
        const target = p === '/api/heartbeat' ? '/session/heartbeat/' : '/session/stop/';
        const r = await proxySignal(`${COR_PLAYER}${target}`, 'application/json', JSON.stringify(payload));
        return sendText(res, r.status, r.body, r.headers['Content-Type']);
      }

      return sendJSON(res, 404, { error: 'rota nao encontrada' });
    }

    if (p === '/api/health') {
      const hit = cameraLists.get(DEFAULT_PROVIDER);
      return sendJSON(res, 200, {
        ok: true,
        cameras: hit ? hit.data.length : 0,
        ageSeconds: hit ? Math.round((Date.now() - hit.at) / 1000) : null,
        providers: publicProviders().length,
        autoClose: AUTO_CLOSE,
        clients: clients.size,
      });
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      return serveStatic(res, p);
    }

    return sendText(res, 405, 'Method not allowed');
  } catch (err) {
    const status = Number(err?.status) || 502;
    const cause = err?.cause
      ? ` | cause: ${err.cause.code || err.cause.message || err.cause}${
          err.cause.hostname ? ` host=${err.cause.hostname}` : ''
        }`
      : '';
    if (status >= 500) console.error('[erro]', (err?.message || err) + cause);
    return sendJSON(res, status, {
      error: String(err?.message || err),
      cause: cause.trim() || undefined,
    });
  }
});

/* ------------------------------------------------------------------ */
/*  Subida                                                             */
/* ------------------------------------------------------------------ */

const basePort = Number(process.env.PORT || 8787);
const baseUrl = `http://127.0.0.1:${basePort}/`;

/** Ja existe um Mosaico rodando nesta porta? Entao so abre a janela. */
async function runningInstance(url) {
  try {
    const r = await fetch(url + 'api/health', { signal: AbortSignal.timeout(700) });
    if (!r.ok) return false;
    const j = await r.json();
    return Boolean(j && j.ok === true);
  } catch {
    return false;
  }
}

/*
 * Chrome e Edge primeiro: sao os unicos no Windows que decodificam o
 * H.265 do COR. Abrir no navegador padrao poderia cair no Firefox, que
 * mostra a pagina mas nao toca video nenhum.
 */
function openBrowser(url) {
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const local = process.env.LOCALAPPDATA || '';
    const candidates = [
      path.join(pf, 'Google\\Chrome\\Application\\chrome.exe'),
      path.join(pf86, 'Google\\Chrome\\Application\\chrome.exe'),
      path.join(local, 'Google\\Chrome\\Application\\chrome.exe'),
      path.join(pf86, 'Microsoft\\Edge\\Application\\msedge.exe'),
      path.join(pf, 'Microsoft\\Edge\\Application\\msedge.exe'),
    ];
    const found = candidates.find((f) => f && fs.existsSync(f));
    if (found) {
      execFile(found, [url], { detached: true, stdio: 'ignore' }, () => {});
      return path.basename(found);
    }
    exec(`start "" "${url}"`);
    return 'navegador padrao';
  }
  if (process.platform === 'darwin') {
    exec(`open "${url}"`);
    return 'Safari';
  }
  exec(`xdg-open "${url}"`);
  return 'navegador padrao';
}

/* Arquivo com o PID: e o que o "Parar Mosaico.vbs" usa para matar o
 * processo certo, sem taskkill por nome (que acertaria qualquer node). */
const PID_FILES = [path.join(ROOT, '.mosaico.pid'), path.join(os.tmpdir(), 'mosaico-cor.pid')];

async function writePid() {
  for (const file of PID_FILES) {
    try {
      await fsp.writeFile(file, String(process.pid), 'utf8');
      return file;
    } catch {
      /* pasta somente leitura: tenta a proxima */
    }
  }
  return null;
}

async function removePid() {
  for (const file of PID_FILES) {
    try {
      const txt = await fsp.readFile(file, 'utf8');
      if (Number(txt) === process.pid) await fsp.unlink(file);
    } catch {
      /* nao existe */
    }
  }
}

if (await runningInstance(baseUrl)) {
  if (!process.env.NO_OPEN) openBrowser(baseUrl);
  process.exit(0);
}

async function listenFrom(startPort, tries = 12) {
  for (let i = 0; i < tries; i++) {
    const port = startPort + i;
    try {
      await new Promise((resolve, reject) => {
        const onError = (e) => {
          server.off('listening', onListening);
          reject(e);
        };
        const onListening = () => {
          server.off('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, '127.0.0.1');
      });
      return port;
    } catch (e) {
      if (e.code !== 'EADDRINUSE') throw e;
    }
  }
  throw new Error('Nenhuma porta livre entre ' + startPort + ' e ' + (startPort + tries - 1));
}

const port = await listenFrom(basePort);
const url = `http://127.0.0.1:${port}/`;

process.title = AUTO_CLOSE ? 'Mosaico COR' : 'Mosaico COR - feche esta janela para parar';
console.log('');
console.log('  Mosaico Vistas');
console.log('  ' + url);
console.log(
  AUTO_CLOSE
    ? '  Fecha sozinho quando a pagina for fechada.'
    : '  Feche esta janela (ou Ctrl+C) para parar.'
);
console.log('');

await writePid();

if (!process.env.NO_OPEN) {
  const used = openBrowser(url);
  if (AUTO_CLOSE) console.log(`  Abrindo no ${used}...`);
}

/* Rede de seguranca: se nada abriu a pagina em 3 min, nao faz sentido
 * deixar um processo invisivel rodando para sempre. */
if (AUTO_CLOSE) {
  setTimeout(() => {
    if (!watchdogArmed) shutdown('nenhuma pagina abriu');
  }, 180 * 1000);
}

const watchdog = setInterval(() => {
  if (!AUTO_CLOSE || !watchdogArmed || shuttingDown) return;
  const now = Date.now();
  for (const [id, seen] of clients) {
    if (now - seen > ALIVE_STALE_MS) clients.delete(id);
  }
  for (const [id, when] of deadClients) {
    if (now - when > TOMBSTONE_MS) deadClients.delete(id);
  }
  if (clients.size === 0) scheduleExit(EXIT_GRACE_MS);
}, 10 * 1000);
watchdog.unref();

async function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;

  clearInterval(watchdog);
  clearExitTimer();

  console.log(reason ? `\nEncerrando (${reason})...` : '\nEncerrando...');

  // Devolve as sessoes ao COR: sem isso elas ficam presas ate expirarem
  // e atrapalham a proxima abertura da mesma camera (HTTP 429).
  await stopAllSessions();
  await removePid();

  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on('SIGINT', () => shutdown('Ctrl+C'));
process.on('SIGTERM', () => shutdown('sinal'));
