/**
 * Provider: Niteroi (Nittrans).
 *
 * O painel `appnittrans.niteroi.rj.gov.br` pede reCAPTCHA/login, entao nao e
 * usado. A prefeitura mantem duas fontes publicas, sem sessao e sem chave:
 *
 *  - a camada ArcGIS `NITTRANS_P_CAMERAS` lista as cameras com codigo, nome e
 *    coordenadas;
 *  - o servidor de midia em `:8888` publica, para cada codigo, a foto
 *    `last_frame.jpg` e o clipe `last_video.mp4` (H.264, sem audio, cerca de
 *    60 s, regravado a cada ~1 minuto — o mesmo arquivo usado no Gemeo Digital
 *    de Niteroi).
 *
 * O mosaico toca o clipe em video; o servidor so consulta o `Last-Modified`
 * com um HEAD barato e o tile troca de arquivo quando sai um clipe novo. Se
 * uma camera nao tiver video, o tile cai para a foto.
 */

const API_URL =
  'https://services8.arcgis.com/TpaOLI1HCh5AcRQB/arcgis/rest/services/' +
  'NITTRANS_P_CAMERAS/FeatureServer/0/query' +
  '?where=1%3D1&outFields=*&returnGeometry=false&f=json';

const MEDIA_BASE = 'https://appnittrans.niteroi.rj.gov.br:8888';

const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36',
  Accept: 'application/json',
};

const TTL_MS = 10 * 60 * 1000; // a lista muda pouco
let cache = { at: 0, data: null };

/** O ArcGIS mistura ponto e virgula decimal ("-22,91936699"). */
function parseCoord(value) {
  const n = Number(String(value ?? '').trim().replace(',', '.'));
  return Number.isFinite(n) ? n : NaN;
}

function normalize(raw) {
  const features = Array.isArray(raw?.features) ? raw.features : [];
  const out = [];
  const seen = new Set();

  for (const f of features) {
    const a = f?.attributes;
    if (!a || typeof a !== 'object') continue;

    const id = String(a.camera_code ?? '').trim();
    if (!/^[A-Za-z0-9_-]{1,16}$/.test(id) || seen.has(id)) continue;

    const lat = parseCoord(a.latitude);
    const lon = parseCoord(a.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;

    const nome = String(a.camera_name ?? '')
      .replace(/\s+/g, ' ')
      .trim();
    seen.add(id);
    out.push({ id, nome: (nome || id).slice(0, 160), lat, lon });
  }
  return out;
}

async function hasFrame(id) {
  try {
    const r = await fetch(`${MEDIA_BASE}/${id}/last_frame.jpg`, {
      method: 'HEAD',
      headers: { 'User-Agent': HEADERS['User-Agent'] },
      signal: AbortSignal.timeout(10000),
      cache: 'no-store',
    });
    return r.ok;
  } catch {
    return false;
  }
}

/** Um HEAD por camera, aos poucos, para nao listar camera sem midia nenhuma. */
async function filterWithMedia(cameras) {
  const queue = [...cameras];
  const ok = [];
  const worker = async () => {
    while (queue.length) {
      const cam = queue.shift();
      if (await hasFrame(cam.id)) ok.push(cam);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(6, cameras.length) }, () => worker())
  );
  return ok;
}

export default {
  id: 'nittrans',
  label: 'Niterói (Nittrans)',
  attribution: 'Imagens: Nittrans / Prefeitura de Niterói',
  creditUrl: 'https://nittrans.niteroi.rj.gov.br/',
  kind: 'clip',
  countryCode: 'br',
  defaultCenter: { lat: -22.8961, lon: -43.1234, label: 'Niterói (Centro)' },
  defaultZoom: 13,
  defaultRadiusKm: 5,
  maxRadiusKm: 15,

  async listCameras(force = false) {
    const fresh = cache.data && Date.now() - cache.at < TTL_MS;
    if (fresh && !force) return cache.data;

    const r = await fetch(API_URL, { headers: HEADERS, cache: 'no-store' });
    if (!r.ok) throw new Error(`ArcGIS da Nittrans respondeu HTTP ${r.status}`);

    const all = normalize(await r.json());
    const data = await filterWithMedia(all);

    if (!data.length) {
      if (cache.data) return cache.data;
      throw new Error('Nao foi possivel obter a lista de cameras da Nittrans');
    }
    data.sort((a, b) => a.id.localeCompare(b.id));
    cache = { at: Date.now(), data };
    return data;
  },

  async stream(camera) {
    if (!camera?.id) throw new Error('Camera sem codigo');
    const base = `${MEDIA_BASE}/${encodeURIComponent(camera.id)}`;
    return {
      kind: 'clip',
      url: `${base}/last_video.mp4`,
      posterUrl: `${base}/last_frame.jpg`,
      refreshMs: 60000, // um clipe/foto novo por minuto
      pollMs: 10000,
    };
  },
};
