# Phase D · D2 — Áudio do sistema no transmissor (2026-11-25, auditoria e conclusão técnica em 2026-11-26)

> **Status: PARCIALMENTE CONCLUÍDA.** Toda a parte técnica está implementada e passa nos testes automáticos, inclusive
> no navegador real com áudio sintético. Faltam só os testes que exigem **escolher a fonte no diálogo do navegador**
> (seção 6), reunidos num roteiro único: `D2-ROTEIRO-MANUAL.md`. Em 26/11: **A1 aprovado**, **A2 testado com
> ressalva** e **A3 aprovado** (seção 2.2). Não há microfone, reprodução, sincronização nem
> interface definitiva. A D3 aguarda autorização.

## 1. O que foi feito

| Objetivo | Implementação |
|---|---|
| 1. Captura do áudio do sistema | `src/audio/system-audio.js`: trilha do `getDisplayMedia` → `MediaStreamTrackProcessor` → `AudioEncoder` (Opus, 20 ms, 96 kbps estéreo / 64 kbps mono) → pacote v3 (D1) → WebSocket da transmissão |
| 2. Aba, janela e tela inteira | uma opção na página do transmissor: "Incluir o áudio (da aba, da janela ou do sistema…)", **desmarcada por padrão**; vale para a fonte escolhida no diálogo (`systemAudio: 'include'`). Sem trilha de áudio, transmite só o vídeo e avisa |
| 3. Estéreo, sem tratamentos de voz | pedido com `echoCancellation`, `noiseSuppression` e `autoGainControl` em **false** e `channelCount: 2`. Depois da captura, `prepareSystemTrack` lê o que o navegador aplicou; se algo continuar ligado ou mono, tenta `applyConstraints` e mostra o resultado **real** no indicador |
| 4. Validação: formato, frequência, relógio | indicador na página; métricas para o painel (nível, pacotes/s, kbps, descartes, canais, taxa, tratamentos, variação do relógio e, desde 26/11, **tipo de fonte e navegador**); **base de tempo por trilha** (`src/audio/timebase.js`) |
| 5. Isolamento do áudio de janela | ferramenta **C7** em `/diagnostico/captura` (660 Hz na janela capturada, 1000 Hz noutra janela do mesmo navegador, 1300 Hz noutro programa). **Reescrita em 26/11** (seção 4). Resultado real pendente |
| 6. Encerramento, desconexão e falhas | fim da trilha → "encerrado", o vídeo continua; parar encerra tudo; queda da conexão → `audio_config`/`audio_state` reenviados na volta; erro do codificador → "indisponível"; fonte sem áudio → aviso e só vídeo |

**Contratos da D1 cumpridos:**
- os bytes do áudio entram em `net.sent` (o ACK os conta);
- o áudio não passa pelo portão do vídeo;
- pacote com mais de 300 ms desde a captura não é enviado;
- com mais de 1 MB na fila do WebSocket, o áudio é descartado e contado.

## 2. Classificação das evidências (auditoria de 26/11)

### 2.1 Automático — aprovado (executado em 26/11, depois de todas as correções, com build novo)

| Suíte | Resultado |
|---|---|
| Unitárias (`test/`, inclui protocolo de áudio 15, base de tempo 6, detector do C7 15, vivacidade 3) | **112/112** |
| e2e áudio do sistema (`e2e/audio-capture.e2e.mjs`, Edge real, trilha sintética) | **11/11** |
| e2e detector do C7 (`e2e/c7-detector.e2e.mjs`, novo) | **7/7** |
| e2e ciclo de vida / painel / segundo plano | **8/8 · 4/4 · 5/5** |
| PoC A (`poc/screenshare/test/`) | **8/8** |
| Estresse A (2 × 720p30, 2 espectadores, 58 s) | todos decodificando, CPU 13–14% |
| Resiliência (`run-stress`) | 1ª rodada: 10 ok e 1 falha (seção 5.3); **2 repetições: 11/11 ok** |
| Rede N1, N4, N11, N1A, N5A | dentro do histórico (seção 3) |
| Servidor real na porta 5190 (`node poc/screenshare-ws/server.mjs`) | rotas 200; áudio sintético recebido (seção 2.4) |

**O que o e2e de áudio mediu** (trilha estéreo sintética: 440 Hz à esquerda, 880 Hz à direita):
- Opus 48 kHz, estéreo, 96 kbps anunciado; o servidor publica só os metadados; sem áudio → `audio: null`.
- Um ouvinte de teste (só decodifica; não é a reprodução da D3) decodificou **2 canais a 48 kHz**, nível 0,18 em cada
  canal, **440 Hz (E) e 880 Hz (D)**, 0 erros.
- **Ritmo e relógio:** 50,0 pacotes/s; a captura avança 20,0 ms por pacote; atraso de chegada local p50 3,0 ms /
  p95 4,0 ms; base de tempo com diferença de 7,3 ms e variação de 0,1 ms; 0 descartes.
- **Painel:** navegador `edge`, fonte `sintético`, `live`, 2 canais, 48 kHz, 50 pacotes/s, 106 kbps, 0 descartes;
  servidor 50 pacotes/s e 105,4 kbps de entrada, 0 descartes.
- O espectador atual (que não pede áudio) não recebe áudio, e o vídeo segue.
- O ACK conta o áudio e o áudio não acionou o portão do vídeo.
- Queda da conexão do transmissor → na volta, o áudio é reanunciado e volta a chegar.
- Trilha de áudio terminou → "encerrado"; o vídeo continuou.
- **Novo — fonte sem áudio** (opção marcada, fonte sem trilha): aviso "a fonte escolhida não trouxe áudio…", estado
  `missing` no painel, o servidor não anuncia áudio e o vídeo é decodificado normalmente.
- **Novo — limpeza ao parar com o áudio ao vivo:** trilha `ended`, emissor de áudio `ended`, WebSocket fechado,
  transmissão removida do servidor, indicador "Áudio: desligado.".

### 2.2 Manual — aprovado, com evidência

| Teste | Evidência |
|---|---|
| **Brave · aba** com "Incluir o áudio" (26/11) | captura de tela do transmissor: "Áudio do sistema (browser): ATIVO — 48 kHz, estéreo, Opus 96 kbps · tratamentos de voz desligados", capturando a aba "Tom de teste (1300 Hz)". O servidor mediu, na mesma sessão: estéreo, 48 kHz, tratamentos desligados, 50 pacotes/s, 106–110 kbps, 0 descartes. O navegador é o Brave pelo agente de usuário registrado (Chrome/158 sem "Edg/") |
| **A1 · Edge · aba — APROVADO** (26/11) | Transmissão **nº 4**, iniciada às **19:33:59**. Navegador Edge: painel `browser: "edge"` e agente de usuário da página com `Edg/`. `surface: "browser"` (aba). Áudio `live` no transmissor e no servidor, **estéreo, 48 kHz, Opus, 96 kbps anunciados**, tratamentos de voz desligados, nível 0,1. **~50 pacotes/s** (transmissor 50,5 e 49,8; servidor 48,8 e 49). Bitrate **103,4 a 107 kbps** (transmissor 107 e 105,5; servidor 103,4 e 103,8). **0 descartes** no transmissor e no servidor (idade, janela, não declarado, taxa, inválido). Duas leituras do painel, às 19:34:32 e 19:34:38, com métricas de 0,5–1,5 s antes: atividade recente. O registro do servidor mostra a nº 3 encerrada e a nº 4 iniciada logo depois, na mesma página do Edge |
| **A2 · Edge · janela — TESTADO, COM RESSALVA** (26/11) | Transmissão **nº 3**, iniciada às **19:31:42**. Navegador Edge (`browser: "edge"`, agente de usuário com `Edg/`). `surface: "window"` (janela). O Edge **entregou áudio** de janela: `live`, estéreo, 48 kHz, tratamentos desligados, nível 0,2. **~50 pacotes/s** (transmissor e servidor). Bitrate **104 a 106,9 kbps** (transmissor 105 e 106,9; servidor 104,1 e 106). **Ressalva:** **1 descarte acumulado no transmissor**, sem novos descartes entre as leituras de 19:32:12 e 19:32:22; **0 descartes no servidor**. O painel soma idade, conexão e fila num só número, então a causa do descarte não foi identificada (provavelmente a partida). **Não é aprovação integral** |
| **A3 · Edge · tela inteira — APROVADO** (26/11) | Transmissão **nº 6**, iniciada às **19:37:49**. Pelo registro, a página foi aberta nova no Edge (agente de usuário com `Edg/`); a nº 5 foi encerrada com 17 quadros e a nº 6 começou logo depois. Era a única transmissão ativa. Navegador `browser: "edge"`. `surface: "monitor"` (tela inteira). Áudio `live` no transmissor e no servidor, **estéreo, 48 kHz**, tratamentos de voz desligados. **49,9–50 pacotes/s** nas 10 leituras (19:38:16–19:38:51), no transmissor e no servidor. **0 descartes** no transmissor e no servidor (todos os tipos). Vídeo: 29–30 quadros/s, último quadro 8–24 ms antes de cada leitura; métricas de 0,7–1,7 s antes. **Observação — silêncio inicial:** entre 19:38:16 e 19:38:42, o bitrate oscilou entre **10,8 e 106 kbps**, com nível 0 em várias leituras. É silêncio na fonte nesses trechos (com silêncio, o Opus manda pacotes menores); o tom provavelmente começou depois ou foi pausado. O ritmo de 50 pacotes/s não caiu e não houve descarte, então não foi falha de captura nem de rede. De **19:38:45** em diante: **106 kbps estáveis** (transmissor e servidor), nível 0,1 |
| D0: captura da aba no Edge 158, reprodução no Discord desktop | `D0-RESULTADOS.md` |

### 2.3 Manual — relatado, sem evidência

| Teste | Situação |
|---|---|
| **Edge · aba** com "Incluir o áudio" (relato anterior a 26/11, 19h) | relatado como feito. O registro do servidor daquela sessão só mostra **um** transmissor carregado, com agente de usuário **sem** "Edg/" (o Brave). Não há medição do Edge. **Substituído** pela execução com evidência do A1 (seção 2.2) |
| 1ª tentativa do A1 (26/11, transmissão nº 2, 19:28:55) | relatada como Edge, mas o servidor identificou **Brave** (`navigator.brave`; agente de usuário sem `Edg/`). O link do transmissor abriu no navegador padrão. Áudio correto (aba, estéreo, 48 kHz, ~50 pacotes/s, 106–107,5 kbps, 0 descartes), mas **não vale como A1**; só confirma de novo a aba no Brave |

### 2.4 Servidor real (porta 5190), verificado em 26/11

- Rotas `/`, `/share`, `/painel`, `/diagnostico/captura`, `/diagnostico/activity`, `/diagnostico/tom`, os scripts
  `/assets/d0-*.js`, `/poc-api/config` e `/poc-api/painel/estado`: **200**.
- `/poc-api/config` anuncia `publicUrl: http://localhost:5190` (variável `POC_PUBLIC_URL` na partida; o arquivo local
  com o túnel antigo **não** foi alterado).
- Transmissor sintético (Edge sem janela) contra este servidor: Opus 48 kHz estéreo 96 kbps anunciado; 50 pacotes/s,
  105,9 kbps de entrada, 0 descartes de qualquer tipo; saída de áudio 0 (ninguém pede áudio antes da D3). Ao parar, a
  transmissão foi removida, sem sobra de sala; servidor em 54,9 MB e 0% de CPU depois.

## 3. Cenários de rede (26/11, build com todas as correções)

| Cenário | Resultado | Histórico |
|---|---|---|
| N1 (sem áudio) | 30 fps, p95 13,5–13,6 ms | 15–17 ms |
| N4 (espectador a 2 Mbps) | 3,9–5 fps, p95 426–428 ms; recuperação em 8,0 s | 400–498 ms |
| N11 (V2 a 2 Mbps, V1 rápido) | V1 30 fps, p95 20,1–20,3 ms; V2 1,7–3,7 fps, p95 431–453 ms; recuperação 7,0 s | V1 16–24 ms |
| **N1A** (áudio nos 3 transmissores) | 30 fps, p95 12,9–15,7 ms; áudio 50 pacotes/s, 106 kbps, 0 descartes em cada | 15–17 ms |
| **N5A** (subida de T1 a 2 Mbps, com áudio) | T1 30 fps, p95 170,6 ms, alvo 1,33→1,67 Mbps; T2/T3 a 2,5 Mbps (p95 ~12 ms); áudio 106 kbps, 0 descartes | N5A anterior 136–174 ms |

Neste dia não houve a queda de bitrate dos transmissores livres no aquecimento (ver 5.3, "abertos").

## 4. Auditoria do C7 (isolamento do áudio de janela)

**A única execução real (Brave, 26/11, `d0-results/2026-11-26T21-18-13-509Z-captura.json`) é INVÁLIDA:**
- `surface` = `browser`: foi capturada uma **aba**, não uma janela;
- os três tons ficaram abaixo do piso de ruído (`present: false`): a trilha estava em **silêncio**;
- a ferramenta antiga concluiu "os bipes não apareceram", como se fosse um resultado.

**Problemas da ferramenta antiga (corrigidos):**
1. não conferia se a fonte era uma **janela**;
2. só tinha nível **relativo** ao tom mais forte. Em silêncio, o "mais forte" era ruído, e o limiar absoluto (1e-7) era
   arbitrário;
3. não media a relação sinal/ruído, a frequência predominante nem o tamanho da amostra;
4. o veredito misturava "execução inválida" com "não isolado".

**Ferramenta nova** (`src/d0/tones.js`, `src/d0/capture.js`):
- Por frequência: nível **absoluto em dBFS** (0 dBFS = seno de escala cheia), ruído no entorno (f ± 40 e ± 80 Hz,
  fora do lóbulo principal da janela de Hann de 100 ms) e **S/R**.
- Presente = nível ≥ −60 dBFS **e** S/R ≥ 15 dB.
- Também a frequência **predominante** (varredura de 100 a 4000 Hz, passo de 10 Hz), o RMS geral e os segundos analisados.
- Veredito puro, `classifyIsolation`:
  - **INVÁLIDO** se: a fonte não é `window`; não há amostras; há menos de 4 s; há silêncio (RMS < −70 dBFS); ou não há bipes;
  - senão: **ISOLADO**, **NÃO isolado: mesmo navegador** (1000 Hz) ou **NÃO isolado: sistema** (1300 Hz).
- O resultado gravado inclui `valid`, `isolated`, `code`, os níveis e as configurações da trilha antes e depois.

**Validação da ferramenta:**
- **Unitária (15 testes):**
  - escala dBFS;
  - silêncio, só ruído a −40 dBFS e tom a −66 dBFS: nenhum falso positivo;
  - bipes (25% do tempo) + ruído: 660 presente;
  - mistura de três tons com um fraco a −50 dBFS: os três presentes;
  - vizinho forte sem vazamento;
  - os sete vereditos, incluindo a reprodução do erro de 26/11 (aba → INVÁLIDO).
- **Navegador real (e2e, 7/7).** Osciladores (Web Audio) numa trilha de mídia, pelo mesmo caminho da captura:

  | Caso | Resultado |
  |---|---|
  | só bipes | ISOLADO: 660 a −24,9 dBFS com S/R 27 dB; 1000 e 1300 a −71/−78 dBFS com S/R ≈ 0; predominante 660 Hz |
  | bipes + 1000 Hz | mesmo navegador |
  | bipes + 1000 Hz + 1300 Hz fraco (−40 dBFS, S/R 37,7) | sistema |
  | silêncio | INVÁLIDO (`silent`) |
  | trilha sem fonte | INVÁLIDO (`no_samples`) |
  | aba | INVÁLIDO (`wrong_surface`) |
  | gravação no servidor | conferida |

  50 blocos (5 s) a 48 kHz em cada caso.
- **Achado:** uma trilha sem fonte de som **não entrega amostra nenhuma** (diferente de uma captura em silêncio, que
  entrega zeros). Agora isso tem um veredito próprio.

**O C7 NÃO está aprovado:** a ferramenta foi validada; o isolamento real do áudio de janela no Edge e no Brave
**não foi medido** (passos C-Edge e C-Brave do roteiro).

## 5. Problemas

### 5.1 Corrigidos nesta auditoria

1. **Os "93 reconectes" do espectador** (reproduzido e demonstrado antes de corrigir).
   - **Causa:** numa aba oculta há muito tempo, o Chromium reduz os temporizadores a ~1 por minuto. O espectador não
     manda nada além do ping por temporizador. Numa sala com transmissão parada (aba estática = 0 quadro/s), o servidor
     não via atividade por mais de 8 s e derrubava o espectador, que reconectava.
   - **Reprodução:** `stress/probe-viewer-idle.mjs`, com o limite encurtado para 10 s por uma opção do Chromium só na
     sonda. Antes da correção: temporizador congelado em 59 tiques, **1 reconexão e 1 encerramento por inatividade aos
     60–70 s**.
   - **Correção** (`server.mjs`):
     - o servidor manda **ping do protocolo WebSocket** a cada 2 s;
     - o **pong**, respondido pela pilha de rede do navegador e não pela página, conta como atividade;
     - rede realmente caída continua sem pong e é derrubada como antes.
   - **Depois:** 120 s com o temporizador congelado, **0 reconexões e 0 encerramentos**.
   - **Testes:**
     - `test/liveness.test.mjs` (novo, 3): rede viva sem mensagens da página = conectado; rede caída = derrubado;
       transmissor estático não entra em "reconectando";
     - o teste de "queda silenciosa" do ciclo de vida agora pausa o socket de verdade (sem pong), para continuar
       representando uma rede morta.
2. **C7 não confiável** (seção 4).
3. **Evidência do teste manual:** o tipo de fonte e o navegador não chegavam ao servidor. Agora vão para o painel
   (`surface`, `browser`: valores fixos, sem versão nem identidade). O Brave é reconhecido por `navigator.brave`.
4. Antes desta auditoria (D2): vazamento do detector com blocos de 10 ms; ACK falso no ouvinte do e2e; taxa nula no
   1º instante do painel.

### 5.2 Limitações

- **Restrições na captura real:** verificadas no Brave (aba) e no Edge (aba: A1; janela: A2, com 1 descarte no
  transmissor; tela inteira: A3). Brave (janela, tela) pendente. O navegador pode recusar; o indicador mostra o
  que de fato foi aplicado.
- **Causa de descarte no transmissor não identificável pelo painel:** `audioDropped` soma idade, conexão e fila (A2).
- **Áudio de janela:** pode não existir no navegador ou no sistema. Nesse caso o transmissor avisa e manda só o vídeo
  (coberto pelo e2e "fonte sem áudio").
- **Mono como reserva:** com 1 canal, Opus a 64 kbps mono (indicado na página).
- **Base de tempo:** o envelope inferior não mede um atraso fixo de captura anterior à página. O alinhamento com o vídeo
  fica para a D4 (claquete).
- **Sem reprodução:** ninguém ouve o áudio ainda (D3); a saída de áudio do servidor é 0.
- **Custo de subida:** ~106 kbps por transmissor com áudio.
- A interface do transmissor (opção e indicador) é **provisória**.
- A página da D0 (C1–C4) usa as restrições **padrão** (mono, tratamentos ligados). É de propósito: mede o padrão do
  navegador. As restrições da D2 são as do transmissor e do C7.
- `dist/poc-config.json` ainda tem o endereço do túnel antigo. O servidor local foi iniciado com
  `POC_PUBLIC_URL=http://localhost:5190` em vez de alterar o arquivo.

### 5.3 Abertos

- **Resiliência, item "transmissor fecha a aba sem encerrar" (1 falha em 3 rodadas no dia):**
  - a remoção funcionou (18 ms);
  - o critério "outras transmissões ≥ 25 fps" falhou por **T1 a 24 fps**, medido 4 s depois de o teste anterior
    liberar a subida limitada de T1 (recuperação da Fase C);
  - as duas repetições e as 3 rodadas anteriores (25/11) passaram;
  - não há indício de relação com o áudio, que estava desligado nesse teste. Não reproduzido, então **não corrigido**;
    registrado como intermitência do roteiro de teste.
- **Queda temporária de bitrate dos transmissores livres no aquecimento** sob carga de CPU (Fase C, também sem áudio).
  Não apareceu em 26/11.
- **Caminho de erro do codificador de áudio** ("indisponível"): implementado, **não exercitado** por teste (não há
  como forçar um erro do `AudioEncoder` real sem alterar o código só para o teste).

## 6. Pendente — exige você no navegador

Ver o roteiro único **`D2-ROTEIRO-MANUAL.md`**:
- **A** Edge: ~~aba~~ (A1 aprovado), ~~janela~~ (A2 testado com ressalva), ~~tela inteira~~ (A3 aprovado) e **sem áudio (A4)**;
- **B** Brave: janela e tela inteira (a aba já tem evidência);
- **C** C7 real no Edge e no Brave;
- **D** ciclo de vida: fim da trilha, encerrar e espectador oculto por 7 min.

Critério para concluir a D2: A1–A4, B2–B3, C-Edge, C-Brave e D1–D3 com medição do servidor. No C7, qualquer resultado
**válido** conta, inclusive "não isolado" (é um fato sobre o navegador, não uma falha da D2).

## 7. Mudanças posteriores que tocam a D2 (D3–D8, ID; 2026-11-26)

Nenhuma invalida o A1, o A2 (com a ressalva) ou o A3: as restrições de captura e o caminho do `getDisplayMedia` não
mudaram. Mudou:
- **Horário de captura de cada pacote** (`src/audio/system-audio.js`). O AudioEncoder sintetiza o timestamp de saída e,
  depois de uma travada, ele ficava ~0,5 s no passado para sempre (medido na D4). Agora o instante vem dos blocos de
  entrada (índice de amostra + envelope inferior de 1 s). O passo da captura no e2e ficou exatamente 20,00 ms.
- **Protocolo:** a chave, a retomada e a autorização vão no `hello` (ID2), não na URL do WebSocket.
- **Painel:** os descartes do áudio no transmissor agora aparecem **por causa** (idade, sem conexão, fila,
  codificador). A causa do descarte único do A2 continua desconhecida (a medição é anterior), mas uma repetição a mostraria.
- **Captura real automatizada:** `e2e/real-capture.e2e.mjs` faz um `getDisplayMedia` real de aba no Edge sem janela
  (a aba é escolhida pelo título por uma opção de teste do Chromium). Resultado: estéreo, 48 kHz, os três tratamentos
  desligados, 49–50 pacotes/s, 0 descartes. Isso **não** substitui os testes manuais pendentes: ninguém escolhe no
  diálogo, e não há janela, tela inteira nem Brave.
- Testes manuais restantes da D2: M1 (A4), M5/M10 (C7), M6/M7 (ciclo de vida), M8/M9 (Brave), no `ROTEIRO-MANUAL-FINAL.md`.
