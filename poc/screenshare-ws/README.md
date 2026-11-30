# PoC — várias telas por WebSocket + WebCodecs (Fase B)

Prova de conceito **isolada** (não faz parte de `client/` nem de `server/`; não usa autenticação,
chat, aceite nem banco). O proxy do Discord injeta `RTCPeerConnection = null` em toda Activity, então
só se usa o que o Discord suporta: **WebSocket** pelo URL Mapping.

```
Transmissor 1..4 (abas do navegador)       Servidor da PoC (Node, ws)                       Espectadores (iframe da Activity)
getDisplayMedia → VideoEncoder ──WS──►  repasse por (sala, transmissão), backpressure  ──WS (proxy do Discord)──►  grade de VideoDecoder → <canvas>
```

## Arquitetura (várias transmissões)

- **Uma conexão por transmissor.** Cada um recebe um id próprio; até 4 por sala
  (`LIMITS.maxStreamsPerRoom`, configurável). O 5º é recusado (`4009 too_many_streams`).
- **Cabeçalho v2** (24 bytes): versão, chave/delta, **id da transmissão**, seq, horário de captura
  (relógio do servidor) e timestamp. O servidor **confere** o id com a conexão de origem
  (`4000 wrong_stream`): ninguém injeta quadros na transmissão de outro.
- **Inscrição por transmissão.** O espectador escolhe o que assiste (`subscribe`/`unsubscribe`);
  o servidor só envia o que foi pedido. O mesmo buffer vai para todos os inscritos (sem cópias).
- **Backpressure por espectador × transmissão.** Fila de saída limitada (~2,5 MB por espectador);
  quando passa, os intermediários são descartados e aquela transmissão volta por um quadro-chave,
  sem afetar as outras. Pedidos de quadro-chave são por transmissão.
- **Queda isolada.** Um transmissor que cai ou encerra só afeta a própria transmissão;
  um espectador que sai não afeta ninguém.
- **Reconexão.** Espectador e transmissor reconectam sozinhos (transmissor: 0,5 s → 4 s, 12 tentativas;
  espectador: 1 s → 10 s; com jitter). No transmissor, a captura e o codificador continuam durante a queda.

### Ciclo de vida das transmissões (ver `INCIDENTES.md`)

| Evento | Servidor | Cartão no espectador |
|---|---|---|
| "Encerrar", aba fechada (`pagehide` → Encerrar) ou recusa do servidor (4xxx) | fim imediato (`ended`) | removido na hora |
| Queda (socket cai, 1001/1005/1006) | estado `reconnecting` na hora (`stream_state` aos inscritos + lista para todos); guarda id, cartão e vaga por `publisherGraceMs` (**5 s**) | "Reconectando…", imagem apagada, decodificador liberado |
| Queda silenciosa (nada chega, TCP aberto) | sem mensagens por `publisherIdleMs` (**4 s**) → derruba → `reconnecting` | "Sem sinal…" após 2,5 s sem quadros (imagem apagada), depois "Reconectando…" |
| Transmissor volta dentro da janela | retoma com o token `resume` (só ele o recebeu): **mesmo id**, pede quadro-chave, repassa só a partir de um quadro-chave da conexão nova | o mesmo cartão volta a "ao vivo" no primeiro quadro novo |
| Não volta | `ended` ao fim da janela; a vaga é liberada; uma volta posterior vira transmissão **nova** (id novo) | removido, com decodificador, canvas e inscrição liberados |
| Espectador perde a própria conexão | — | todos os cartões em "Reconectando…"; ao voltar, a lista do servidor é a fonte da verdade; reserva local remove cartões após 5 s + 3 s |

Mensagens de um socket substituído por uma retomada são ignoradas, então ids obsoletos e cartões duplicados
não aparecem. Uma transmissão em `reconnecting` continua ocupando a vaga, para ninguém tomar o lugar de quem caiu por segundos.
- **A própria tela** (marca `owner` no link) aparece como "sua tela" e não é baixada por padrão.
- **Tela cheia**: Fullscreen API por transmissão; se o iframe não permitir (ou recusar), a
  transmissão é **expandida** para ocupar toda a Activity (Esc ou "Sair da tela cheia" volta).
- Nada é gravado; o conteúdo não é inspecionado; relatórios sem IPs, chaves ou vídeo.
- Dependência: `ws`, a mesma do `server/` (lida de lá; nada novo instalado).

## Painel de monitoramento (`/painel`)

Página independente da Activity para acompanhar, em tempo real, todas as transmissões do servidor da PoC.

**Acesso:** só na máquina que roda o servidor, em **http://localhost:5190/painel**. Pelo túnel, pelo proxy do Discord ou
pela rede, o painel e os dados respondem 404 (`monitor.mjs` → `isLocalRequest`).

**De onde vêm os números** (cada linha do painel mostra a origem):

| Marca | Origem | Exemplos |
|---|---|---|
| **S** | medida pelo servidor | FPS e Mbps que chegam e saem, descartes, quedas e retomadas, teto de camadas por espectador, vazão confirmada por ACK |
| **T** | medida pelo navegador do transmissor, enviada a cada 2 s pela própria conexão | FPS de captura, codificação e envio; bitrate enviado e alvo; degrau; quadros pulados; RTT |
| **E** | medida pelo navegador do espectador, a cada 2 s | FPS recebido, decodificado e pintado; Mbps; latência média e p95; descartes; rótulo exibido |
| **~** | estimada | fila de subida (atraso acima do mínimo recente) e fila de cada espectador (em trânsito ÷ vazão) |

- Latência = da entrada no codificador à saída do decodificador, com relógios sincronizados por ping (erro de até
  ±RTT/2 entre máquinas diferentes).
- Valor ausente aparece como "—". Relatório de cliente com mais de 5 s é descartado, e nada é preenchido.
- O servidor junta tudo **uma vez por segundo** e envia o mesmo snapshot a todos os painéis abertos (no máximo 5),
  por Server-Sent Events, com 60 s de histórico.
- Gráficos de 60 s: FPS, bitrate, latência p95 e descartes.
- Alertas: perda de sinal, reconexão, congestionamento (subida ou espectador), CPU e queda sustentada de FPS
  (`src/painel-alerts.js`).
- Nunca aparecem: chave de transmissão, token de retomada, marca de dono, IPs. As salas aparecem encurtadas, e os
  espectadores como E1, E2…

**Durante um teste real no Discord:** deixe o servidor da PoC e o túnel rodando nesta máquina e abra
http://localhost:5190/painel num navegador dela. As salas do Discord aparecem pelo começo do `instance_id`.

## Fase C — controle de congestionamento adaptativo

Detalhes em [CONGESTIONAMENTO.md](CONGESTIONAMENTO.md). Em resumo:
- **ACK de aplicação** nos dois sentidos: bytes em trânsito medidos de ponta a ponta, incluindo os buffers do SO,
  do túnel e do proxy do Discord, que o `bufferedAmount` não enxerga.
- **Transmissor:**
  - não codifica o quadro se a subida já tiver ~250 ms de dados a caminho; esse descarte não força quadro-chave;
  - bitrate adaptativo com histerese (`src/cc.js`);
  - escada 1080p30 → 720p30 → 720p24 → 480p24 → 480p15, começando no teto escolhido (padrão 720p30);
  - VP8 com camadas temporais (L1T3).
- **Servidor, por espectador:**
  - janela de dados em trânsito (cano + 200 ms de fila);
  - teto de camadas (30, 15 ou 7,5 fps), só para quem está lento;
  - quadro-chave com prioridade;
  - pedidos de quadro-chave espaçados para quem está congestionado.
- **Interface:** qualidade, FPS, Mbps, estado (Excelente / Estável / Conexão limitada / Adaptando qualidade) e "auto".
- `?cc=0` no transmissor e `congestionControl: false` no servidor voltam ao comportamento da Fase B, para comparação.

## Limites medidos (uma única máquina, Quick Tunnel + proxy real do Discord)

Fonte sintética com movimento; 2 espectadores; todos os transmissores e espectadores na MESMA
máquina (pior caso: 1 computador codifica tudo e decodifica tudo; a mídia passa duas vezes pela
conexão de internet).

| Cenário | FPS por fluxo | Bitrate por fluxo | Latência média (p95) |
|---|---|---|---|
| 2 × 720p30 | 29–30 | ~2,5 Mbps | 21–23 ms (24–26) |
| 3 × 720p30 | 30 | ~2,6 Mbps | 25–27 ms (33–42) |
| 4 × 720p30 | 30 | ~2,5 Mbps | 26–36 ms (38–72) |
| 2 × 1080p30 | 30–31 | ~3,7 Mbps | 32–34 ms (49–54) |
| 3 × 1080p30 | 30 | ~3,5–3,9 Mbps | 32–36 ms (44–51) |
| 4 × 1080p30 | 29–31 | ~3,5–4,6 Mbps | 40–49 ms (61–74) |

- Servidor: ~0,1% de CPU e ~60 MB com 4 × 1080p e 2 espectadores.
- **Gargalo real = rede.** Com 4 × 1080p, cada espectador recebe ~16 Mbps; somando a entrada
  (~16 Mbps) e as saídas, o túnel teve uma queda de 2 s numa das tentativas ("no recent network
  activity"). Recomendação: **720p30 como padrão** com 3–4 transmissões; 1080p30 para 1–2.

## Rodar

```powershell
node poc/screenshare-ws/build.mjs
node poc/screenshare-ws/server.mjs           # porta 5190
node --test poc/screenshare-ws/test/         # testes do servidor (inclui o ciclo de vida)
node --test poc/screenshare-ws/e2e/lifecycle.e2e.mjs   # ciclo de vida na interface real (Edge sem janela, ~20 s)
node --test poc/screenshare-ws/e2e/painel.e2e.mjs     # painel na interface real (~30 s)
node --test poc/screenshare-ws/e2e/background.e2e.mjs # segundo plano × congestionamento (temporizadores reduzidos de verdade, ~1 min)
node poc/screenshare-ws/stress/probe-background.mjs     # mede temporizador × mensagens numa aba oculta real
node --test poc/screenshare-ws/e2e/audio-capture.e2e.mjs # D2: áudio do sistema ponta a ponta com trilha sintética (~40 s)
node --test poc/screenshare-ws/e2e/c7-detector.e2e.mjs   # D2: detector do C7 com sinais conhecidos (~40 s)
node --test poc/screenshare-ws/e2e/audio-playback.e2e.mjs   # D3/D4: reprodução, mudo, anti-eco, claquete, D adaptativo, reconexão (~1,5 min)
node --test poc/screenshare-ws/e2e/audio-autoplay.e2e.mjs   # D3: autoplay bloqueado → "Ativar áudio" (~30 s)
node --test poc/screenshare-ws/e2e/audio-mic.e2e.mjs        # D5: microfone (falso do Chromium) (~40 s)
node --test poc/screenshare-ws/e2e/audio-background.e2e.mjs # D8: segundo plano com áudio (~1 min)
node --test poc/screenshare-ws/e2e/audio-congestion.e2e.mjs # D6: queda de banda e escada de bitrate do áudio (~2,5 min)
node --test poc/screenshare-ws/e2e/real-capture.e2e.mjs     # D2/D4: captura REAL de aba + claquete (~45 s)
node --test poc/screenshare-ws/e2e/identity.e2e.mjs         # ID1–ID3 com o Discord simulado (~25 s)
node --test poc/screenshare-ws/e2e/independent-viewer.e2e.mjs # roteiro M2: aba que gera o link × aba que assiste (~60 s)
node --test poc/screenshare-ws/e2e/fragments.e2e.mjs        # D6 (c): pedaços cadenciados nos dois sentidos (~40 s)
node poc/screenshare-ws/stress/probe-uplink-drop.mjs        # D6: queda brusca da subida com áudio (~90 s)
bash poc/screenshare-ws/stress/ab-d6c.sh 3 <log>            # D6 (c): A/B alternado sem × com cadência (~23 min; Git Bash)
node poc/screenshare-ws/stress/ab-summary.mjs <log>         # resumo do A/B
node poc/screenshare-ws/stress/probe-long-session.mjs 30    # D8: sessão longa (memória, deriva da sincronia)
bash poc/screenshare-ws/stress/run-all.sh                   # regressão COMPLETA em sequência (~1 h; Git Bash)
node poc/screenshare-ws/stress/probe-viewer-idle.mjs 120  # espectador oculto × transmissão parada (os "93 reconectes")
node poc/screenshare-ws/stress/run-stress.mjs           # bateria de estresse (ver stress/README.md)
node poc/screenshare-ws/stress/run-network.mjs          # Fase C: cenários de rede (~20 min)
```

Configuração local opcional (fora do Git): `poc/screenshare-ws/dist/poc-config.json` com
`publicUrl` (túnel) e `discordClientId` (app de TESTE). Teste sem captura: `/share?fake=1#room=…&key=…`.

Variáveis de ambiente (opcionais): `POC_PUBLIC_URL` (endereço do link de transmissão, ex.: `http://localhost:5190`),
`POC_DISCORD_CLIENT_ID` e **`POC_DISCORD_CLIENT_SECRET`** (segredo do app de TESTE, só na máquina; liga a identidade
Discord, ID1–ID3; sem ele tudo funciona com "não verificado").

Variáveis só de teste: `POC_PACED=0` (servidor de teste sem a D6 c, para comparação A/B) e `POC_BROWSER=<caminho>`
(roda o mesmo harness em outro Chromium, ex.: Brave, sempre com perfil temporário).

**Modo silencioso (`POC_SILENT`, ligado por padrão):** nenhum teste automatizado toca som nas caixas, inclusive a
captura real de aba (supressão da reprodução local na captura + ganho 0 no fim do áudio do espectador). O critério de
tempo da claquete real só é avaliado com `POC_SILENT=0` (limite medido; ver o documento), sem
nenhum critério alterado. `POC_SILENT=0` volta ao comportamento antigo. Prova física: `bash
poc/screenshare-ws/stress/silent-check.sh <saída.json> <comando>` (medidor de som do Windows). Detalhes e
classificação dos testes: `MODO-SILENCIOSO.md`.

**Protocolo binário:** v2 = quadro de vídeo (24 bytes de cabeçalho), v3 = pacote de áudio (24 bytes), **v4 = pedaço de
um quadro v2** (8 bytes: versão, último, índice, id do quadro; D6 c). Detalhes, remontagem e cadência:
`PHASE-D3-D8-ID.md`, seção D6.

**Protocolo (Phase D · ID2):** o transmissor abre `/ws?room=…&role=publisher` SEM segredos na URL e manda na 1ª
mensagem `{type:'hello', key, owner, name, resume?, grant?}`. Chave/retomada/autorização na query são recusadas.

Relatório geral: `FINAL-PROJECT-REPORT.md` · resultados por etapa: `PHASE-D2.md`, `PHASE-D3-D8-ID.md` ·
testes manuais restantes: `ROTEIRO-MANUAL-FINAL.md`.
