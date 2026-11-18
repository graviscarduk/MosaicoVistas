/**
 * Provider: Via Dutra / Rio-Santos (CCR RioSP).
 *
 * A pagina "Cameras ao vivo" da RioSP publica, para cada camera, um HLS
 * (H.264, 480p, CMAF) hospedado no CloudFront, alem do km, da cidade mais
 * proxima e das coordenadas. O CloudFront libera CORS e nao exige Referer,
 * entao o proprio navegador toca o video direto — sem passar pelo servidor
 * local e sem sobrecarregar a fonte.
 *
 * As URLs e a lista saem dos "content fragments" do AEM embutidos no HTML.
 * Relemos a pagina de tempos em tempos porque os caminhos do CloudFront
 * podem mudar.
 */

const PAGE_URL = 'https://rodovias.motiva.com.br/riosp/cameras-ao-vivo/';

const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml',
};

const TTL_MS = 10 * 60 * 1000;
let cache = { at: 0, data: null };

/** Le `data-elementValue` do fragmento de conteudo com este nome. */
function elementValue(block, name) {
  const re = new RegExp(
    'cmp-contentfragment__element--' + name + '"([^>]*)>',
    'i'
  );
  const tag = block.match(re);
  if (!tag) return '';
  const value = tag[1].match(/data-elementValue="([^"]*)"/i);
  return value ? value[1].trim() : '';
}

function parseCoord(text) {
  const m = String(text || '').match(/(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/);
  if (!m) return null;
  const lat = Number(m[1]);
  const lon = Number(m[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { lat, lon };
}

function normalize(html) {
  const out = [];
  const seen = new Set();
  const re = /<article class="cmp-contentfragment cmp-contentfragment--camera[\s\S]*?<\/article>/gi;
  let m;

  while ((m = re.exec(html))) {
    const block = m[0];
    const model = (block.match(/cmp-contentfragment--(br[0-9a-z]+)"/i) || [])[1];
    if (!model || seen.has(model)) continue;

    // `active` sem valor significa true; so a string "false" desliga.
    if (elementValue(block, 'active').toLowerCase() === 'false') continue;

    const videoUrl = elementValue(block, 'streamUrl');
    const coord = parseCoord(elementValue(block, 'coordinates'));
    if (!/^https:\/\//i.test(videoUrl) || !coord) continue;

    const km = elementValue(block, 'kilometerDescription');
    const city = elementValue(block, 'nearestCity');
    const nome = elementValue(block, 'name') || [km, city].filter(Boolean).join(' · ');

    seen.add(model);
    out.push({
      id: model,
      nome: String(nome || model).slice(0, 160),
      lat: coord.lat,
      lon: coord.lon,
      videoUrl,
    });
  }
  return out;
}

export default {
  id: 'ccr-riosp',
  label: 'Via Dutra (CCR RioSP)',
  attribution: 'Imagens: CCR RioSP (Via Dutra e Rio-Santos)',
  creditUrl: 'https://rodovias.motiva.com.br/riosp/cameras-ao-vivo/',
  kind: 'hls',
  countryCode: 'br',
  // Recorte inicial na Grande Sao Paulo (km 202 a 230); o raio pode ser
  // ampliado ate cobrir todo o corredor Rio-Sao Paulo.
  defaultCenter: { lat: -23.51721, lon: -46.58033, label: 'São Paulo (Marginal Tietê)' },
  defaultZoom: 10,
  defaultRadiusKm: 25,
  maxRadiusKm: 320,

  async listCameras(force = false) {
    const fresh = cache.data && Date.now() - cache.at < TTL_MS;
    if (fresh && !force) return cache.data;

    const r = await fetch(PAGE_URL, { headers: HEADERS, cache: 'no-store' });
    if (!r.ok) throw new Error(`CCR RioSP respondeu HTTP ${r.status}`);
    const data = normalize(await r.text());

    if (!data.length) {
      if (cache.data) return cache.data;
      throw new Error('Nao foi possivel ler a lista de cameras da CCR RioSP');
    }
    cache = { at: Date.now(), data };
    return data;
  },

  async stream(camera) {
    if (!camera?.videoUrl) throw new Error('Camera sem video');
    // O CloudFront aceita CORS e nao pede Referer: toca direto no navegador.
    return { kind: 'hls', url: camera.videoUrl };
  },
};
