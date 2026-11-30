# Testes de estresse da PoC de várias telas

Simula participantes **reais** na máquina local, sem outras pessoas:

| Peça | O que é |
|---|---|
| `server-child.mjs` | o servidor REAL da PoC (`createWsPocServer`) num processo filho; manda CPU, RAM, event loop, filas e contadores das salas ao orquestrador |
| `run-stress.mjs` | orquestrador: abre o Microsoft Edge **sem janela** e, nele, uma página real por participante (contexto de navegador isolado); coleta métricas por DevTools Protocol |
| transmissores | `/share?fake=1` — fonte sintética (OffscreenCanvas animado) → **VideoEncoder real** (VP8) → WebSocket |
| espectadores | `/` — WebSocket → **VideoDecoder real** → canvas; conta recebidos, decodificados e pintados (requestAnimationFrame) |
| `throttle-proxy.mjs` | proxy TCP local por participante: limita banda, para de ler ou derruba a conexão de UM participante |
| `node-viewer.mjs` | espectador só de TRANSPORTE (sem decodificação), para o teste "deixa de consumir"; os números dele nunca são tratados como decodificação |
| `report.mjs` | gera `report.md`, `scenarios.csv` e `flows.csv` a partir de `results.json` |

Tudo fica em `127.0.0.1`: sem túnel, sem internet, sem o proxy do Discord, sem serviços externos.
O Edge é iniciado com rede em segundo plano, sincronização, atualização de componentes e SmartScreen
desligados, com um perfil temporário apagado no fim. Nada é gravado além das métricas.

## Rodar

```powershell
node poc/screenshare-ws/build.mjs
node poc/screenshare-ws/stress/run-stress.mjs                        # A–H (180 s cada) + resiliência ≈ 30 min
node poc/screenshare-ws/stress/run-stress.mjs --scenarios=A,C --duration=60 --resilience=0
node poc/screenshare-ws/stress/run-stress.mjs --scenarios= --resilience=1   # só resiliência (≈ 3 min)
node poc/screenshare-ws/stress/report.mjs poc/screenshare-ws/stress-results/<pasta>   # regera o relatório
```

Opções: `--duration` (s medidos), `--warmup` (s), `--port` (padrão 5191; não conflita com a PoC na 5190),
`--edge=<caminho do msedge.exe ou chrome.exe>`.

Cada execução cria `poc/screenshare-ws/stress-results/<data-hora>/` (nunca sobrescreve):
`report.md`, `results.json`, `scenarios.csv`, `flows.csv`, `samples.jsonl` (série temporal a cada 2 s) e `run.log`.

## Fase C — cenários de rede (`run-network.mjs`)

Cada participante passa por um proxy local próprio, com banda por sentido, atraso fixo e jitter por sentido
(sem reordenar, como o TCP) e fila de até 256 KB no gargalo, como um roteador. Os cenários N1–N11 rodam com o
controle; N4-off e N5-off repetem N4/N5 **sem** ele (servidor `--no-cc`, transmissores `?cc=0`).
Resultados em `stress-results/rede-<data-hora>/`. `probe-codecs.mjs` mede o que o navegador suporta: camadas
temporais, troca de bitrate sem quadro-chave e redimensionamento.

## Segurança

- Interromper: **Ctrl+C** ou criar o arquivo `poc/screenshare-ws/stress/STOP`. O cenário atual para, páginas,
  navegador, proxies e servidor são fechados e o que já foi medido é salvo.
- Um cenário é interrompido (e isso é registrado) se: CPU da máquina ≥ 95% por 20 s; memória livre < 2 GB;
  RAM do servidor > 800 MB; ou FPS decodificado médio < 5 por 30 s.
- Tempo máximo total = soma das durações + folga; depois disso a bateria encerra sozinha.
- Se o orquestrador morrer, o servidor filho encerra junto (IPC desconectado).

## Cenários

| | Transmissores | Espectadores | Qualidade |
|---|---|---|---|
| A | 2 | 2 | 720p30 VP8 |
| B | 3 | 2 | 720p30 VP8 |
| C | 4 | 2 | 720p30 VP8 |
| D | 2 | 2 | 1080p30 VP8 |
| E | 3 | 2 | 1080p30 VP8 |
| F | 4 | 2 | 1080p30 VP8 |
| G | 4 | 3 | 720p30 VP8 |
| H | 4 | 4 | 720p30 VP8 |

Resiliência (4 × 720p30, 2–3 espectadores): queda abrupta de um transmissor e de um espectador,
queda de todas as conexões, encerramento, novo espectador, novo transmissor, 5º transmissor recusado,
espectador lento (4 Mbps), espectador que para de ler, subida lenta de UM transmissor (1,5 Mbps),
abas fechadas sem encerrar e reinicialização do servidor.

## Limites do que é medido

- Todos os participantes rodam no MESMO computador: a CPU é dividida entre todos os codificadores e
  decodificadores. Num uso real, cada pessoa codifica só a própria tela e decodifica as que assiste.
- A latência medida inclui codificação + transporte local + decodificação; não inclui a captura de uma tela
  real, a internet, o túnel nem o proxy do Discord.
- O VP8 roda em software neste navegador (o Edge informa que não há VP8 por hardware).
