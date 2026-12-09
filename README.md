# Scan SP — Ônibus de São Paulo ao vivo

Ônibus municipais de São Paulo no mapa, **estimados pelos horários oficiais da SPTrans** — no estilo do ScanCities (Paris). Não há GPS: cada ônibus é posicionado caminhando pelo trajeto real da linha, proporcional ao tempo decorrido.

> **Limite honesto:** as posições são *estimadas*, não em tempo real. Atrasos, cancelamentos e desvios não aparecem aqui. Confirme sempre no ponto ou no app oficial.

## O que faz

- Mapa 2D com os ônibus da linha buscada (tiles Esri — ver abaixo por quê)
- **Ônibus seguem o trajeto real da rua**: a posição é interpolada ao longo do shape oficial da SPTrans de cada viagem, não em linha reta entre paradas
- **Maximizar**: o mapa expande para a tela toda; ao aproximar de um lugar, só os ônibus daquela área aparecem, com o contador “ônibus visíveis nesta área”
- Busca por linha (número ou nome) e **“Perto de mim”** (linhas num raio de 900 m)
- Detalhe do ônibus: próxima parada, ETA e as próximas 5 paradas
- **Embarcar**: segue o ônibus, com alerta “Prepare-se para descer” (2 paradas antes) e “Desça agora”; botão “Estou nesta parada” para corrigir a estimativa
- **Acompanhar em 3D**: cidade 3D gerada pelo OSM2World (dados reais do OpenStreetMap, prédios com altura real) em quadrantes que carregam ao redor do ônibus seguido, câmera seguindo o ônibus e o rumo, girar/inclinar/zoom (pausa o seguimento, retomável com “Seguir”), “Ver de cima” e volta ao 2D; o **3D clássico** (MapLibre com prédios extrudados, cobre a cidade toda) continua como reserva

## Por que CARTO e não OpenStreetMap direto

A versão anterior usava `tile.openstreetmap.org` e recebia **HTTP 403 “Access blocked”** — a política de uso dos servidores voluntários do OSM proíbe esse uso por apps. A primeira correção (tiles raster da CARTO) também falhou: a CARTO agora devolve HTTP 200 com um selo “API KEY REQUIRED” no lugar do mapa. Por isso o mapa 2D usa o **Esri World Street Map** (sem chave, com atribuição). Os tiles *vetoriais* da CARTO ainda funcionam sem chave (verificado em 09/12/2026, tile MVT real decodificado), então o modo 3D continua com o estilo vetorial CARTO, com fallback para o estilo Liberty do OpenFreeMap.

## Dados

Fonte: **GTFS oficial da SPTrans, versão 081226** (08/12/2026) — 1.367 linhas, 22.279 paradas, 2.268 padrões de viagem.

Detalhe importante: a SPTrans **não publica uma viagem por partida**. As partidas são geradas em tempo de execução a partir de `frequencies.txt` (janelas de intervalo por hora) + os `stop_times.txt` de referência de cada padrão. Sem isso, quase nenhum ônibus apareceria.

Os shapes reais (1,15 milhão de pontos, 60 MB) são simplificados com Douglas-Peucker (tolerância de 10 m, que mantém a fidelidade de rua — o desvio máximo do trajeto real é de 10 m) e vão para o site em `data/shapes.json` (~3,7 MB, ~177 mil pontos). Cada parada carrega sua distância em metros ao longo do shape, então o app posiciona o ônibus caminhando pela polilinha entre as paradas vizinhas, proporcional ao tempo decorrido. O trajeto desenhado no mapa é o shape real, não a linha entre as paradas. Correção 09/12/2026: os marcadores do modo 3D apareciam como barras gigantes atravessando a tela — o `refresh3DMarkers` sobrescrevia `className` do elemento e removia a classe `maplibregl-marker` (que carrega `position:absolute`); agora só alterna a classe `other` e fixa a geometria inline. A versão dos arquivos (`?v=3` em `app.js`/`styles.css`/dados) evita que o navegador segure uma versão antiga em cache — a captura do usuário com “triângulos” no trajeto era a versão pré-shapes em cache, não os dados atuais: o shape da 2100-10 desvia no máximo 9,8 m do trajeto oficial e o ônibus da captura está a 1,8 m da rua.

### Gerar os dados

```bash
python3 scripts/build-data.py --zip /caminho/para/sptrans_gtfs_0_pdx1.zip --out data
```

O zip (14 MB) **não** vai para o repositório — só os JSONs compactados gerados por ele (~7,5 MB no total: `lines.json`, `stops.json`, `patterns.json`, `shapes.json`). Baixe o GTFS atualizado em https://www.sptrans.com.br/desenvolvedores/ (PerfilDesenvolvedor → BaixarGTFS) e rode o script de novo.

## 3D OSM2World (modo 3D padrão)

**`3d-osm2world.html` + `o2w3d.js` + `data/tiles/*.glb` + `data/tiles.json`** — o modo 3D padrão do app. A cidade é gerada pelo OSM2World 0.4.0 (dados reais do OpenStreetMap: prédios com altura real, telhados, ruas, árvores) em **quadrantes de ~0,83 × 1,58 km** (grade: `LAT_TOP=-23,5560`, `LON_LEFT=-46,5755`, `DLAT=0,0075`, `DLON=0,0155`; id `t_r{linha}_c{coluna}`, ex.: o quadrante protótipo da Regente Feijó é `t_r0_c0`). O manifesto `data/tiles.json` lista os quadrantes gerados (id, bbox, arquivo, tamanho); a cena carrega só os **3×3 quadrantes ao redor do ônibus seguido** e descarrega os distantes. Entrada: botão “🧱 Acompanhar em 3D” no painel Embarcar ou “🧭 Ver em 3D” na ficha do ônibus; abrir direto `3d-osm2world.html?pat=266&dep=50160&t=14:32:39&date=2026-12-08` (cenário de teste: 2100-10 sentido Pça. da Sé, terça 08/12/2026 14:32:39, próximo da parada Av. Reg. Feijó, 1136). O **3D clássico** (MapLibre + CARTO) continua como reserva no painel Embarcar e pelo botão “3D clássico” da página OSM2World (volta com `index.html?3d=pat,dep`).

Como é gerado (caminho real do OSM2World, não extrusão manual):
- `python3 scripts/generate-o2w-tiles.py --tiles "r,c ..." --worker a|b` — por quadrante: API principal do OSM (`api.openstreetmap.org/api/0.6/map`, ~8 MB por quadrante) → OSM2World 0.4.0 CLI `--lod 4` (Java 21 Temurin portátil, `-Xmx1500M` — quadrantes densos do centro **falham com 1G** e passam com 1,5–2G) → `gltf-transform optimize --compress draco --texture-size 512` → `data/tiles/<id>.glb`. O script retoma de onde parou (reaproveita `tile.osm`, `raw.glb` e `opt.glb` existentes) e dois workers podem rodar em paralelo, cada um com seu fragmento de manifesto (`data/tiles-manifest-a|b.json`); `python3 scripts/generate-o2w-tiles.py --merge-manifests` junta tudo em `data/tiles.json`. Intermediários ficam em `~/workspace/.o2w-build/tiles/`, fora do repositório.
- Alinhamento verificado, não assumido: cada GLB sai em metros com origem no centro do `<bounds>` do seu `.osm` (x leste, y cima, z sul, R=6378137). A cena usa uma origem global (centro do quadrante protótipo, lat0=-23,55975, lon0=-46,56775) e posiciona cada quadrante no deslocamento do seu centro. Conferido com prédios de calibração e com o prédio de 93,81 m do OSM (erro ~2 m). O ônibus usa a mesma projeção sobre o shape GTFS.
- Dados de altura bons no quadrante protótipo: **3.622 de 3.698 prédios** têm `height` real no OSM (fonte PMSP); só 5 têm `building:levels`. Telhados: só 5 prédios têm `roof:shape`.

Cobertura (geração de 09/12/2026, concluída): **32 quadrantes, 147,3 MB** (média 4,6 MB por quadrante, 2,8–8,4 MB cada; ~165 s por quadrante denso do centro, ~70–95 s nos quadrantes mais leves a leste). Bloco central linhas -3..1 × colunas -4..0 (lat -23,5710..-23,5335, lon -46,6375..-46,5600: Sé, República, Consolação, Santa Cecília, Bela Vista, Liberdade, Cambuci, Mooca, Brás, Pari, Bom Retiro, Luz) + ponte colunas 1–2 linhas -1..1 e `t_r0_c3` (Tatuapé) — ~42 km² de cidade 3D contínua, incluindo o trajeto inteiro da 2100-10 (Term. Vl. Carrão–Pça. da Sé).

Projeção para São Paulo toda: o município tem ~1.521 km²; cada quadrante cobre ~1,3 km² → **~1.150 quadrantes × ~4,6 MB ≈ 2–5 GB** (quadrantes de periferia são mais leves, ~1–3 MB; os do centro, 4–8 MB). Isso **não cabe** no GitHub/Vercel como arquivos estáticos (limite de 100 MB por arquivo, repositório recomendado &lt; 1 GB — os 147 MB atuais já são um sexto disso — e cada push de GLBs binários precisa ir pela interface web, não pelo conector). O caminho real para cobrir tudo é: (a) gerar quadrantes sob demanda por área visitada e ir ampliando a cobertura aos poucos (é o que este repositório faz); (b) hospedar os GLBs num object storage (ex.: S3/R2) e servir por URL no manifesto; ou (c) exportar 3D Tiles pelo OSM2World e fazer streaming. Sem quadrante gerado na área, o ônibus aparece mesmo assim sobre o trajeto desenhado (chão plano) e a página avisa quantos quadrantes faltam.

Verificação (`python3 tests/test-o2w.py`, Chromium headless): **8/8** — GLB carrega, cena renderiza (6.969 cores distintas), ônibus seguido a **3,0 m da rua OSM mais próxima** (tolerância 10 m) e **0,00 m do shape GTFS**, HUD com linha/próxima parada/ETA certos, zero erros de console/página. Regressão: `tests/test-browser.py` continua **16/16**.

Limites honestos: cobertura parcial (ver acima); o modelo de cada quadrante pesa megabytes e é baixado sob demanda — no celular, o primeiro carregamento do 3D pode demorar alguns segundos por quadrante. Testado só em Chromium headless (SwiftShader), não em celular/GPU real. Three.js 0.160 via unpkg (CDN) + decodificador Draco também via CDN — sem isso o GLB não abre.

## Rodar localmente

Site 100% estático, sem build:

```bash
python3 -m http.server 8000
# abrir http://localhost:8000
```

Ou qualquer servidor estático / `npx serve`.

## Deploy na Vercel

O repositório já é um site estático (`vercel.json` incluído). Na Vercel: **Add New → Project → importar o repositório**. Não há build command, variáveis de ambiente nem funções — o deploy é só arquivos estáticos.

## Tempo real (Olho Vivo) — fora do escopo desta versão

A correção em tempo real via API Olho Vivo v2.1 precisa de um **proxy no servidor** (ex.: Vercel Function) guardando o token da SPTrans. O token **nunca** vai no frontend. O ponto de integração está marcado em `config.js` (`REALTIME_PROXY_URL: null`). Enquanto não houver proxy, o app funciona só com horários e deixa isso claro na tela.

## Estrutura

```
index.html      página única
styles.css      estilos
app.js          mapa 2D (Leaflet + Esri), motor de horários, Embarcar, 3D (MapLibre)
3d-osm2world.html  protótipo 3D OSM2World (página separada)
o2w3d.js        cena Three.js do 3D OSM2World (quadrantes + ônibus GTFS)
config.js       placeholder do proxy de tempo real (sem segredo)
data/           JSONs compactados gerados do GTFS (commitados)
                + regente-feijo-o2w.glb (3,5 MB, quadrante protótipo t_r0_c0)
                + tiles/*.glb (quadrantes OSM2World) e tiles.json (manifesto)
scripts/
  build-data.py gera data/*.json a partir do zip do GTFS
  generate-o2w-tiles.py  gera quadrantes OSM2World (ver seção 3D OSM2World)
tests/
  test-browser.py  regressão 2D + 3D clássico + 3D OSM2World (16 checks)
  test-o2w.py      3D OSM2World (8 checks)
vercel.json     site estático
```

## Licença dos dados

Horários e trajetos © SPTrans. Mapa © OpenStreetMap contributors © CARTO. Código deste repositório: uso livre para fins pessoais/educacionais — verifique os termos da SPTrans antes de uso comercial.
