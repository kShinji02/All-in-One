# Modo silencioso dos testes automatizados (`POC_SILENT`)

Com o modo silencioso, os testes automatizados não tocam som nas caixas. Os sinais continuam todos lá: bipes,
claquete, tons do C7, pacotes Opus, decodificação, reprodução e sincronia. Some apenas a **saída física**. Uma
exceção, medida e explicada abaixo, é o **critério de tempo** da claquete pela captura real de aba: ele só é avaliado
com `POC_SILENT=0`.

## Como ativar e desativar

| Situação | O que acontece |
|---|---|
| Sem variável (padrão) | Silencioso em qualquer shell (PowerShell, Git Bash): `node --test …`, `bash stress/run-all.sh`, etc. |
| `POC_SILENT=1` | Silencioso; os scripts `.sh` também o definem explicitamente |
| `POC_SILENT=0` | Comportamento antigo: a captura real de aba toca nas caixas e o critério de tempo da claquete real é avaliado |

```powershell
# PowerShell: desligar só para este comando (o som volta às caixas)
$env:POC_SILENT = '0'; node --test poc/screenshare-ws/e2e/real-capture.e2e.mjs; Remove-Item Env:POC_SILENT
```

```bash
# Git Bash
POC_SILENT=0 node --test poc/screenshare-ws/e2e/real-capture.e2e.mjs
```

**Prova física.** O script `stress/silent-check.sh <saída.json> <comando…>` roda o comando com o medidor de som do
Windows ligado (`stress/audio-meter.ps1`, só leitura). O medidor:
- lê, a cada 50 ms, o pico e o estado de mudo de cada sessão de áudio do dispositivo de saída;
- separa as sessões do navegador dos testes (perfil temporário `poc-stress-edge-` no processo ou no processo-pai);
- conta como "com som" só o sinal acima de 0,001 (≈ −60 dBFS) numa sessão que **não** está muda no mixer. O medidor
  da sessão lê o sinal antes do mudo do mixer; sinal numa sessão muda é contado à parte.

O `silent-check.sh` sai com código 3 se houver som. `run-all.sh`, `run-e2e.sh`, `run-rest.sh` e `run-brave.sh`
rodam cada passo sob o medidor e escrevem `[medidor de som] … com som: N` no log.

## Como funciona

Tudo fica num lugar só, `stress/browser.mjs`. Todo navegador dos testes é aberto por `startBrowser`/`openPage`: e2e,
estresse, rede e sondas. Um teste unitário (`test/silent.test.mjs`) falha se algum script abrir o navegador por conta
própria, ou se outra suíte além das duas de captura real dispensar o `--mute-audio`.

1. **Sem captura real de aba (quase todos os testes):** `--mute-audio`, como antes. O Web Audio roda inteiro:
   decodificador, AudioWorklet, relógio e bipes medidos no grafo. Só a saída do dispositivo é zerada.

2. **Com captura real de aba (`e2e/real-capture`, `e2e/independent-viewer`):** aqui o `--mute-audio` não serve,
   porque também zera o som que a captura da aba recebe. Isso foi medido: 0 bipes chegaram ao espectador. O navegador
   abre sem ele e cada página recebe, antes dos próprios scripts, um script que:
   - **acrescenta `suppressLocalAudioPlayback: true` ao `getDisplayMedia`** (recurso padrão do Chromium). A aba
     capturada continua gerando o som e a captura o recebe, mas ele não sai pelo alto-falante;
   - **põe ganho zero no fim do `AudioContext`**: o que ia para `destination` passa por um `GainNode(0)`. O dispositivo
     e o relógio de hardware são os reais, e o grafo e o worklet rodam inteiros; só as amostras que saem são zero.
     Vale para o espectador e o transmissor;
   - **não mexe na página-fonte da claquete** (`/diagnostico/claquete`): o som dela precisa chegar à captura, e é a
     captura que o silencia. Em modo silencioso, os testes só dão "play" nela depois que a captura começou, e a fecham
     antes da captura terminar. Com `POC_SILENT=0`, a ordem original é mantida.

   Cada página marca `window.__pocSilent = true`. O 1º teste dessas duas suítes confere a marca em todas as páginas e
   `suppressLocalAudioPlayback === true` na trilha capturada. Se o modo não funcionar, o teste falha.

O código do produto (`src/`) não muda. Uso manual, `/share` e o Discord continuam com som normal.

### Limite medido: o tempo da claquete real

Com `suppressLocalAudioPlayback`, o Chromium toca a aba-fonte num destino virtual, e não no dispositivo. Esse destino
tem um relógio menos regular. Isso foi medido em 29/11/2026:

| Configuração | Resultado da claquete real |
|---|---|
| Fonte com supressão | pares atípicos de 100–170 ms e cortes em cerca de metade das execuções: 9 de 17, somando real-capture e independent-viewer, com espectador em saída virtual ou com ganho 0 |
| Fonte com saída normal | 3 de 3 limpas, \|p95\| 29–31 ms, sem atípicos |

Por isso, em modo silencioso, o **critério de tempo** fica separado num teste próprio, marcado `skipped` com o motivo
"exige POC_SILENT=0". Isso vale para os dois critérios:
- real-capture: \|p95\| ≤ 40 ms;
- independent-viewer (M2): claqueteAbsP95Ms ≤ 80 ms.

Nenhum critério foi alterado. O resto continua conferido em silêncio:
- formato da captura;
- 50 pacotes/s;
- os bipes atravessando a captura real até o espectador (≥ 5 pares);
- dono da aba e assinatura;
- pedaços D6 (c);
- métricas no painel.

As medições de tempo continuam saindo no log (`[claquete real]`, `[painel]`), mas não valem como aprovação.

**Alternativas testadas e descartadas:**
- **Saída virtual `sinkId: { type: 'none' }` no espectador:** relógio irregular, com cortes.
- **Mudo da sessão no mixer do Windows:** ficava perfeito nas medições, mas o Windows guarda o mudo por executável e
  dispositivo. Ele passaria a valer para o Edge do próprio usuário. O estado foi restaurado e conferido: as sessões do
  `msedge.exe` voltaram a nascer sem mudo.

## Classificação dos testes de áudio

| Tipo | Testes | Fonte do som | Saída |
|---|---|---|---|
| **Áudio sintético em memória** | `e2e/audio-capture` (trilha `fakeaudio`), `audio-playback` (D3/D4, claquete sintética: critério ≤ 40 ms avaliado normalmente), `audio-autoplay`, `audio-background`, `audio-congestion`, `fragments`, `c7-detector` (tons gerados na página), sondas `probe-long-session`, `probe-uplink-drop`, `probe-clockmap`, `probe-d-trace`, `diag-late`, `run-network` (N*A), `run-stress` | gerada pelo próprio teste; nenhuma captura | `--mute-audio` |
| **Microfone falso do Chromium** | `e2e/audio-mic` | dispositivo de teste (`--use-fake-device-for-media-stream`) | `--mute-audio` |
| **Captura REAL de aba** | `e2e/real-capture`, `e2e/independent-viewer` (também no Brave, `run-brave.sh`) | `getDisplayMedia` de verdade da página da claquete | captura com `suppressLocalAudioPlayback`; espectador com ganho 0; **critério de tempo só com `POC_SILENT=0`** |
| Sem áudio | `lifecycle`, `painel`, `background`, `identity` (Discord simulado), unitários, PoC A | — | `--mute-audio` |

**Testes que precisam de saída física audível:** nenhum teste automatizado depende do alto-falante. As medições
automatizadas sempre foram feitas no fim do grafo do Web Audio, antes do dispositivo. Só se valida **manualmente** o
que sai de verdade pelas caixas ou fones:
- D0 A2, "tom OUVIDO";
- a claquete real com escuta, nos M2–M16 do `ROTEIRO-MANUAL-FINAL.md`;
- tudo no cliente do Discord.

Esses testes não são simulados nem aprovados automaticamente.

## Executar os testes de áudio com som

- **Claquete real com o critério de tempo:**
  ```bash
  POC_SILENT=0 node --test poc/screenshare-ws/e2e/real-capture.e2e.mjs
  POC_SILENT=0 node --test poc/screenshare-ws/e2e/independent-viewer.e2e.mjs
  ```
  Cerca de 1 min cada, com bipes a cada 2 s.
- **Regressão completa com som:** `POC_SILENT=0 bash poc/screenshare-ws/stress/run-all.sh`.
- **Testes manuais:** siga o `ROTEIRO-MANUAL-FINAL.md`. Eles usam o servidor normal (porta 5190) e o seu navegador,
  onde o modo silencioso não existe.

## Resultados (29/11/2026)

| Execução | Testes | Medidor de som |
|---|---|---|
| Unitários | 155/155 | — |
| Todas as e2e e a PoC A (`stress-results/silencioso-e2e.log`, 1ª versão) | todas passaram, menos 1 item do independent-viewer ligado à 1ª versão da supressão (motivo deste limite) | 0 som nos 17 passos |
| Versão final, Edge: real-capture 2× e independent-viewer 2× | todos passaram, 1 `skipped` em cada | 0 som; pico 0 |
| Versão final, Brave: real-capture, independent-viewer e audio-playback | as duas de captura passaram; audio-playback com 1 par atípico da claquete **sintética**, que já tinha ocorrido no Brave antes desta mudança | 0 som |

**Ressalva:** "silencioso" está comprovado pelo medidor do Windows nas sessões de áudio do navegador dos testes, no
dispositivo de saída padrão. Um dispositivo que o navegador não usa não é medido.
