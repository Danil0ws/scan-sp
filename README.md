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
- **Acompanhar em 3D**: mapa MapLibre com prédios extrudados pela altura real, câmera em perspectiva seguindo o ônibus e o rumo, girar/inclinar/zoom (pausa o seguimento, retomável com “Seguir”), trocar de ônibus da mesma linha com ‹ › ou tocando em outro ônibus, e volta ao 2D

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
config.js       placeholder do proxy de tempo real (sem segredo)
data/           JSONs compactados gerados do GTFS (commitados)
scripts/
  build-data.py gera data/*.json a partir do zip do GTFS
vercel.json     site estático
```

## Licença dos dados

Horários e trajetos © SPTrans. Mapa © OpenStreetMap contributors © CARTO. Código deste repositório: uso livre para fins pessoais/educacionais — verifique os termos da SPTrans antes de uso comercial.
