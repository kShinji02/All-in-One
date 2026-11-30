# All-in-One Screen Share PoC (WebSocket + WebCodecs) — Relatório final

Data: 2026-11-28 · Escopo: `poc/screenshare-ws/` (e a PoC A em `poc/screenshare/`, só como regressão).
Nada de produção foi alterado (seção 10). Nenhum commit, push ou deploy.

## 1. Resumo executivo

**Tecnicamente concluído e validado automaticamente, com limitações documentadas. NÃO está 100% validado:** faltam os
testes manuais da rodada única (`ROTEIRO-MANUAL-FINAL.md`, 15 testes: M2–M16), e a identidade real no Discord depende
de configuração externa feita por você.

Nesta rodada final:
- **D6 (c) — fragmentação cadenciada implementada nos dois sentidos** (transmissor → servidor → espectador), com
  remontagem validada no servidor e no espectador, e comparação A/B no código final: com o espectador limitado, os
  cortes de áudio foram de **3,1 → 0,0** (5 Mbps) e **2,2 → 0,3** (2 Mbps) por transmissão a cada 40 s, e o vídeo
  melhorou junto (mais FPS, menos latência). Na queda brusca da subida, o minuto seguinte foi de **3,7 → 0,7** corte,
  dentro da meta em **5 de 6** execuções — não em todas (seção 8).
- **Uma regressão real de vídeo, criada pela própria D6 (c), foi encontrada pela regressão completa e corrigida** (o
  ritmo do ACK limitava a cadência a ~17–20 fps sem nenhum congestionamento; seção 9).
- **Roteiro M2 corrigido** (a aba que gera o link não assiste à própria transmissão): procedimento de duas abas em
  todos os testes aplicáveis, com e2e próprio. O 1º M2 ficou registrado como **execução inválida**, sem falha de código.
- Painel com os contadores reais de fragmentação e remontagem; diagnóstico novo que separa o atraso do áudio em
  rede × decodificação × saída.

### Estado das etapas

Legenda: **I** = implementado · **VA** = validado automaticamente · **VM** = validado manualmente · **B** = bloqueado
por dependência externa · **P** = pendente.

| Etapa | I | VA | VM | Pendente / bloqueado |
|---|---|---|---|---|
| B — telas por WebSocket + WebCodecs, até 4 transmissões | ✔ | ✔ | ✔ (fases anteriores) | — |
| C — congestionamento, camadas, ciclo de vida, painel | ✔ | ✔ | ✔ (fases anteriores) | — |
| D0 — diagnósticos (Edge e Discord) | ✔ | ✔ | ✔ | — |
| D1 — protocolo de áudio v3 e repasse | ✔ | ✔ | — (não depende de pessoa) | — |
| D2 — áudio do sistema no transmissor | ✔ | ✔ | parcial: A1, A3, aba no Brave, **M1/A4** aprovados; A2 com ressalva | **P:** M5–M10 (C7, ciclo de vida, Brave janela/tela) |
| D3 — reprodução | ✔ | ✔ | — | **P:** M3, M11, M12 |
| D4 — sincronização A/V | ✔ | ✔ (sintético e captura real) | — | **P:** M2, M13 (ouvido + rede real) |
| D5 — microfone | ✔ | ✔ (microfone falso do Chromium) | — | **P:** M4 (microfone e diálogo reais) |
| **D6 — congestionamento + fragmentação cadenciada (c)** | ✔ | ✔ (A/B no código final) | — | meta da queda brusca da subida em 5/6, não em todas (registrado); D6 (d) **não implementada por decisão medida** |
| D7 — painel de métricas e alertas | ✔ | ✔ | — | — |
| D8 — eco, segundo plano, ciclo de vida, sessão longa | ✔ | ✔ | — | **P:** M7, M14, M16 |
| ID1–ID3 — identidade, autorização de uso único, interface | ✔ | ✔ (Discord simulado) | — | **B:** M15 precisa do segredo do app de teste e do Portal (feitos por você) |

## 2. Etapas concluídas (implementação + validação automática)

| Fase | Entrega | Onde |
|---|---|---|
| B | telas por WebSocket + WebCodecs, grade de até 4 | `README.md` |
| C | ACK, janelas, camadas L1T3, escada de qualidade, segundo plano, ciclo de vida, painel; cenários N1–N11 | `CONGESTIONAMENTO.md` |
| D0 | verificações reais no Edge e no Discord desktop | `D0-RESULTADOS.md` |
| D1 | protocolo v3 e repasse de áudio no servidor | `PHASE-D1-PLAN.md` §13 |
| D2 | áudio do sistema no transmissor | `PHASE-D2.md` |
| D3–D8, ID1–ID3 | reprodução, sincronia, microfone, congestionamento + fragmentação, painel, casos de borda, identidade | `PHASE-D3-D8-ID.md` |

## 3. Etapas que permanecem pendentes

- **Testes manuais M2–M16** (seção 13) — dependem de você: ouvido, diálogo do navegador, microfone, Brave, Discord,
  outras pessoas.
- **Bloqueado por dependência externa:** M12–M16 precisam de um endereço público mapeado no Developer Portal (feito por
  você). Em 29/11/2026 há um túnel seu no ar, e o servidor da porta 5190 responde por ele (página, configuração e
  WebSocket conferidos); falta o mapeamento no Portal; M15 precisa ainda do `POC_DISCORD_CLIENT_SECRET` do app de teste (definido por você).
- **D6, queda brusca da subida:** a meta (≤ 1 corte/min depois da transição) foi atingida em 5 de 6 execuções; o teste
  `e2e/audio-congestion` continua `todo`, com o critério intacto.

## 4. Arquitetura final, fluxos e protocolo

**Componentes:** transmissor (página `/share`, navegador comum), servidor Node (`server.mjs`, só repassa; não grava nem
inspeciona mídia), espectador (página `/`, dentro da Activity ou no navegador), painel local (`/painel`).

**Fluxo de transmissão:** `getDisplayMedia` (tela, janela ou aba, com áudio do sistema) e, opcionalmente, o microfone
→ `VideoEncoder` (VP8, camadas L1T3, qualidade adaptativa) e `AudioEncoder` (Opus 48 kHz, 20 ms) → controle da subida
(portão antes de codificar pela janela de dados em trânsito; com áudio: janela pela vazão entregue, fila-alvo de 120 ms
e **fila cadenciada em pedaços**) → um WebSocket por transmissão (1ª mensagem `hello`; nenhum segredo na URL).

**Fluxo de recepção:** servidor → por espectador: teto de camadas, janela de admissão, **fila cadenciada**, áudio com
prioridade (crédito próprio, nunca na fila do vídeo) → um WebSocket por espectador → remontagem dos pedaços →
`VideoDecoder` e `AudioDecoder` → áudio num AudioWorklet (buffer por fonte, D adaptativo 60–400 ms, mixer com rampa de
5 ms) → vídeo apresentado no relógio do áudio (fila de até 8 quadros / 450 ms).

**Protocolo binário (little-endian):**

| Versão | Mensagem | Cabeçalho |
|---|---|---|
| 2 | quadro de vídeo | 24 bytes: versão, chave/camada, transmissão, seq, captura (ms, relógio do servidor), timestamp (µs) |
| 3 | pacote de áudio | 24 bytes: versão, fonte (1 sistema / 2 microfone), transmissão, seq, captura, timestamp |
| **4** | **pedaço de um quadro v2** (D6 c) | 8 bytes: versão, bit "último", índice do pedaço, id do quadro; depois a fatia seguinte do v2 original |

**Fragmentação cadenciada (D6 c):** com áudio na transmissão, o vídeo vai para uma fila e sai em pedaços de até 16 KB
só enquanto os bytes em trânsito cabem na janela da cadência; o áudio passa entre os pedaços.

```
janela da cadência = max(32 KB, vazão entregue × 1,25 × (25 ms + min(RTT mínimo, 100 ms) + 10 ms))
```

ACK a cada 25 ms nos dois sentidos quando a cadência está ligada (adiado para o fim do intervalo quando pulado).
Negociação: o servidor anuncia `fragments` no `welcome`; o espectador declara `caps.frag`. Espectadores antigos e só de
vídeo recebem exatamente o protocolo anterior.

**Remontagem no servidor (subida):** um quadro incompleto por conexão de transmissor; teto de 1 MB por quadro;
pedaço fora de ordem, outro id, v2 no meio, ou incompleto há mais de 2 s → descartado inteiro (nunca repassado pela
metade); o quadro remontado passa pelas mesmas verificações de um v2 (inclusive o id da transmissão desta conexão:
outro id fecha com `wrong_stream`). O espectador aplica as mesmas regras (teto de 4 MB).

**Estratégia de congestionamento (resumo):** Fase C (janelas por ACK, camadas, escada de qualidade, segundo plano) +
D6 (a/b: prioridade do áudio, escada de bitrate do áudio 96 → 64 → 48 → 32 kbps mono, D que segura depois de atrasos) +
D6 (c: fila cadenciada em pedaços). Detalhes e medições: `PHASE-D3-D8-ID.md`, seção D6.

## 5. Arquivos alterados nesta rodada (só em `poc/screenshare-ws/`)

**Novos:**
- `test/fragments.test.mjs` (8 testes do protocolo de pedaços, remontagem, cadência, painel);
- `e2e/independent-viewer.e2e.mjs` (fluxo de duas abas do roteiro), `e2e/fragments.e2e.mjs` (pedaços no navegador real);
- `stress/probe-uplink-drop.mjs` (queda da subida), `stress/diag-late.mjs` (decomposição do atraso),
  `stress/probe-d-trace.mjs` (rastro de D), `stress/ab-d6c.sh`, `stress/ab-claquete.sh`, `stress/ab-summary.mjs` (A/B),
  `stress/check-d6c.sh` (verificação dirigida depois de mudar a cadência).

**Alterados:**
- `server.mjs`: fila cadenciada por espectador (`pumpVideo`, `pacedFor`, `paceWindow`, `dropQueued`), remontagem da
  subida (v4), ACK rápido e adiado ao transmissor, `fragments` no `welcome`, `caps` do espectador, RTT mínimo;
- `src/viewer.js`: remontagem v4, `caps`, ACK rápido/adiado só com cadência anunciada, métricas de pedaços,
  diagnóstico (chegada do áudio e tarefas longas);
- `src/publisher.js`: fila cadenciada da subida (`pumpUp`), métricas de pedaços;
- `src/audio/player.js`: registro de pacotes atrasados e da latência do decodificador (diagnóstico);
- `src/audio/sync.js`: D segura 30 s também depois de um atraso isolado;
- `monitor.mjs`, `src/painel.js`: contadores de fragmentação e remontagem;
- testes: `test/audio-sync.test.mjs`, `e2e/audio-capture.e2e.mjs` (vazão do vídeo ≥ 45 quadros em 2 s),
  `e2e/audio-congestion.e2e.mjs` (texto do `todo`), `e2e/real-capture.e2e.mjs` (A/B);
- harness: `stress/browser.mjs` (`POC_BROWSER`), `stress/server-child.mjs` (`POC_PACED`), `stress/run-network.mjs`
  (decomposição do atraso), `stress/run-all.sh`, `stress/run-e2e.sh`;
- documentos: `ROTEIRO-MANUAL-FINAL.md`, `PHASE-D3-D8-ID.md` (D6 e D7), `README.md`, este relatório.

Rodadas anteriores (D2–D8, ID): lista completa em `PHASE-D3-D8-ID.md` e no histórico deste relatório (seção 9).

## 6. Resultado de cada suíte automatizada

Regressão final completa no código definitivo (`stress/run-all.sh`, uma suíte por vez, Edge sem janela), 2026-11-28
18:03–18:43. Registro: `stress-results/regressao-final.log` (+ `.full`).

| Suíte | Resultado |
|---|---|
| Unitários (`test/`: servidor, ciclo de vida, controle, monitor, D0, protocolo de áudio, **fragmentação (8)**, base de tempo, sincronia, C7, alertas, identidade, vivacidade) | **151/151** |
| e2e ciclo de vida · painel · segundo plano (Fase C) | **8/8 · 4/4 · 5/5** |
| e2e D2 `audio-capture` · `c7-detector` | **11/11 · 7/7** |
| e2e D3/D4 `audio-playback` · D3 `audio-autoplay` | **8/8 · 2/2** |
| e2e D5 `audio-mic` · D8 `audio-background` | **7/7 · 1/1** |
| e2e D6 `audio-congestion` | **1/1 + 1 `todo`** (queda brusca da subida: meta ≤ 1 corte/min em 5 de 6 execuções; critério mantido) |
| e2e captura real `real-capture` | **2/2** |
| e2e roteiro M2 `independent-viewer` · D6 (c) `fragments` | **3/3 · 1/1** |
| e2e ID `identity` · PoC A | **4/4 · 8/8** |
| Estresse A + resiliência (`run-stress`) | **9/10 ok** + 1 informativo. **Falhou:** "transmissor fecha a aba sem encerrar" — a remoção funcionou (20 ms), mas T1 estava a 24,3 fps (limite 25) logo depois do teste anterior; cenário só de vídeo (a D6 c não atua). Mesma falha intermitente de 26/11; na rodada anterior, 25,3 fps (passou) |
| Rede só vídeo N1 · N4 · N5 · N11 | dentro do histórico: N1 p95 14–15 ms; N4 2,6–5,4 fps, p95 ≤ 419 ms, recuperação 8 s; N5 recuperação 7 s; N11 V1 30 fps a ~21 ms |
| Rede com áudio N1A · N5A · N3A · N4A · N10A | **0–1 corte por transmissão** em 40 s; N3A e N4A **0**; A/V \|p95\| ~6 ms (N4A até 31,8 numa transmissão) |
| Sessão longa de 15 min | deriva da claquete **−1 ms**, A/V +0,1 ms; **1 corte** depois do 1º minuto; heap do espectador em serra 3,4–21 MB, voltando a 3–7 MB a cada coleta (sem vazamento); RSS do servidor +6 MB |
| Espectador oculto × transmissão parada | 120 s: **0 reconexões, 0 encerramentos** |
| Queda brusca da subida (`probe-uplink-drop`) | transição 7 cortes; **minuto seguinte 0**; 14 pedaços, 0 descartados |
| Brave (mesmo harness) | ver a seção 8 |

**Intermitências observadas no dia, sem relação com a D6 (c)** (medidas com e sem a cadência): cortes de partida no 1º
teste do `audio-playback` (1 de 4 nos dois braços, antes da correção nº 29; 0 de 4 depois); a falha do estresse acima.

## 7. Comparação A/B da D6 (c)

Método, tabelas completas e o descarte justificado de duas baterias anteriores: `PHASE-D3-D8-ID.md`, seção D6.
Código final, 3 rodadas alternadas por braço, mesmas condições:

| Cenário | Sem D6 (c) | Com D6 (c) |
|---|---|---|
| N3A (espectador 5 Mbps) · cortes/transmissão (média) | 3,1 | **0,0** |
| N3A · chegada do áudio p95 | 145–238 ms | **59–62 ms** |
| N3A · vídeo (fps · p95) | 16,3 · 366 ms | **18,9 · 274 ms** |
| N4A (2 Mbps) · cortes/transmissão (média) | 2,2 | **0,3** |
| N4A · chegada do áudio p95 | 144–206 ms | **112–125 ms** |
| N4A · vídeo (fps · p95) | 4,6 · 382 ms | **6,5 · 352 ms** |
| N4A · A/V \|p95\| | 7,4 ms | 29,5 ms (pior; < 80) |
| Queda da subida · transição (4 s) | 9,7 | 7,7 |
| Queda da subida · minuto seguinte | 3,7 (3 · 5 · 3) | **0,7 (0 · 1 · 1)**; + e2e: 0 · 0 · 2 |
| Pedaços perdidos na remontagem | — | 0 |

Claquete pela captura real de aba (Edge sem janela, local), 5 + 5 execuções antes das correções da D4 (nº 29 e 30):
**com** a D6 (c) \|p95\| 31,8 · 40,7 · 36,9 · 21,5 · 240,8 ms; **sem** ela 30,8 (2 pares) · 210,3 · 15,0 · 193,7 ·
36,3 ms — a variação aparecia nos dois braços e vinha do defeito nº 29 (não da cadência). Depois das correções da D4
(com a D6 c): 27,5 · 28,2 · 22,2 · 35,5 ms (4 de 4 dentro da meta).

**Validade do A/B depois das correções da D4:** as correções nº 29 e 30 estão no espectador e valem igualmente nos
dois braços (não mudam o transporte); a comparação acima continua sendo a do transporte. Os números absolutos de A/V
e de D dos cenários de rede do A/B são de antes delas; os da regressão final (seção 6) são de depois.

## 8. Resultados de desempenho

| Medida | Resultado | Meta do plano |
|---|---|---|
| Claquete sintética (Edge, local) | mediana −2,2 ms, \|p95\| **5,4 ms** (regressão final); 3 execuções avulsas: 7,9–11,8 ms | \|p95\| ≤ 40 ms |
| Claquete pela captura REAL de aba | mediana −17,2 ms, \|p95\| **23,1 ms** (regressão final); 4 avulsas: 22,2–35,5 ms | \|p95\| ≤ 40 ms |
| Espectador independente (fluxo do M2), claquete real no painel | 8 pares, \|p95\| **25,4 ms** (mediana −20 ms) | ≤ 80 ms (rede real) |
| Rede estável, 3–4 transmissões com áudio (N1A, N10A) | 0–1 corte por transmissão em 40 s (simultâneo, decodificador da página); A/V \|p95\| ~6 ms; D ~93 ms | 0 cortes/min |
| Espectador a 5 Mbps (N3A) e 2 Mbps (N4A) | seção 7 + regressão final: 0 cortes nas 6 transmissões; chegada do áudio p95 58 / 117 ms | ≤ 1 corte/min |
| Queda brusca da subida | seção 7 + regressão final: transição 7, minuto seguinte 0 | ≤ 1 corte/min depois da transição |
| Sessão longa de 15 min | deriva da claquete −1 ms; A/V +0,1 ms; 1 corte depois do 1º minuto; heap em serra sem vazamento; RSS +6 MB | sem deriva; memória estável |
| Espectador oculto × transmissão parada ("93 reconectes") | 0 reconexões, 0 encerramentos em 120 s | 0 reconexões |
| Reconexão do transmissor | sincronia recuperada em 0,32–0,45 s (rodada anterior) | ≤ 2 s |
| Segundo plano com áudio | 50 pac/s, 0 cortes; vídeo a 7,7 fps | áudio contínuo; vídeo a 7,5 fps |
| Microfone · áudio do sistema | 50 pac/s, ~42 kbps · 50 pac/s, ~106 kbps | ≤ 130 kbps por transmissão |

**Brave (mesmo harness, perfil temporário):** 8 suítes e2e no Brave sem janela (`stress/run-brave.sh`, registro `stress-results/brave.log`): ciclo de vida 8/8,
painel 4/4, microfone 7/7, `independent-viewer` 3/3 (claquete no painel \|p95\| 22,3 ms), `fragments` 1/1 (116 pedaços
→ 58 quadros em cada sentido, 0 descartados, vídeo a 28,5 fps), `real-capture` 2/2 (claquete real \|p95\| 26,1 ms).
**Duas falhas:** `audio-capture` 10/11 — o teste exige `browser: 'edge'` (escrito para o Edge; o Brave é identificado
de outro modo), não é defeito; `audio-playback` 7/8 — a claquete sintética teve 1 par isolado de −91 ms (mediana
2,8 ms; a sincronia contínua \|p95\| 9,5 ms), registrado sem repetição. A validação real do Brave é a dos M8–M11.

## 9. Problemas encontrados e resolvidos

**Nesta rodada:**

| # | Problema medido | Correção |
|---|---|---|
| 17 | **M2 sem medição:** o roteiro mandava assistir na mesma aba que gerou o link (o espectador não assiste à própria transmissão, por projeto) | procedimento de duas abas (G e E) em M2, M3, M4, M6, M7 e no Discord; `e2e/independent-viewer` |
| 18 | Fila do TCP à frente do áudio com o espectador limitado (chegada p95 ~150–300 ms) | **D6 (c)**: fila cadenciada em pedaços, nos dois sentidos |
| 19 | 1ª cadência pela janela de ADMISSÃO: fila fixa à frente do áudio (N3A/N4A: 10–15 cortes) | janela própria da cadência |
| 20 | Janela da cadência com o termo de 100 ms do ACK: ~180 ms de fila a 5 Mbps | ACK a 25 ms com a cadência; folga 1,25 |
| 21 | **Regressão de vídeo da própria D6 (c):** ~17–20 fps sem congestionamento (ACK pulado só saía no temporizador de 100 ms) | ACK adiado ao fim do intervalo; fila esvaziada quando a cadência acaba; e2e exige a vazão |
| 22 | A/B inválido: o ACK rápido valia também no braço "sem" | o ACK só acelera com a cadência anunciada pelo servidor; A/B refeito |
| 23 | D descia logo depois de um atraso isolado e o próximo pico pegava D baixo | D segura 30 s também depois de atraso isolado |
| 24 | Remontagem: quadro incompleto expirado, v2 no meio, quadro gigante | descartes explícitos, tetos de 1 MB (servidor) e 4 MB (espectador), contadores no painel |
| 25 | Teste do e2e exigia pedaços num conteúdo (claquete) cujos quadros raramente passam de 16 KB (intermitente) | confere o acordo da cadência; os pedaços reais são medidos em `e2e/fragments` |
| 26 | **Memória:** os registros de diagnóstico novos (limitados, mas grandes) levaram o heap do espectador a +20,1 MB em 15 min (antes, +3,1 MB) | diagnóstico desligado por padrão; os testes o ligam (`window.__poc.diag.enable()`) |
| 27 | Tentativa de aumentar a janela da cadência pela "capacidade" medida (para o clarão da claquete sair mais rápido) | **revertida pela medição:** devolvia fila à frente do áudio (N3A: chegada p95 60 → 111 ms; queda da subida pior) |
| 28 | A espera de D depois de atraso isolado (nº 23) segurava D ~132 ms por 30 s depois de um corte de partida, numa rede local estável | a espera não vale nos primeiros 10 s de áudio |
| 29 | **Defeito antigo da D4 (achado nesta rodada):** na partida, saídas do decodificador de áudio que chegavam antes do worklet retornavam sem consumir a fila de capturas; todas as seguintes ficavam N × 20 ms defasadas, para sempre (claquete sintética com −105 a −332 ms constantes; a sincronia contínua não via, porque usava a mesma associação errada). Aparecia nos dois braços do A/B | a fila é consumida antes de qualquer retorno. Depois: claquete sintética com desvio estável; D local caiu de ~113 para ~93 ms (a associação errada inflava a "necessidade" medida) |
| 30 | Sem a defasagem aleatória, apareceu um viés consistente de vídeo adiantado (claquete sintética −22 a −29 ms; captura real −38 a −43 ms, fora da meta de 40) | regra de apresentação calibrada: desenha 15 ms DEPOIS de o áudio audível chegar à captura do quadro (o plano dizia 8 ms antes). Depois: sintética \|p95\| 8–12 ms; captura real 4 de 4 dentro da meta (22–36 ms). A sincronia contínua do painel é relatada em relação a esse alvo (coincide com a claquete) |

**Rodadas anteriores (mantidos):** 93 reconectes (ping do protocolo), C7 inválido, timestamp sintetizado do
AudioEncoder, caminho de saída fora de D, trilha no relógio da página, rajada na partida, DTX no microfone, janela do
vídeo na queda de banda, D esquecendo picos, segundo plano, segredos na URL, descarte do A2 sem causa, teste do painel
dependente do relógio, piso da janela do espectador, fila de apresentação de 300 ms, relatório de rede sem áudio
(detalhes e medições: `PHASE-D3-D8-ID.md`).

## 10. Limitações restantes

- **Queda brusca da subida:** 6–10 cortes nos 4 s da transição (a banda cai à metade de uma vez; o que já está na rede
  espera) e, no minuto seguinte, ≤ 1 em 5 de 6 execuções (não em todas).
- **D6 (d) — WebSocket só de áudio: não implementado, por decisão medida.** Com a cadência, a fila à frente do áudio já
  é pequena; num gargalo FIFO real um 2º TCP espera na mesma fila; o proxy de teste limita cada conexão separadamente
  e daria um ganho falso. Só ajudaria com perda/retransmissão, que o proxy não simula.
- **Rede limitada:** com a cadência, a diferença A/V \|p95\| em 2 Mbps ficou ~30 ms (sem ela, ~7 ms); dentro do alerta.
- **Partida do áudio — corrigida em 29/11/2026.** Havia 1–3 cortes nos primeiros ~2 s, em ~1 de 4 execuções: D começava
  em 120 ms (valor do plano), e a decodificação + saída, ainda frias, levavam ~115–127 ms. O D inicial passou a **150 ms**
  (`src/audio/sync.js`); depois ele desce sozinho, 10 ms a cada 2 s. Com isso, o `e2e/audio-playback` passou em 4 de 4
  execuções, com **0 cortes na partida**, D ≤ 120 ms em rede estável e claquete \|p95\| 6–10 ms. Os critérios não mudaram. O
  custo são 30 ms a mais de atraso nos primeiros segundos de cada transmissão e depois de cada reconexão.
- **Claquete pela captura real de aba sem janela (local):** variação entre execuções — um par isolado de ~150–240 ms
  ou um desvio constante numa execução —, **com e sem a D6 (c)** (código final: 2 de 5 fora da meta de 40 ms com a
  cadência, 3 de 5 sem ela; de manhã, 1 de 6). Não é da cadência; a medida definitiva é o M2/M13 (captura e
  alto-falante reais).
- **Decodificador de áudio da página:** picos de 40–170 ms (p95 ~40–80 ms) entram em D; não é transporte.
- **Saída de som nos testes:** o navegador sem janela não tem alto-falante; a latência do dispositivo real só entra nos
  testes manuais.
- **Microfone sem DTX:** 32 kbps contínuos (desvio medido do plano).
- **Identidade:** sem o segredo do app de teste, tudo funciona como "não verificado"; sem token de bot, a participação
  na instância não é verificada (a identidade é).
- **Áudio de janela:** depende do navegador e do sistema; sem trilha, o transmissor avisa e manda só o vídeo.
- **WebRTC e WebTransport** continuam fora (restrições do Discord identificadas no D0); tudo é WebSocket.
- **Interface:** provisória. `dist/poc-config.json` aponta para o túnel atual (29/11/2026,
  `decent-lead-pci-northeast.trycloudflare.com`); túneis rápidos mudam de endereço a cada reinício, então o servidor é
  iniciado com `POC_PUBLIC_URL` igual ao túnel em uso.

## 11. Situação da integração com o Discord

- Activity carregada no cliente desktop (D0): autoplay permitido; áudio continua em segundo plano; WebSocket e
  WebCodecs disponíveis; WebRTC/WebTransport indisponíveis no proxy do Discord.
- Identidade (ID1–ID3) implementada e testada com o Discord **simulado**; a troca real depende do segredo do app de
  teste e do mapeamento de URL no Developer Portal, feitos por você. Nada no Portal ou em credenciais foi tocado.
- Testes reais no Discord pendentes: M12–M16.

## 12. Endereços locais (servidor em `http://localhost:5190`)

| Página | Endereço |
|---|---|
| Espectador | `http://localhost:5190/` |
| Transmissor | `http://localhost:5190/share#…` (gerado por "Compartilhar minha tela") |
| Painel | `http://localhost:5190/painel` (só local) · dados: `http://localhost:5190/poc-api/painel/estado` |
| Diagnóstico de captura (C0–C7) | `http://localhost:5190/diagnostico/captura` |
| Diagnóstico dentro do Discord | `http://localhost:5190/diagnostico/activity` |
| Tom de teste | `http://localhost:5190/diagnostico/tom?f=1300` |
| Claquete (sincronia A/V) | `http://localhost:5190/diagnostico/claquete` |

**Execução local:** `node poc/screenshare-ws/build.mjs` e `node poc/screenshare-ws/server.mjs` (porta 5190); opcional
`POC_PUBLIC_URL=http://localhost:5190`; para a identidade, `POC_DISCORD_CLIENT_SECRET` (definido por você). Testes:
`README.md` § Rodar; tudo de uma vez: `bash poc/screenshare-ws/stress/run-all.sh` (Git Bash, ~1 h 20 min).

**Solução de problemas:**

| Sintoma | O que fazer |
|---|---|
| Não vejo nem ouço a minha própria transmissão | esperado na aba que gerou o link: assista numa aba E (digite o endereço) |
| Sem som | clique em "Ativar áudio"; confira "Silenciar tudo" e o mudo da regra anti-eco |
| "a fonte escolhida não trouxe áudio" | marque o áudio no diálogo; janelas podem não ter áudio |
| Transmissor "Link inválido" | o servidor foi reiniciado (a chave da sala muda): gere o link de novo |
| Abriu no navegador errado | copie e cole o link |
| Cortes de áudio com rede ruim | esperado no limite da banda (seção 10); o painel mostra os cortes, as filas e os pedaços |
| "não verificado" | sem o segredo do app de teste, ou o link expirou (60 s, uso único) |

**Documentos:** `FINAL-PROJECT-REPORT.md` (este), `ROTEIRO-MANUAL-FINAL.md`, `PHASE-D3-D8-ID.md` (D3–D8, ID, D6 c e o
protocolo de fragmentação), `PHASE-D2.md`, `PHASE-D-AUDIO-PLAN.md`, `README.md`, `CONGESTIONAMENTO.md`,
`D0-RESULTADOS.md` — todos em `C:\Projetos\All-in-One\poc\screenshare-ws\`.

## 12-A. Modo silencioso dos testes automatizados (29/11/2026)

Detalhes completos estão em `MODO-SILENCIOSO.md`.

- **Padrão:** `POC_SILENT` ligado. Nenhum teste automatizado toca som nas caixas; com `POC_SILENT=0`, volta o
  comportamento antigo.
- **Testes sem captura real:** `--mute-audio`, como antes.
- **Captura real de aba** (`real-capture`, `independent-viewer`): `suppressLocalAudioPlayback` na captura e ganho 0
  no fim do áudio do espectador. A página-fonte da claquete não é alterada.
- **Prova física:** o medidor de sessões de áudio do Windows (`stress/silent-check.sh`) roda em cada passo dos scripts
  de regressão. Em todas as execuções desta rodada, Edge e Brave, ficou com 0 som e pico 0.
- **Limite medido:** com a supressão, a aba-fonte toca num destino virtual do Chromium, de relógio irregular. A
  claquete real teve pares atípicos de 100–170 ms em cerca de metade das execuções. Por isso, em modo silencioso:
  - os critérios de tempo da claquete real (|p95| ≤ 40 ms no real-capture e claqueteAbsP95Ms ≤ 80 ms no M2) ficam
    marcados `skipped` com "exige POC_SILENT=0";
  - os critérios não foram alterados;
  - o restante dos dois testes continua conferido em silêncio.
- **Para validar o tempo real da claquete:** `POC_SILENT=0 node --test …/real-capture.e2e.mjs` (com bipes).
- **Descartado:** o mudo por sessão no mixer do Windows. O Windows guarda esse mudo por executável, e ele afetaria o
  Edge do usuário. O estado foi restaurado e conferido.
- **Correção de teste à parte:** `test/fragments.test.mjs` 7 lia um retrato do painel que podia estar velho; agora a
  leitura começa depois da remontagem. Ele falhou 2 vezes sob carga antes da correção e 1 vez durante a rodada e2e;
  depois, 5 de 5 passaram.

## 13. Testes manuais restantes — lista única

**`ROTEIRO-MANUAL-FINAL.md`**: 15 testes (M2–M16) em 3 partes (Edge, Brave, Discord Activity), cada um com objetivo,
preparação, passo a passo, resultado esperado, critério de aprovação e a evidência a enviar; o procedimento de duas
abas vale em todos os casos aplicáveis; as dependências externas estão marcadas ([Portal], [Segredo]).

- Não repetir: A1, A3, a aba no Brave e **M1** (aprovados); A2 fica com a ressalva.
- Nenhuma implementação nova invalidou os testes aprovados: as restrições de captura e o caminho do `getDisplayMedia`
  não mudaram (a D6 c só muda o transporte depois do codificador).

| Passo | Resultado | Evidência |
|---|---|---|
| **M1 · A4 — fonte sem áudio (Edge)** | **APROVADO** (2026-11-28) | Transmissão nº 2 ("FaeL", 09:48:29), Edge, aba, VP8 720p30; seis leituras do painel entre 09:50:15 e 09:50:34: `audioState: missing` nas seis; `server.audio` nulo e espectador com `audio: subscribed false`; vídeo no servidor 29,6–31 fps, 1,4–1,8 Mbps, último quadro 12–27 ms; no espectador 29,5–30,5 fps decodificados/pintados, p95 20–24 ms. Uma leitura isolada de 15 fps decodificados às 09:50:18 (servidor a 29,9 fps), normalizada nas quatro seguintes |
| M2 · claquete real (Edge), 1ª execução | **EXECUÇÃO INVÁLIDA** (não é falha do código; sem medição válida) | Transmissão nº 3 (13:00:44): vídeo chegando (~27–31 fps), mas sem áudio ("Incluir o áudio" desmarcado) e com 0 assinantes. O link foi gerado na mesma aba que deveria assistir; o espectador reconhece a própria transmissão e, por projeto, não a assina |
| M2–M16 | **pendentes** (M2 a repetir com o procedimento de duas abas) | — |

| ID | Ambiente | Depende de |
|---|---|---|
| M2 claquete real · M3 volume/mudo · M4 microfone · M5 C7 · M6 ciclo de vida · M7 oculto 7 min | Edge | M4: um microfone |
| M8 janela · M9 tela inteira · M10 C7 · M11 espectador | Brave | — |
| M12 áudio · M13 claquete · M14 eco · M15 identidade · M16 segundo plano | Discord Activity | [Portal] + 2–3 pessoas; M15 também [Segredo] |
