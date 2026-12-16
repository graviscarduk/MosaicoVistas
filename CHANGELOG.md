# Changelog

Todas as mudanças relevantes deste projeto são registradas aqui.

O formato segue [Keep a Changelog](https://keepachangelog.com/pt-BR/1.1.0/) e o
projeto usa [Versionamento Semântico](https://semver.org/lang/pt-BR/).

## [1.2.0] - 2026-12-16

### Adicionado

- **Niterói (Nittrans)** em **vídeo**: 38 câmeras lidas da camada ArcGIS
  pública da prefeitura, com o clipe `last_video.mp4` (H.264, sem áudio, ~60 s)
  regravado a cada ~1 min e a foto `last_frame.jpg` como reserva. O servidor
  consulta o `Last-Modified` do clipe com um `HEAD` barato e o tile só baixa de
  novo quando o arquivo muda; o vídeo em si vai direto da fonte para o
  navegador.
- **Salvador (Transalvador)** no seletor de cidade, com as oito câmeras do
  portal "Veja ao Vivo". O vídeo do portal fica atrás de uma sessão com
  Cloudflare Turnstile (que exige interação no navegador), então o mosaico usa a
  miniatura pública de cada câmera, atualizada a cada 30 s — o mesmo intervalo
  que a fonte declara em `Cache-Control`.
- **Via Dutra e Rio-Santos (CCR RioSP)** em **vídeo HLS (H.264, 480p)**, com as
  dez câmeras publicadas pela concessionária, incluindo km, cidade mais próxima
  e coordenadas. O stream é tocado direto pelo navegador (o CloudFront libera
  CORS e não exige `Referer`), sem passar pelo servidor local.
- **Califórnia**: quatro distritos novos da Caltrans — Sacramento (D3), São
  Francisco (D4), San Diego (D11) e Orange County (D12) —, todos em **vídeo HLS**
  com foto de reserva, no mesmo formato de Los Angeles. Com o D7, o app cobre
  cinco distritos.
- **Londres (TfL)**: cerca de 830 câmeras do programa JamCams, em foto com
  `ETag`. A TfL publica uma imagem nova a cada ~3 minutos.

### Alterado

- `caltrans-d7.mjs` virou a fábrica `caltrans.mjs`: cada distrito é uma entrada
  própria no seletor, com centro e raio adequados à região.
- Nomes de câmeras preservam siglas de 2 a 4 letras (`KM 230 - São Paulo, SP` em
  vez de `Km 230 - São Paulo, Sp`).
- Salvador abre com raio de 15 km, suficiente para as oito câmeras; a Via Dutra
  abre na Grande São Paulo (raio de 25 km) e pode ser ampliada até 320 km para
  cobrir todo o corredor Rio–São Paulo.

### Removido

- **Rio de Janeiro (COR)** saiu do seletor de cidade: em dezembro de 2026 o
  painel passou a exigir login (home redireciona para `/login/`; lista, sessão de
  player e WHEP respondem 403 mesmo com `Origin`/`Referer`) e não há fonte
  pública autorizada. O módulo `app/providers/cor-rio.mjs` fica guardado para
  quando o acesso voltar.
- A cidade padrão passou a ser a **Via Dutra (CCR RioSP)**. Uma configuração
  antiga que apontava para o Rio abre inteira na cidade padrão, sem misturar
  centro, raio e câmeras do Rio.

### Corrigido

- Quando uma fonte fecha o acesso, a mensagem do servidor agora aparece no
  seletor e nos tiles do mosaico, em vez do texto genérico "Não foi possível
  carregar a lista" (foi o caso do COR antes de sair do seletor). O mosaico
  também deixa de tentar negociar vídeo quando a lista nem carregou.

### Observado

- O painel `appnittrans.niteroi.rj.gov.br` exige reCAPTCHA e login; o app não
  contorna a proteção — usa apenas a camada ArcGIS pública e os arquivos de
  mídia públicos (`:8888`), os mesmos exibidos pelo Gêmeo Digital de Niterói.
- A Transalvador não publica as coordenadas das câmeras na API; a posição de
  cada ponto foi levantada uma vez a partir dos cruzamentos citados pela fonte
  (OpenStreetMap/Overpass) e fica fixa no provider.
- A CCR RioSP entrega as coordenadas nos próprios fragmentos de conteúdo da
  página, então não há tabela fixa: a lista é relida a cada 10 minutos.
- A TfL também publica um clipe `.mp4` curto por câmera, mas ele não é
  transmissão contínua; por isso Londres entra como foto.
- As demais concessões da Motiva (ViaOeste, AutoBAn, SPVias, ViaSul, MSVia) não
  têm página pública de câmeras — só a RioSP.
- O COR-Rio fechou o acesso público em dezembro de 2026. O site independente
  RioCameras também perdeu o acesso (o proxy dele responde 502) e o CamerasRJ
  suspendeu as transmissões em 20/10/2026, a pedido da Prefeitura. Sem uma fonte
  pública autorizada, o Rio fica no app apenas com o aviso.

## [1.1.0] - 2026-11-13

### Adicionado

- Seletor de cidade no app: Rio de Janeiro, São Paulo, Madrid e Los Angeles. O
  seletor mostra só a cidade e a fonte; o modo (vídeo/foto) aparece no rótulo de
  cada câmera no mosaico.
- Camadas de provedores (`app/providers/`) com lista e modo de exibição por cidade.
- **Los Angeles em vídeo**: HLS (H.264) por câmera, com foto de reserva quando o
  stream está fora do ar. O servidor faz o proxy da playlist e dos segmentos,
  incluindo o `Referer` exigido pela Caltrans.
- Modo foto no mosaico, com atualização automática e sequência de quadros quando
  a fonte publica várias imagens (CET-SP).
- Busca por endereço ajustada ao país da cidade (CEP só no Brasil).
- Atribuição e link da fonte visíveis no seletor e no mosaico.

### Alterado

- O mosaico agora reaproveita tiles de vídeo (WebRTC ou HLS) **ou** de imagem sem
  reiniciar os que já estão na tela.
- O teste de câmeras do seletor reconhece os modos vídeo, HLS e foto.
- Madrid: a foto passou a ser conferida a cada ~25 s (antes carregava uma única
  vez). A fonte troca a imagem em intervalos que variam de dezenas de segundos a
  alguns minutos; o servidor só baixa a foto de novo quando ela muda
  (`HEAD` + `ETag`).
- Los Angeles: a foto de reserva é atualizada a cada 30 s, também revalidando
  por `ETag` antes de baixar.
- `config.json` guarda a cidade escolhida (`provider`); configurações antigas
  continuam funcionando e assumem o Rio de Janeiro.
- Mosaico com visual renovado: tiles arredondados e espaçados, barra superior
  translúcida, escolha de layout em destaque e estados vazio/erro mais discretos
  (o texto do tile vazio aparece ao passar o mouse).

### Observado

- Rio de Janeiro e Los Angeles têm vídeo público acessível sem cadastro. Em Los
  Angeles o stream varia por câmera (~metade no ar em cada momento), por isso a
  cidade mistura vídeo e foto. São Paulo e Madrid publicam apenas fotos.

## [1.0.0] - 2026-11-08

### Adicionado

- Primeira versão pública do **Mosaico Vistas**.
- Seleção de câmeras por mapa, com busca por região.
- Grade de mosaico com as câmeras escolhidas.
- Player WHEP com suporte a H.265/HEVC no Chrome e no Edge.
- Proxy local das transmissões, sem abrir portas no firewall.
- Persistência da configuração entre sessões.
- Pacote portátil para Windows com `node.exe` embutido.
- Build automatizado e publicação de release via GitHub Actions.
