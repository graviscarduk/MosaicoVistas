# Homologação

Esta pasta é a **versão de homologação** do Mosaico Vistas: é aqui que as
mudanças são desenvolvidas e testadas antes de chegarem à versão estável.

## Divisão das pastas

```
D:\Meus Documentos\Projeto Padrão\
├── Mosaico Vistas\              versão estável (branch main)
└── Mosaico Vistas - Homolog\    versão de testes (branch homolog)
```

As duas pastas são **worktrees do mesmo repositório Git**. Compartilham o
histórico, mas cada uma tem a sua branch e o seu `app/config.json` — mexer
em uma não afeta a outra.

## Portas

| Versão | Endereço |
|---|---|
| Estável | `http://127.0.0.1:8787/` |
| Homologação | `http://127.0.0.1:8788/` |

Assim dá para abrir as duas ao mesmo tempo e comparar lado a lado.

## Como rodar a homologação

Duplo clique em **`Mosaico Vistas (Homolog).vbs`**.

- Usa o `node.exe` da pasta, se existir (pacote portátil).
- Caso contrário, usa o Node.js instalado no Windows (`C:\Program Files\nodejs`).
- Para encerrar: **`Parar Mosaico.vbs`** desta mesma pasta.

## Fluxo de trabalho

1. Desenvolver e testar aqui (`branch homolog`).
2. `git add` + `git commit` na branch `homolog`.
3. Quando aprovado, mesclar em `main`:
   ```
   git -C "D:\Meus Documentos\Projeto Padrão\Mosaico Vistas" merge homolog
   ```
4. Gerar release apenas a partir de `main` (tag `v*`).

## Em teste nesta rodada

- Seletor de cidade (Via Dutra, São Paulo, Madrid, Londres, Salvador, Niterói e
  cinco distritos da Califórnia). A **Via Dutra é a cidade padrão** do app.
- Camada `app/providers/`: cada cidade informa lista e modo de exibição.
- Mosaico com tiles de vídeo (HLS e clipe MP4) **e** de foto (com atualização automática).
- Califórnia: vídeo H.264 por câmera em Sacramento, São Francisco, Los Angeles,
  San Diego e Orange County, com foto de reserva quando o stream cai.
- Madrid: foto conferida a cada ~25 s; o servidor só baixa de novo quando muda.
- **Londres (TfL)**: cerca de 830 câmeras em foto, conferida a cada ~1 min (a
  fonte publica uma imagem nova a cada ~3 min).
- **Salvador (Transalvador)**: oito câmeras em foto, com miniatura atualizada a
  cada 30 s. O vídeo do portal exige sessão com Cloudflare Turnstile, por isso
  não é usado.
- **Via Dutra / Rio-Santos (CCR RioSP)**: dez câmeras em vídeo HLS (H.264, 480p),
  tocadas direto no navegador — o CloudFront libera CORS e não pede `Referer`.
- **Niterói (Nittrans)**: 38 câmeras em vídeo, com clipe MP4 de ~60 s renovado a
  cada ~1 min (a fonte regrava o mesmo arquivo). O servidor confere o
  `Last-Modified` com `HEAD` e o tile só baixa de novo quando o clipe muda; a
  foto pública cobre câmera sem vídeo. O painel da Nittrans tem reCAPTCHA e não
  é acessado — só a camada ArcGIS e a mídia pública (`:8888`).
- Nomes de câmeras preservam siglas (`KM 230 - São Paulo, SP`).
- Busca por endereço por país e atribuição visível da fonte.
- **Rio de Janeiro fora do seletor**: o COR passou a exigir login em dezembro de
  2026 e não há fonte pública autorizada. O módulo `cor-rio.mjs` fica guardado;
  configurações antigas que apontavam para o Rio abrem na cidade padrão.

Como testar:

1. Abra `http://127.0.0.1:8788/`.
2. Troque a cidade no seletor e confira a lista e o raio.
3. Selecione câmeras e abra o mosaico.
4. Em São Paulo, a foto troca de quadro a cada ~1,5 s. Em Madrid, o app confere
   a foto a cada ~25 s e a troca quando a fonte publica uma nova. Na Califórnia,
   o tile mostra `vídeo` quando o stream está no ar e `foto` quando caiu (a foto
   é conferida a cada 30 s).
5. Em Londres, o tile mostra `foto · 1 min`; a imagem só é baixada de novo quando
   a TfL publica outra.
6. Em Salvador, o tile mostra `foto · 30 s` e a imagem se renova a cada meio
   minuto. Em Salvador o raio padrão é 15 km (as oito câmeras aparecem no raio).
7. Na Via Dutra, o mosaico abre na Grande São Paulo (raio de 25 km, câmeras dos
   km 210, 225 e 230). Para ver o corredor inteiro, aumente o raio até 320 km.
8. Em Niterói, o tile mostra `vídeo` e toca o clipe de ~60 s; ao terminar, ele
   troca sozinho para o clipe novo (sem baixar de novo o mesmo arquivo). Câmera
   que não publica vídeo aparece como `foto · 1 min`.
9. Abra o app sem `config.json` (`app/config.json` apagado): ele deve abrir na
   Via Dutra, não no Rio.

Observação: todo o vídeo do app é H.264 e funciona no navegador interno do
OpenCode (o HLS toca via hls.js).

## Regra de ouro

Não editar `Mosaico Vistas\app\` enquanto a mudança estiver em teste.
A pasta estável só recebe código já validado, via merge.
