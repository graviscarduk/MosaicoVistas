/** Registro dos providers de cameras. */

import { caltransProviders } from './caltrans.mjs';
import cetSp from './cet-sp.mjs';
import madrid from './madrid.mjs';
import salvador from './transalvador-salvador.mjs';
import nittrans from './nittrans-niteroi.mjs';
import ccrRioSp from './ccr-riosp.mjs';
import london from './tfl-london.mjs';

// O Rio de Janeiro (COR) esta fora do seletor desde dezembro de 2026: o painel
// passou a exigir login e nao ha fonte publica autorizada. O modulo
// `cor-rio.mjs` fica guardado (e o servidor ainda usa COR_HEADERS/COR_PLAYER
// no proxy WHEP); basta reimportar aqui quando o acesso voltar.
const ALL = [
  ccrRioSp,
  cetSp,
  salvador,
  nittrans,
  madrid,
  london,
  ...caltransProviders,
];

export const PROVIDERS = new Map(ALL.map((p) => [p.id, p]));
export const DEFAULT_PROVIDER = 'ccr-riosp';

export function getProvider(id) {
  return PROVIDERS.get(String(id || '')) || null;
}

/** Dados que o navegador precisa para montar o seletor de cidade. */
export function publicProviders() {
  return ALL.map((p) => ({
    id: p.id,
    label: p.label,
    attribution: p.attribution,
    creditUrl: p.creditUrl || null,
    kind: p.kind,
    countryCode: p.countryCode || 'br',
    defaultCenter: p.defaultCenter,
    defaultZoom: p.defaultZoom || 14,
    defaultRadiusKm: p.defaultRadiusKm,
    maxRadiusKm: p.maxRadiusKm || 3,
  }));
}
