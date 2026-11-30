# Fase C — Controle de congestionamento adaptativo

## 1. Diagnóstico (antes da Fase C)

### Caminho de um quadro e onde ele pode esperar

| # | Etapa | Fila | Visível para o código? |
|---|---|---|---|
| 1 | Captura (`MediaStreamTrackProcessor` ou fonte sintética) → ritmo por agenda | 1 quadro | sim |
| 2 | `VideoEncoder` | `encodeQueueSize` (limite 2) | sim |
| 3 | `ws.send` no navegador do transmissor | `bufferedAmount` (limite 1 MB) | sim |
| 4 | **TCP do SO do transmissor → internet → túnel → proxy do Discord** | buffers do SO e dos intermediários (vários MB) | **não** |
| 5 | Servidor: repasse para cada espectador | `bufferedAmount` do Node (limite 2,4 MB) | sim |
| 6 | **TCP do SO do servidor → internet → proxy → SO do espectador** | buffers do SO e dos intermediários | **não** |
| 7 | `VideoDecoder` do espectador | `decodeQueueSize` (limite 4) | sim |
| 8 | Canvas → pintura (`requestAnimationFrame`) | 1 quadro | sim |

A bateria anterior mostrou o problema: com 4 Mbps para ~10 Mbps assinados, a fila 5 parou em ~480 KB, mas a
latência chegou a 4–8 s. O atraso ficou nas filas 4 e 6, invisíveis. O `bufferedAmount` não serve como sinal
de congestionamento sozinho.

### O que dá para medir de verdade

- **Bytes em trânsito ponta a ponta (ACK de aplicação).** Quem recebe informa periodicamente quantos bytes já
  recebeu. Enviados − confirmados = tudo o que está nas filas 3 a 6, inclusive nos buffers do SO, do túnel e do proxy.
  É a medição central desta fase.
- **Vazão entregue.** É a variação dos bytes confirmados por segundo: uma medição real do que a conexão está entregando.
- **Atraso de chegada.** Cada quadro leva o horário de captura no relógio do servidor (sincronizado por ping). No servidor,
  `agora − captura` = codificação + subida. O valor absoluto tem erro de ±RTT/2, mas o **aumento** sobre o mínimo
  recente é o atraso de fila e é confiável.
- **CPU de codificação.** `encodeQueueSize` e quadros capturados × codificados.
- **CPU de decodificação.** `decodeQueueSize` e o tempo de decodificação, no espectador.

### Como diferenciar a causa

| Sintoma | Causa | Quem reage |
|---|---|---|
| fila do codificador cheia; capturados > codificados | **CPU do transmissor** | transmissor reduz FPS/resolução |
| bytes em trânsito do transmissor ↑, atraso de chegada no servidor ↑ | **subida (rede) do transmissor** | transmissor reduz o bitrate (para todos; é o link dele) |
| bytes em trânsito servidor → espectador X ↑ | **descida (rede) do espectador X** | servidor reduz **só para X** (camadas temporais) |
| fila do decodificador de X cheia, rede de X normal | **CPU do espectador X** | servidor reduz **só para X**, só naquela transmissão |

## 2. Arquitetura proposta (implementada)

### Camadas temporais (VP8 L1T3), medido neste navegador

O Edge 158 aceita `scalabilityMode: 'L1T3'` em VP8 e informa a camada de cada quadro.

| Camadas entregues | FPS | Bytes (amostra 720p) | Decodifica sem erro? |
|---|---|---|---|
| 0 + 1 + 2 | 30 | 100% | sim (60/60) |
| 0 + 1 | 15 | ~51% | sim (30/30) |
| 0 | 7,5 | ~31% | sim (15/15) |

O padrão de camadas é `K0 d2 d1 d2 d0 d2 d1 d2 …`.

Assim o servidor diminui o FPS e o bitrate **de um espectador** sem pedir nada ao transmissor e sem afetar os
outros. Alternativas, se não houvesse SVC:

- bitrate comum = o do espectador mais lento: penaliza todos;
- simulcast (o transmissor codifica 2 versões): o dobro de CPU para quem transmite;
- transcodificar no servidor: CPU alta e fora da proposta de "só repasse".

### Cabeçalho

Continua na versão 2. O byte 1 passa a ser `bit0 = quadro-chave`, `bits 1–2 = camada temporal`. Espectadores antigos
continuam funcionando: um quadro-chave vale sempre 1.

### Por espectador, no servidor (descida)

1. **ACK:** o espectador manda `{type:"ack", bytes, rtt}` a cada 100 ms.
2. **Janela:** `janela = max(128 KB, cano + vazão entregue × 200 ms)`, onde `cano = taxa de envio × (RTT + 120 ms)`.
   O cano é o que está a caminho só porque o ACK leva tempo para voltar; a **fila** é o que passa dele.
   Quadros-chave recém-enviados dão aos deltas logo atrás um espaço extra (por RTT + 150 ms): uma rajada de
   quadros-chave, por exemplo quando alguém entra, não derruba deltas de quem já assiste.
3. **Descarte consciente das camadas.** "Antigo" quer dizer que ainda não foi enviado e não cabe mais na janela:
   - camada 2 descartada: ninguém depende dela, nada é pedido;
   - camada 1 descartada: as camadas 1–2 são puladas até o próximo quadro da camada 0;
   - camada 0 ou delta sem SVC descartado: espera um quadro-chave e pede um ao transmissor. Os pedidos são limitados por
     espectador × transmissão: 1 a cada 500 ms; **1 a cada 2,5 s se o espectador estiver congestionado**. Um quadro-chave
     vai para todos, então um espectador lento não pode pedir sem parar.
4. **Quadro-chave tem prioridade.** Passa até 4× a janela (limite máximo de 1,5 MB), porque sem ele nada mais decodifica.
5. **Teto de camadas por espectador**, com histerese:
   - **desce** um nível se a fila passar de 400 ms, se houver descarte **junto com** fila > 120 ms, ou se a conexão
     estiver **travada** (bytes sem confirmação há mais de 600 ms, sem progresso);
   - **sobe** um nível depois de 3 s com fila < 120 ms, no máximo um nível a cada 4 s;
   - **subida que falha** (desce em menos de 6 s): volta só um nível, espera 1,5 s até a fila da tentativa esvaziar e
     **dobra** a espera da próxima tentativa (3 s → 6 s → 12 s → 24 s → 30 s), que volta a 3 s depois de 30 s estável.
6. **Teto por espectador × transmissão para CPU de decodificação:** o espectador informa `decodeQueue` a cada 500 ms.
7. O limite antigo de 2,4 MB de `bufferedAmount` continua como proteção de memória.

### Por transmissão, no transmissor (subida, bitrate e escada)

1. **ACK do servidor a cada 100 ms:** bytes recebidos + atraso de fila (atraso de chegada − mínimo dos últimos 10 s).
2. **Portão antes de codificar.** Não codifica o quadro se:
   - os bytes em trânsito passarem de `max(64 KB, bitrate × (RTT + 120 ms + 250 ms))`, ou
   - `bufferedAmount` > 512 KB, ou
   - a fila do codificador > 2.

   Esse descarte **não força quadro-chave**: o decodificador nunca viu esse quadro. Isso também corrige a espiral de
   quadros-chave do cenário E.
3. **Bitrate adaptativo** (a cada 500 ms, `configure()` com o novo bitrate; medido: sem gerar quadro-chave):
   - **Congestionado** (fila > 150 ms ou portão de rede ativo): `alvo = max(mín. do degrau, min(alvo × 0,85, vazão entregue × 0,9))`.
   - **Livre** (fila < 40 ms, sem portão por 3 s desde a última redução): `alvo × 1,08` a cada 1 s, até o máximo do degrau.
4. **Escada de qualidade** (o teto é a escolha do usuário; o padrão começa em 720p30):

   | Degrau | Resolução | FPS | Bitrate mín.–máx. |
   |---|---|---|---|
   | 1080p30 | 1920×1080 | 30 | 2,5–4,5 Mbps |
   | 720p30 | 1280×720 | 30 | 1,2–2,5 Mbps |
   | 720p24 | 1280×720 | 24 | 0,9–2,0 Mbps |
   | 480p24 | 854×480 | 24 | 0,5–1,2 Mbps |
   | 480p15 | 854×480 | 15 | 0,25–0,8 Mbps |

   - **Desce** quando o bitrate está no mínimo do degrau e ainda congestionado por 3 s, ou quando a CPU descarta mais de 10% por 3 s.
   - **Sobe** quando o bitrate chegou a 95% do máximo, sem congestionamento por 8 s e com 10 s desde a última troca.
   - Na troca, o codificador é reconfigurado, o quadro-chave é forçado e a nova configuração é enviada.
     O redimensionamento é feito pelo próprio codificador (medido).

### Interface

- **Cartão do espectador:** qualidade atual (degrau do transmissor), FPS decodificado, bitrate recebido, estado e um
  indicador "auto" quando houve adaptação.
- **Estados:**
  - **Excelente**: ≥ 27 fps, p95 < 150 ms, sem limitação;
  - **Estável**;
  - **Conexão limitada**: sua conexão (teto de camadas) ou a do transmissor (degrau abaixo do teto);
  - **Adaptando qualidade**: mudança nos últimos 5 s.
- **Página do transmissor:** degrau, FPS, bitrate alvo e real, estado e o motivo (rede ou CPU).

### Estabilidade dos indicadores (correção de 2026-11-25)

No teste manual, os estados alternavam o tempo todo. Causas encontradas: limiar fixo de 60% do bitrate para "limitada";
"adaptando" a cada redução de 15%; "Excelente/Estável" decididos pelo FPS e p95 do último segundo; nenhuma
permanência mínima; "auto" seguindo a condição bruta. Correção, **só na apresentação** (as decisões de bitrate,
degrau e camadas não mudaram):

| Mecanismo | Valor |
|---|---|
| Suavização (só para classificar; o FPS e os Mbps exibidos continuam os medidos) | média móvel exponencial, τ = 4 s |
| Histerese de "Excelente" | entra com FPS ≥ 93% do esperado **e** p95 < 120 ms; sai com FPS < 85% **ou** p95 > 180 ms |
| Histerese de "limitada" (transmissor) | entra abaixo de 60% do máximo do degrau por 3 s; sai acima de 75% por 5 s |
| "Adaptando qualidade" | só com mudança real: troca de degrau, troca do teto de camadas ou queda acumulada de bitrate ≥ 25% |
| Permanência mínima | 5 s num rótulo antes de trocar |
| Exceção crítica (troca imediata) | FPS bruto < 50% ou p95 bruto > 1 s por 2 medições, ou queda do teto de camadas ou do degrau |
| "auto" | aparece na hora; só some após 10 s seguidos sem adaptação |

Medido no cenário com jitter (N8): de 2 a 6 trocas de rótulo em 40 s por transmissão passaram para 0, com os mesmos
30 fps e p95 parecido. Nos cenários com eventos reais (N3, N5), as trocas que restam são as mudanças de teto ou de
bitrate, com no mínimo 5 s entre elas. O controle não ficou mais lento: N5 fez 21 ajustes de bitrate (antes 18–23) e
o espectador rápido do N11 continuou a 30 fps, p95 ≈ 17,6 ms. Testes: `test/indicator.test.mjs`.

### Segundo plano × congestionamento (correção de 2026-11-25)

**Problema (medido em aba oculta real, `stress/probe-background.mjs`).**
- O ACK saía num temporizador de 100 ms. Em aba oculta, o navegador reduz temporizadores a **~1/s**, mas a
  entrega de mensagens do WebSocket **continua normal** (31/s).
- Com ACKs só a cada segundo, o servidor via "bytes sem confirmação" e classificava a conexão como travada: teto 0,
  fila aparente de 0,9–1,4 s e só 3–5 quadros/s entregues. Era um falso congestionamento.

**Correções.**
1. **ACK na chegada do quadro** (no máximo 1 a cada 100 ms; o temporizador só cobre o fim quando os quadros param).
   Medido: na aba oculta, 30 quadros/s recebidos, teto 2 e fila 0 ms (o temporizador continua a 1/s).
2. **Visibilidade explícita.** O espectador envia `{type:"visibility", hidden}` no `visibilitychange`, ao conectar e
   em cada ACK (reforço).
3. **Modo segundo plano no servidor**, por espectador:
   - recebe só a camada base (7,5 fps) **de propósito**, porque ninguém está vendo (`backgroundCap: 0`, ou `null` para não reduzir);
   - nenhuma decisão de rede enquanto oculto;
   - não pede quadros-chave (eles iriam para todos);
   - a janela de dados em trânsito continua protegendo a latência;
   - uma fila **real** (finita, com ACKs chegando) é registrada; "travado" em segundo plano, que pode ser a página
     congelada pelo navegador, não conta como rede.
4. **Volta ao primeiro plano:**
   - reavalia do zero e sobe **um nível por segundo** (0 → 1 → 2);
   - se houve fila real nos últimos 3 s, usa o controle normal, mais lento;
   - pedidos de quadro-chave de um mesmo espectador ficam **espaçados** (≥ 300 ms entre transmissões);
   - o cartão não mostra "Sem sinal" pelo tempo oculto.
5. **Navegador:** oculto, decodifica (mantém a cadeia de referência) mas não desenha.
6. **Painel:** "segundo plano" é **informação**, não alerta de congestionamento ou de queda de FPS. Uma fila real
   continua gerando o alerta de congestionamento.

**Como diferenciar** (o que o sistema usa):

| Situação | Sinal | Classificação |
|---|---|---|
| Temporizadores reduzidos (aba oculta) | `visibilityState = hidden`; ACKs continuam chegando na entrega dos quadros | segundo plano (redução proposital, sem efeito no controle) |
| Congestionamento real da rede | bytes em trânsito acima do "cano" e vazão confirmada < enviada, com ACKs chegando | congestionamento (teto de camadas cai só para esse espectador) |
| Página congelada pelo navegador | oculta + nenhum ACK | segundo plano (não conta como rede) |
| CPU de decodificação | `decodeQueue` alto com a rede livre | decodificação (teto só daquela transmissão para esse espectador) |
| Pintura | sem `requestAnimationFrame` (oculta) | normal em segundo plano; não é alerta |

**Resultados no navegador real** (temporizadores reduzidos de verdade, `e2e/background.e2e.mjs`):

| Cenário | Resultado |
|---|---|
| Primeiro plano (3 espectadores, 2 transmissões) | 30 fps em todos, p95 12–13 ms, teto 2 |
| V2 oculto | detectado em 315 ms; temporizador da aba a 1,3/s; V2 a 7,5 fps (de propósito) com fila 0 ms; V1 e V3 a 30 fps; transmissores sem mudança de bitrate e sem quadros-chave extras |
| De volta | teto 0 → 1 em 1,3 s → 2 em 2,5 s; V2 a 30 fps; 3 quadros-chave por transmissor em 9 s (só o periódico) |
| Rede limitada a 2 Mbps, visível | congestionamento detectado (teto 0, p95 ~370 ms); V1 e V3 a 30 fps; o painel mostra congestionamento, não segundo plano |
| Oculto + 1 Mbps | em trânsito ≤ 158 KB; fila real registrada; 8 s depois de voltar, ainda limitado: teto continua 0 (sem falsa recuperação); liberada a rede, volta ao teto 2 |

## 3. Limites do transporte (WebSocket = TCP)

- **Bloqueio por perda de pacote (head-of-line blocking):** não é eliminado. Uma perda bloqueia **todas** as
  transmissões daquele espectador, que vêm na mesma conexão, até a retransmissão (1 RTT; com perdas em rajada, o timeout
  do TCP leva centenas de ms a segundos). O controle desta fase só garante que, quando a conexão volta, não haja segundos
  de fila esperando.
- **Byte enviado não volta.** O que já está nos buffers do SO ou do proxy será entregue com atraso. O controle limita
  *quanto* entra nessas filas (≈ 250 ms de dados), não as esvazia.
- **A vazão medida inclui os intermediários** (túnel, proxy do Discord), que têm buffers próprios e oscilam. As medições
  são ponta a ponta, mas mais ruidosas pela internet do que em laboratório.
- **O bitrate do transmissor é único por transmissão.** Ele só reage à subida e à CPU de quem transmite. Espectadores lentos
  recebem menos camadas (menos FPS), não uma resolução menor.
- **Sem FEC e sem retransmissão seletiva:** o vídeo perde fluidez antes de perder qualidade de imagem.

## 4. Resultados reais (bateria de rede, 2026-11-24)

Ambiente:
- Ryzen 5 4500 (12 threads), Edge 158 sem janela, VP8 por software, fonte sintética.
- Tudo em 127.0.0.1: sem internet, túnel ou proxy do Discord.
- Cada participante passa por um proxy local com o perfil de rede dele (fila de 256 KB no gargalo, como um roteador).
- 40 s medidos após 12 s de aquecimento. Latência = do quadro entrar no codificador até sair do decodificador,
  **medida** com relógios sincronizados.

Pastas:
- `stress-results/rede-2026-11-24T23-52-57/`: **versão final**, N1–N11 com controle;
- `stress-results/rede-2026-11-24T23-29-07/`: 1ª execução, antes das correções, com N4-off e N5-off, que não usam
  o código corrigido;
- `stress-results/2026-11-25T00-06-22/`: bateria de resiliência da Fase B, rodada de novo com o controle.

### Com controle (versão final)

| Cenário | FPS decodificado | Pior segundo | Latência p50 | **p95** | Mbps por fluxo | Teto de camadas méd. | Bitrate do transmissor | Descartes servidor (janela · camadas puladas) | Recuperação |
|---|---|---|---|---|---|---|---|---|---|
| N1 estável, 3T × 1E | 30 | 28,7 | 9–12 ms | **16 ms** | 2,44 | 2 | 2,5 Mbps | 0 · 0 | — |
| N2 espectador 10 Mbps | 30 | 27,8 | 17–18 ms | **36 ms** | 2,44 | 2 | 2,5 | 0 · 0 | imediata |
| N3 espectador 5 Mbps | 13,6–14,4 | 0 | 25–30 ms | **233 ms** | 1,45–1,54 | 1,00 | 2,5 | 19 · 1578 | 25,1 s |
| N4 espectador 2 Mbps | 3,4–5,4 | 0 | 247–310 ms | **419–498 ms** | 0,50–0,76 | 0,03 | 2,5 | 43 · 1451 | 11,1 s |
| N5 subida de T1 2 Mbps | 30 (T1) / 30 | 26,9 | 10–14 ms | **154 ms (T1)** / 15 ms | 1,76 (T1) | 2 | T1: 2,5 → 1,29–1,42 | 0 · 0 | FPS imediato; bitrate cheio 12,1 s |
| N6 subida de T1 1 Mbps | 24 (T1, 720p24 → 480p24) / 30 | 20 | 9–16 ms | **232 ms (T1)** / 13–14 ms | 0,89 (T1) | 2 | T1: 0,58–0,90; 1 troca de degrau | 0 · 0 | ≥ 27 fps 1,0 s; 720p30 cheio 37,1 s |
| N7 +80 ms por sentido | 30 | 28 | 185–187 ms | **196 ms** (inclui 160 ms artificiais) | 2,46 | 2 | 2,5 (mantido) | 0 · 0 | — |
| N8 jitter 20 + 0–60 ms | 30 | 27 | 123–135 ms | **178 ms** (inclui o atraso artificial) | 2,44 | 2 | 2,5 (mantido) | 0 · 0 | — |
| N9 queda de T2 por 2 s | 28 (T2) / 30 | 0 (a queda) | 12 ms | **17 ms** | 2,28–2,46 | 2 | 2,5 | 0 · 0 | ≥ 27 fps 4,0 s após o corte |
| N10 estável, 4T × 2E | 30 (8 fluxos) | 28,8 | 11–13 ms | **18 ms** | 2,45 | 2 | 2,5 | 0 · 0 | — |
| N11 4T × 2E, V2 a 2 Mbps | **V1: 30 (×4)** / V2: 1,8–3,6 | V1 28+ / V2 0 | V1 11 ms / V2 ~235 ms | **V1: 16–17 ms** / V2: 436–492 ms | V1 2,46 / V2 0,26–0,56 | V1 2 / V2 0 | 2,5 em todos | 59 · 1333 | 8,0 s |

- Servidor em todos os cenários: ≤ 1,9% de CPU de um núcleo em média e ≤ 62 MB de RAM.
- Máquina: 22–34% de CPU em média, com o navegador usando 1,2–2,5 núcleos.
- Nenhum descarte no espectador. Os descartes ficam no servidor, por janela ou camada, e no transmissor (portão).

### Com × sem controle (mesmo ambiente)

| Situação | **Sem controle** | **Com controle** |
|---|---|---|
| Espectador a 2 Mbps, 3 telas (N4-off × N4) | 0,6–0,7 fps · p50 1,2–1,3 s · **p95 11,2–11,4 s** · máx. 14 s · 14 MB em trânsito · ~285 descartes por fluxo · 60 quadros-chave por transmissor | 3,4–5,4 fps · p50 0,25–0,31 s · **p95 0,42–0,50 s** · ~150 KB em trânsito · 16–18 quadros-chave |
| Subida de T1 a 2 Mbps (N5-off × N5) | T1: **1,5 fps · p95 7,4 s** · 74 quadros-chave | T1: **30 fps · p95 154 ms** · 13 quadros-chave |
| Espectador a 4 Mbps, 4 telas (resiliência, Fase B × Fase C) | 12 fps · média 4,4–4,8 s · **p95 ~8 s** | 5,1–7,8 fps · média 119–157 ms · **p95 441–471 ms**; volta ao normal em 10 s |
| Subida de T1 a 1,5 Mbps (resiliência) | T1: 18 fps · **p95 6,7 s** | T1: **28,7 fps · p95 265 ms** |
| Espectador que para de ler por 45 s | fila do servidor limitada (2,4 MB) | igual: os outros a 30 fps |

O controle **troca fluidez por atualidade**. Abaixo da banda necessária, o espectador vê menos quadros, mas o que
ele vê é recente (centenas de ms), em vez de um vídeo fluido com 4 a 11 s de atraso.

### Um espectador lento prejudica os demais?

**Não, nos critérios medidos.** No N11, enquanto V2 ficou limitado a 2 Mbps:
- V1 recebeu as 4 transmissões a 30 fps, p95 de 16–17 ms (N10 sem ninguém lento: 18 ms);
- os 4 transmissores ficaram em 720p30 a 2,5 Mbps, sem nenhum portão acionado.

Custo residual: os pedidos de V2 aumentaram os quadros-chave enviados a TODOS de 13 para 15–16 em 40 s (+15–23%).

### Defeitos encontrados pela bateria e corrigidos

A 1ª execução (`rede-2026-11-24T23-29-07`) mostrou defeitos que bloqueavam a conclusão:

1. **Regressão com latência e jitter (N7/N8).** O portão do transmissor ignorava o "cano" (bitrate × RTT) e confundia
   RTT alto com congestionamento: o bitrate caía de 2,5 para 1,2–1,5 Mbps sem limite de banda.
   Corrigido: na versão final fica em 2,5 Mbps.
2. **Oscilação a 5 Mbps (N3).** O teto de camadas pulava entre 0 e 2 (média 0,85), com "Adaptando qualidade" na
   tela os 40 s inteiros. Corrigido com a espera crescente após subida que falha: média 1,00 e p95 de 276 → 233 ms.
3. **Conexão travada parecia limpa.** Um espectador esperando quadro-chave não recebe nada, então "fila zero" fazia o
   teto subir com a rede ainda parada. Corrigido com a detecção de travamento.
4. **Quebra de isolamento** (achada pelo teste de ciclo de vida). Quando um espectador voltava, a rajada de
   quadros-chave derrubava deltas do OUTRO espectador, que caía para 15 fps por ~4 s. Corrigido com o espaço extra
   dos quadros-chave e com "descarte só conta com fila"; agora o teste garante ≥ 25 fps para o outro espectador.

### Limitações que continuam (medidas)

- **Banda abaixo da camada base.** 2 Mbps para 3–4 transmissões (N4, N11-V2, espectador a 4 Mbps com 4 telas):
  - ficou em 2–8 fps, com segundos inteiros sem quadro e **p95 de 420–500 ms**, acima da meta de 300 ms;
  - um quadro-chave de 720p (~70 KB) leva sozinho ~300 ms nesse link;
  - resolver exigiria reduzir o bitrate do transmissor para todos ou codificar versões menores (simulcast, CPU do
    transmissor). Isso não foi feito, de propósito.
- **Recuperação lenta depois de oscilar.** Depois de tentativas de subida que falharam, voltar à qualidade cheia levou
  25 s (N3); voltar de 480p24 a 720p30 cheio levou 37 s (N6). É o custo da histerese, que evita oscilar.
- **Convergência conservadora na subida.** Num link de 2 Mbps, T1 ficou em 1,3–1,8 Mbps (N5).
- **Pior segundo 0 fps** em N3/N4/N11-V2: quando um quadro da camada base se perde, a imagem para até o próximo
  quadro-chave (≤ 2,5 s).
- **TCP:** o bloqueio por perda de pacote (head-of-line blocking) continua (seção 3); os testes não simulam
  **perda** de pacotes, só banda, atraso e jitter.
- **Não medido:** internet real, túnel e proxy do Discord; captura de tela real; perda de pacotes; várias máquinas;
  celulares.

### Testes automatizados (versão final)

| Suíte | Resultado |
|---|---|
| PoC B (`test/`: servidor, ciclo de vida, controle) | 40/40 |
| Ciclo de vida na interface (`e2e/`) | 8/8 |
| Resiliência (`run-stress.mjs`) | todos os itens ok, inclusive "espectador lento" e "subida lenta", que falhavam antes |
| PoC A | 8/8 |
| Servidor principal (não alterado) | 349 aprovados, 1 ignorado, 0 falhas |
| Cliente principal (não alterado) | 553/553 |
