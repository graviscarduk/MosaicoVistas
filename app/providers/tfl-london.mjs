/**
 * Provider: Londres (Transport for London / JamCams).
 *
 * A TfL publica ~900 cameras de trafego em JSON aberto, sem chave: cada uma
 * traz nome, coordenadas e a URL de uma foto JPEG no S3, atualizada a cada
 * ~3 minutos. O mesmo objeto tambem aponta um clipe .mp4 curto, mas ele nao e
 * transmissao continua — o mosaico usa a foto, como em Madrid.
 *
 * A foto responde `ETag` e `Last-Modified`, entao o servidor so baixa de novo
 * quando ela muda.
 */

const API_URL = 'https://api.tfl.gov.uk/Place/Type/JamCam';

const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36',
  Accept: 'application/json',
};

const TTL_MS = 10 * 60 * 1000; // a lista de cameras muda pouco
let cache = { at: 0, data: null };

function property(place, key) {
  const list = place?.additionalProperties;
  if (!Array.isArray(list)) return '';
  const found = list.find((p) => p && p.key === key);
  return found ? String(found.value ?? '') : '';
}

function normalize(raw) {
  const out = [];
  const seen = new Set();

  for (const place of raw) {
    if (!place || typeof place !== 'object') continue;
    if (property(place, 'available') === 'false') continue;

    const imageUrl = property(place, 'imageUrl');
    const lat = Number(place.lat);
    const lon = Number(place.lon);
    if (!/^https:\/\//i.test(imageUrl)) continue;
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;

    // "JamCams_00002.00865" -> "00002.00865" (curto e estavel)
    const id = String(place.id || '').replace(/^JamCams_/i, '').trim().slice(0, 60);
    if (!id || seen.has(id)) continue;
    seen.add(id);

    out.push({
      id,
      nome: String(place.commonName || id).slice(0, 160),
      lat,
      lon,
      imageUrl,
    });
  }
  return out;
}

export default {
  id: 'london',
  label: 'Londres (TfL)',
  attribution: 'Imagens: Transport for London (TfL)',
  creditUrl: 'https://tfl.gov.uk/traffic/status/',
  kind: 'snapshot',
  countryCode: 'gb',
  defaultCenter: { lat: 51.5074, lon: -0.1278, label: 'Londres' },
  defaultZoom: 11,
  defaultRadiusKm: 2,
  maxRadiusKm: 30,

  async listCameras(force = false) {
    const fresh = cache.data && Date.now() - cache.at < TTL_MS;
    if (fresh && !force) return cache.data;

    const r = await fetch(API_URL, { headers: HEADERS, cache: 'no-store' });
    if (!r.ok) throw new Error(`TfL respondeu HTTP ${r.status}`);
    const raw = await r.json();
    const data = normalize(Array.isArray(raw) ? raw : []);

    if (!data.length) {
      if (cache.data) return cache.data;
      throw new Error('Nao foi possivel obter a lista de cameras da TfL');
    }
    cache = { at: Date.now(), data };
    return data;
  },

  async stream(camera) {
    if (!camera?.imageUrl) throw new Error('Camera sem imagem');

    return {
      kind: 'snapshot',
      refreshMs: 60000, // a TfL publica uma foto nova a cada ~3 min
      frames: 1,
      revalidate: true, // a foto manda ETag/Last-Modified
      url: camera.imageUrl,
    };
  },
};
