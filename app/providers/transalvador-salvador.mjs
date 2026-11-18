/**
 * Provider: Salvador (Transalvador).
 *
 * O portal "Veja ao Vivo" da Transalvador publica oito cameras de trafego.
 * O video (HLS) fica atras de uma sessao com Cloudflare Turnstile, que exige
 * interacao no navegador e nao deve ser contornada. A miniatura de cada
 * camera, porem, e publica e se atualiza a cada ~30 s (a fonte responde
 * `Cache-Control: public, max-age=30`), entao o mosaico usa a foto.
 *
 * A lista em /api/publico/cameras NAO traz coordenadas: a tabela abaixo foi
 * geocodificada uma vez a partir dos cruzamentos citados pela Transalvador
 * (OpenStreetMap/Overpass) e fica fixa aqui.
 */

const LIST_URL = 'https://cameras-transalvador.salvador.ba.gov.br/api/publico/cameras';

const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36',
  Accept: 'application/json, text/plain, */*',
};

const TTL_MS = 60 * 1000; // a lista muda pouco; 1 min reflete pausas rapidamente
let cache = { at: 0, data: null };

// identificador da fonte -> coordenada do ponto monitorado
const COORDS = {
  // Av. Presidente Castelo Branco, junto a ligacao com a Av. Mario Leal Ferreira
  av_castelo_branco_x_viaduto_eng: { lat: -12.97796, lon: -38.50129 },
  // Av. Luis Viana Filho (Paralela) x marginal da Av. Luis Eduardo Magalhaes
  av_luis_viana_x_marg_luis_eduardo: { lat: -12.97288, lon: -38.44746 },
  // Estacao Bonoco do metro, Av. Mario Leal Ferreira
  estacao_bonoco: { lat: -12.98387, lon: -38.48379 },
  // Av. Orlando Gomes, entrada da Rua da Gratidao (Piata)
  orlando_gomes_ent_r_gratidao: { lat: -12.93717, lon: -38.38539 },
  // Praca Joao Mangabeira (Barris)
  pr_j_mangabeira: { lat: -12.98937, lon: -38.51165 },
  // Av. Jorge Amado x Av. Octavio Mangabeira, junto a quadra de tenis (Boca do Rio)
  qd_tenis_boca_do_rio: { lat: -12.9748, lon: -38.41851 },
  // Rua Pernambuco x Av. Manoel Dias da Silva (Pituba)
  rua_pernambuco_x_av_manuel_dias: { lat: -13.00517, lon: -38.45768 },
  // Viaduto Eliana Kertesz, Av. Paralela
  viad_eliana_kertesz_av_paralela: { lat: -12.97629, lon: -38.46428 },
};

function absolute(pathname) {
  try {
    return new URL(pathname, LIST_URL).href;
  } catch {
    return null;
  }
}

function normalize(raw) {
  const out = [];
  const seen = new Set();
  for (const c of raw) {
    if (!c || typeof c !== 'object') continue;

    const id = String(c.identificador ?? '').trim().slice(0, 80);
    if (!id || seen.has(id)) continue;
    if (String(c.situacao || '').toLowerCase() === 'pausado') continue;

    const imageUrl = absolute(String(c.miniatura_url || ''));
    if (!imageUrl) continue;

    const coord = COORDS[id] || null;
    seen.add(id);
    out.push({
      id,
      nome: String(c.nome || id).slice(0, 160),
      lat: coord ? coord.lat : null,
      lon: coord ? coord.lon : null,
      imageUrl,
    });
  }
  return out;
}

export default {
  id: 'salvador',
  label: 'Salvador (Transalvador)',
  attribution: 'Imagens: Transalvador — Prefeitura de Salvador',
  creditUrl: 'https://transalvador.salvador.ba.gov.br/',
  kind: 'snapshot',
  countryCode: 'br',
  defaultCenter: { lat: -12.9777, lon: -38.5016, label: 'Salvador' },
  defaultZoom: 12,
  defaultRadiusKm: 15,
  maxRadiusKm: 30,

  async listCameras(force = false) {
    const fresh = cache.data && Date.now() - cache.at < TTL_MS;
    if (fresh && !force) return cache.data;

    const r = await fetch(LIST_URL, { headers: HEADERS, cache: 'no-store' });
    if (!r.ok) throw new Error(`Transalvador respondeu HTTP ${r.status}`);
    const raw = await r.json();
    const data = normalize(Array.isArray(raw) ? raw : []);

    if (!data.length) {
      if (cache.data) return cache.data;
      throw new Error('Nao foi possivel obter a lista de cameras da Transalvador');
    }
    cache = { at: Date.now(), data };
    return data;
  },

  async stream(camera) {
    if (!camera?.imageUrl) throw new Error('Camera sem imagem');

    return {
      kind: 'snapshot',
      refreshMs: 30000, // a fonte publica com Cache-Control max-age=30
      frames: 1,
      // A miniatura nao manda ETag e recusa HEAD: cada 30 s baixamos de novo.
      revalidate: false,
      url: camera.imageUrl,
    };
  },
};
