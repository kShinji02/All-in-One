# Phase D — Áudio sincronizado + identidade Discord (plano; implementação em 2026-11-25/26)

> Status (2026-11-26): **todas as etapas D0–D8 e ID1–ID3 implementadas.** Situação real de cada uma (concluída,
> parcial, aguardando validação manual) em `FINAL-PROJECT-REPORT.md`; resultados em `PHASE-D2.md` e
> `PHASE-D3-D8-ID.md`; testes manuais restantes em `ROTEIRO-MANUAL-FINAL.md`. Desvios medidos deste plano: microfone
> SEM DTX (D5), D com piso em segundo plano e regras de atraso sustentado (D4/D6/D8), fila do vídeo menor com áudio
> (D6). **D6 (c) — fragmentação cadenciada — implementada em 2026-11-28** nos dois sentidos, com A/B no código final
> (`PHASE-D3-D8-ID.md`, D6); **D6 (d) — WebSocket só de áudio — não implementada, por decisão medida** (mesma seção).
> Tudo aqui se limita a `poc/screenshare-ws/`.
>
> **D0 concluída (2026-11-25):** ver `D0-RESULTADOS.md` e a seção 0.1.
> **D1 implementada (2026-11-25):** protocolo e repasse de áudio no servidor; resultados em `PHASE-D1-PLAN.md`, seção 13.
> **D2 parcialmente concluída (auditoria de 2026-11-26):** toda a parte técnica implementada e aprovada nos testes
> automáticos (112 unitários; e2e de áudio 11/11, detector do C7 7/7). Evidência real: **aba no Brave**; **aba no Edge (A1, aprovado)** e **janela no Edge (A2, com ressalva: 1 descarte no transmissor)** e **tela inteira no Edge (A3, aprovado)**, em 26/11.
> Correções desta auditoria: os "93 reconectes" do espectador (ping do protocolo; causa reproduzida) e a ferramenta C7,
> que não conferia a fonte nem o nível absoluto (a única execução real era inválida). **Pendentes, por depender do
> diálogo do navegador:** Edge (sem áudio, A4), Brave (janela, tela), C7 real nos dois e o ciclo de vida manual.
> Detalhes em `PHASE-D2.md`; roteiro único em `D2-ROTEIRO-MANUAL.md`.
> A D3 aguarda autorização.

## 0.1 Ajustes ao plano depois da D0 (verificado no Edge 158 e no Discord desktop 1.0.9270)

| Assunto | Antes (hipótese) | Depois da D0 (medido) | Efeito no plano |
|---|---|---|---|
| Captura: aba, janela, tela inteira | [a confirmar] | as **três** entregam trilha de áudio com som | seção 3.1 confirmada; a aba continua recomendada (isolada) |
| Processamento da trilha capturada | não especificado | vem **mono** e com eco, ruído e ganho **ligados** por padrão | pedir `echoCancellation`, `noiseSuppression` e `autoGainControl` em **false** e `channelCount: 2`; conferir com `getSettings()` (D2) |
| Domínio de tempo | um ou dois relógios? | áudio no relógio da página, com diferença constante **que muda por tipo de captura** (−10 ms tela/janela, +21 ms aba); vídeo no relógio do sistema | conversão **por trilha** obrigatória (5.1); validação só ponta a ponta (claquete, D4) |
| Vídeo da aba | — | só gera quadros quando a imagem muda (0,5 quadro/s numa página parada) | a conversão de tempo do vídeo e a sincronia não podem depender de quadros frequentes (D4) |
| Autoplay no Discord desktop | bloqueado sem clique | **permitido** (`running` sem clique; política do iframe `autoplay: true`) | "Ativar áudio" vira **reserva**, para outros clientes |
| AudioWorklet pelo proxy | [a confirmar] | carrega e toca | buffer e mixer no worklet confirmados |
| Opus no Discord | [a confirmar] | decodifica (76 pacotes em 6–7 ms); AAC também | confirmado |
| Latência de saída (`outputLatency`) | estimada pelo navegador | **0 / não informada** no Discord | sem compensação automática: **ajuste manual de sincronia** no espectador + medição ponta a ponta |
| Segundo plano no Discord | `visibilitychange` | o Discord desktop **não avisa** (a página nunca fica oculta), e o áudio continua tocando fora da Activity | o áudio continua (bom); o modo segundo plano do vídeo não é acionado no desktop, sem efeito no áudio |
| Microfone e captura de tela no iframe | — | **bloqueados** pela política do iframe | confirma: captura só na página externa do transmissor |

Limitações não bloqueantes da D0 (C6, isolamento do áudio de janela, outros clientes do Discord): ver `D0-RESULTADOS.md`.

Convenção deste documento:
- **[medido]** = verificado nesta pesquisa (Edge 158 sem janela, 2026-11-25, sonda em pasta temporária fora do projeto);
- **[a confirmar]** = conhecimento técnico ainda não verificado neste ambiente. Vira tarefa da Etapa D0.

---

## 0. Ponto de partida (o que já existe e não pode piorar)

| Peça | Hoje | Relevância para o áudio |
|---|---|---|
| Transporte | 1 WebSocket por transmissor e 1 por espectador (TCP), pelo proxy do Discord | o áudio usa o mesmo caminho (WebRTC/WebTransport são anulados pelo proxy **[medido]**: `RTCPeerConnection = null; WebTransport = null`) |
| Cabeçalho binário | v2, 24 bytes: versão, chave/camada, id da transmissão, seq, captura (relógio do servidor), timestamp | o áudio ganha a versão 3, com o mesmo tamanho |
| Relógio comum | cliente estima o relógio do servidor por ping (offset ± RTT/2) | base da sincronização áudio/vídeo |
| Vídeo | VP8 L1T3, apresentado assim que decodifica (sem atraso extra) | com áudio, passa a ser apresentado no ritmo do áudio |
| Controle | ACK por chegada, janela por espectador, camadas temporais, bitrate e escada por transmissor, segundo plano | o áudio entra com prioridade e regras próprias |
| Ciclo de vida | reconectando/retomada por token, janela de 5 s | o áudio segue o mesmo estado da transmissão |
| Painel | `/painel` local, métricas S/T/E/~ | ganha uma seção de áudio |

**CSP do proxy do Discord [medido]:**
- `script-src 'self' 'unsafe-eval' 'nonce-…' blob:`;
- `worker-src` = o próprio proxy e `blob:`;
- `media-src 'self' blob: data:`;
- `connect-src` = o próprio proxy (https/wss) e discord.com;
- `img-src` inclui `cdn.discordapp.com`.

Consequências: o módulo do AudioWorklet deve vir do mesmo domínio (arquivo próprio em `/assets/`), e o avatar do
Discord pode ser exibido na Activity.

---

## 1. Arquitetura proposta

```
TRANSMISSOR (aba externa, Chromium)                         SERVIDOR (Node)                         ESPECTADOR (Activity)
getDisplayMedia({video, audio})  ──vídeo──► VideoEncoder ─┐
        └─ trilha de áudio do sistema ─► AudioEncoder(Opus)├─WS─► repasse por espectador:  ─WS─►  VideoDecoder ─► fila de apresentação ─┐
getUserMedia({audio}) ─ microfone ─────► AudioEncoder(Opus)┘      áudio com prioridade,         AudioDecoder ─► AudioWorklet         │
                                                                  sem camadas, descarte          (buffer adaptativo + mixer)          │
       relógio do servidor (ping) ── carimbo de captura comum ──  por idade                       ▲ relógio de reprodução (mestre) ───┘
                                                                                                    ganho: fonte → transmissão → geral
```

Decisões principais:
1. **Codec: Opus via WebCodecs `AudioEncoder`/`AudioDecoder`**, quadros de 20 ms, um encoder por fonte.
   AAC (`mp4a.40.2`) como reserva [medido: ambos disponíveis no Edge 158].
2. **Duas fontes independentes por transmissão** (sistema e microfone): codificadas e enviadas separadamente;
   o espectador controla volume e mudo de cada uma.
3. **Mesmo WebSocket da transmissão**, com o cabeçalho v3. Um socket só de áudio fica como opção medida na Etapa D6, se
   o vídeo atrasar o áudio além da meta.
4. **O áudio é o relógio mestre** no espectador. O vídeo é apresentado quando chega a hora do quadro no relógio do áudio.
5. **Sem áudio, nada muda:** transmissões sem áudio continuam apresentando o vídeo assim que decodifica.

---

## 2. Fluxo completo (captura → reprodução)

**Transmissor**
1. O usuário escolhe o modo: só vídeo · vídeo + sistema · vídeo + microfone · vídeo + sistema + microfone.
2. `getDisplayMedia({ video, audio: modoTemSistema, systemAudio: 'include', suppressLocalAudioPlayback: false })`.
   - Se o modo pede sistema e a fonte escolhida não trouxe trilha de áudio, a transmissão segue **só com vídeo**
     e o aviso diz por quê.
3. Microfone: `getUserMedia({ audio: { deviceId, echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } })`,
   **em outro clique** (permissão separada).
4. Leitura: `MediaStreamTrackProcessor` (Chromium; já é exigido para o vídeo) → `AudioData`. Reserva: AudioWorklet de captura.
5. Carimbo de tempo (seção 5.1) → `AudioEncoder` (Opus, 48 kHz, 20 ms) → pacote v3 → WebSocket.
6. Ao parar a transmissão, desligar o microfone ou a fonte acabar: `track.stop()`, encoder fechado, estado "encerrado" enviado.

**Servidor**
7. Valida o pacote: versão 3, fonte anunciada, id da transmissão desta conexão, até 2 KB.
8. Repassa **só** a espectadores que pediram áudio daquela transmissão, com a política de prioridade e idade (seção 6).
   Nada é gravado e o conteúdo não é inspecionado.

**Espectador**
9. Cria o `AudioContext` e tenta iniciar. No Discord desktop ele já começa `running` **[medido na D0]**. Se ficar
   `suspended` (outros clientes, como foi no Edge automatizado), mostra o botão "Ativar áudio".
10. `AudioDecoder` (Opus) por fonte → `AudioData` → AudioWorklet (buffer por fonte, posição pelo carimbo de captura)
    → ganho da fonte → ganho da transmissão → ganho geral → saída.
11. O vídeo da mesma transmissão é segurado até a hora dele no relógio do áudio (seção 5.3).

---

## 3. Captura de áudio

### 3.1 Áudio do sistema (`getDisplayMedia`) — Chromium no Windows **[a confirmar na D0]**

| O usuário escolhe… | Áudio esperado | Observação |
|---|---|---|
| **Aba** do navegador | áudio só daquela aba | o mais limpo: sem Discord, sem outras transmissões (sem eco) |
| **Tela inteira** | áudio do **sistema** (caixa "Compartilhar áudio do sistema") | inclui tudo o que toca: jogo, **chamada de voz do Discord, a própria Activity** (risco de eco, seção 7) |
| **Janela** | historicamente **sem** áudio; versões recentes podem oferecer o áudio da janela | detectar em tempo de execução |
| Qualquer fonte com a caixa de áudio **desmarcada** | sem trilha de áudio | aviso e transmissão só com vídeo |

- **Detecção:** `stream.getAudioTracks().length`, `getSettings()` e `navigator.mediaDevices.getSupportedConstraints()`
  (para `systemAudio`, `suppressLocalAudioPlayback`, `restrictOwnAudio`, `windowAudio`). Nunca presumir.
- **Encerramento:** o evento `ended` da trilha de áudio (o usuário parou pelo navegador) desliga só o áudio, com aviso;
  o vídeo continua.

### 3.2 Microfone (`getUserMedia`)
- Permissão pedida só quando o usuário liga o microfone. Lista de dispositivos via `enumerateDevices()` depois da
  permissão, com o evento `devicechange`.
- **Mudo:** não envia pacotes e manda o estado `muted`. O espectador mostra "microfone mudo" em vez de silêncio
  ambíguo. A trilha fica aberta, então desmutar é imediato. "Desligar" fecha a trilha.
- **Dispositivo desconectado:** `ended` na trilha → estado `unavailable` e aviso. Se outro dispositivo surgir,
  oferecer a troca (nunca trocar sozinho).
- **Sistema e microfone separados** em todo o caminho: duas trilhas, dois encoders, dois fluxos, dois controles.

---

## 4. Codificação e transporte — comparação

| Alternativa | Latência | Qualidade | CPU | Edge/Chrome | Sincronização | Pacotes | Vários transmissores | Veredito |
|---|---|---|---|---|---|---|---|---|
| **WebCodecs `AudioEncoder` Opus** | 20 ms por quadro (10 ms possível) + lookahead do Opus | excelente a 64–96 kbps (estéreo) / 24–32 kbps (voz) | **[medido]** 10 s de estéreo a 96 kbps: codifica em 75 ms, decodifica em 30 ms | **[medido]** Edge 158: sim (inclusive 10/20 ms, FEC, DTX) | carimbo por pacote, total controle | ~160–240 B por 20 ms; cada pacote é **independente** **[medido]** | barato | **Escolhido** |
| WebCodecs AAC (`mp4a.40.2`) | maior (quadros de 1024 amostras ≈ 21 ms + atraso do encoder) | boa | parecido | **[medido]** sim no Edge 158; depende do SO | igual | pacotes dependentes do anterior em alguns perfis | ok | **reserva**, se o Opus faltar |
| `MediaRecorder` (WebM/Opus) | alta (fatias ≥ dezenas de ms + contêiner) | boa | baixa | **[medido]** `audio/webm;codecs=opus` sim | ruim: carimbos do contêiner, não por pacote | blocos WebM; perder um bloco quebra o fluxo | reprodução exige MediaSource (com buffer próprio) | rejeitado |
| Web Audio → PCM bruto | mínima | perfeita | baixíssima | sim | fácil | **1,5 Mbps por fonte estéreo** | ×8 fontes ×espectadores: inviável | rejeitado (só depuração) |
| Opus em WASM (biblioteca) | igual ao WebCodecs | igual | maior | universal | igual | igual | ok | desnecessário (dependência nova) |

**Detecção e reserva:**
- No transmissor: `AudioEncoder.isConfigSupported` para Opus (48 kHz, 2 ou 1 canal) → AAC → sem áudio, com aviso.
- No espectador: `AudioDecoder.isConfigSupported` para o codec anunciado. Sem suporte, o cartão mostra
  "este dispositivo não reproduz o áudio" e o vídeo segue normal.

**Parâmetros iniciais** (ajustáveis pelo controle, seção 6):

| Fonte | Canais | Bitrate | Quadro | Opções |
|---|---|---|---|---|
| Sistema | 2 | 96 kbps | 20 ms | `complexity: 8` |
| Microfone | 1 | 32 kbps | 20 ms | `usedtx: true` (silêncio quase não gasta) |

FEC (`useinbandfec`) não ajuda: o TCP não perde pacotes, só atrasa.

---

## 5. Sincronização áudio/vídeo

### 5.1 Referência temporal comum (no transmissor)
- Todo pacote (vídeo **e** áudio) leva `captureMs` **no relógio do servidor**, como o vídeo já faz hoje.
- Cada trilha tem um relógio próprio (`VideoFrame.timestamp`, `AudioData.timestamp`). Para cada trilha, o transmissor
  mantém `offset = mínimo recente de (agora − timestamp)`: a envoltória inferior, que descarta o atraso variável de
  entrega.
  - `captura_local = timestamp + offset` → `captureMs = clock.toServer(captura_local)`.
  - O mínimo é recalculado em janela móvel de 10 s, para acompanhar a deriva entre os relógios dos dispositivos.
- **[a confirmar na D0]:** se as trilhas de vídeo e áudio do mesmo `getDisplayMedia` já compartilham o domínio de
  tempo. Se sim, usa-se um offset só; se não, um por trilha, como acima.
- Hoje o vídeo usa o horário em que o quadro é processado. A D4 troca para o mesmo método do áudio, para os dois terem
  o mesmo erro sistemático.

### 5.2 Relógio de reprodução (no espectador)
- **Mestre = áudio.** Para cada transmissão com áudio há um atraso de reprodução `D` (ms).
- O pacote capturado em `captureMs` deve **tocar** quando o relógio do servidor marcar `captureMs + D`.
- Do relógio do servidor para o tempo do `AudioContext`: com `audioContext.getOutputTimestamp()` (par
  `contextTime`/`performanceTime`) e o offset do relógio do servidor, menos `outputLatency`
  (latência do dispositivo de saída, **estimada**). [medido: `getOutputTimestamp` existe; `outputLatency` = 0 sem
  dispositivo real]
- O AudioWorklet mantém **um buffer por fonte**, indexado por tempo:
  - cada pacote decodificado é escrito na posição do tempo dele;
  - lacunas viram silêncio com transição de 5 ms (sem estalo);
  - o mixer soma as fontes alinhadas.
- **Pacotes chegando em momentos diferentes:** áudio e vídeo nunca são casados pela ordem de chegada, só pelo
  `captureMs`. Um quadro de vídeo que chega antes espera; um pacote de áudio que chega depois da hora vira lacuna
  (e conta como "atrasado").

### 5.3 Vídeo no relógio do áudio
- O quadro decodificado vai para uma fila de apresentação de até 8 quadros e no máximo 300 ms.
- É desenhado quando `agora ≥ captureMs + D − 8 ms` (meio quadro de folga).
- Quadro atrasado: desenhado na hora. Se houver um mais novo pronto, o atrasado é descartado ("obsoleto").
- Sem áudio ativo (mudo geral ou transmissão sem áudio), a fila é desligada: comportamento atual, sem atraso.

### 5.4 Atraso adaptativo `D` (sem atraso desnecessário)
- `D = clamp(max(p95 do atraso de chegada do áudio, p95 do atraso "pronto para apresentar" do vídeo) + 20 ms, 60 ms, 400 ms)`,
  com os p95 em janela de 5 s.
- **Aumenta rápido:** num esvaziamento do buffer, salta para o novo valor.
- **Diminui devagar:** no máximo 10 ms a cada 2 s, por **compressão de tempo**: o worklet descarta 1 amostra a cada
  200, menos de 0,5% de mudança de velocidade, inaudível. Preferência para trechos de baixa energia.
- **Deriva de relógio** entre o dispositivo de captura e a saída: a mesma correção por amostra, guiada pelo erro entre
  a posição real e a esperada no buffer.
- **Teto duro:** se o buffer passar de `D + 200 ms` (rajada depois de um congelamento), pula para a frente descartando
  o excesso, sem acelerar por segundos.

### 5.5 Recuperar a sincronização
- **Reconexão do transmissor** (mesmo id, retomada): os buffers da transmissão são esvaziados, `D` volta ao valor
  inicial (120 ms) e a fila de vídeo é zerada. Áudio e vídeo recomeçam pelo primeiro pacote novo (o Opus não precisa
  de quadro-chave; o vídeo espera o quadro-chave, como hoje).
- **Reconexão do espectador:** o mesmo, para todas as transmissões.
- **Volta do segundo plano:** o áudio continuou tocando, porque o `AudioContext` não é limitado em abas ocultas
  **[a confirmar na D0 no Discord]**. O vídeo, que estava em 7,5 fps, só volta a acompanhar a fila.

---

## 6. Buffers, prioridade e congestionamento

Prioridades, na ordem pedida: (1) áudio com qualidade aceitável; (2) sem filas excessivas; (3) descartar o obsoleto
com segurança; (4) áudio atrasado não acumula; (5) o áudio não prejudica o vídeo; (6) o vídeo não prejudica o áudio.

| Ponto | Política proposta |
|---|---|
| Transmissor, antes de enviar | O portão do vídeo (≈ 250 ms em trânsito) **não** vale para o áudio: o áudio sempre sai. Pacote de áudio com mais de 300 ms desde a captura que ainda não saiu (fila do WebSocket > 512 KB) é descartado. |
| Transmissor, bitrate | O áudio só cai depois de o vídeo chegar ao degrau mínimo e continuar congestionado: sistema 96 → 64 → 48 kbps, depois mono 32; microfone 32 → 24 → 16. Volta com a mesma histerese do vídeo. |
| Servidor, por espectador | O áudio **ignora o teto de camadas** e entra na janela com uma folga extra (`janela + 48 KB`, ≈ 2–3 s de áudio de 4 transmissões); só cai acima do teto duro (1,5 MB). Pacote com **idade > 500 ms** no repasse é descartado (obsoleto). Descartar áudio **nunca** pede quadro-chave (cada pacote Opus é independente **[medido]**). |
| Servidor, segundo plano | Espectador oculto: vídeo a 7,5 fps (como hoje), **áudio inteiro**, porque o usuário pode estar ouvindo. |
| Espectador | Buffer = `D` (60–400 ms); teto `D + 200 ms`; acima disso, pulo. Falta de dados = silêncio suave e contador de "esvaziamentos". |
| Vídeo × áudio no mesmo TCP | Um quadro-chave grande atrasa os pacotes de áudio atrás dele (ex.: 70 KB a 2 Mbps ≈ 280 ms). Mitigações, em ordem: (a) a janela já limita o que fica no caminho; (b) `D` absorve; (c) **Etapa D6:** dividir quadros de vídeo grandes em pedaços de ≤ 16 KB intercalados com o áudio; (d) se ainda falhar a meta, um **WebSocket dedicado ao áudio**. |

**Limites de banda previstos:**
- Por transmissão: ≤ 128 kbps de áudio (96 + 32).
- Por espectador, com 4 transmissões e as 8 fontes: ≈ 0,5 Mbps, menos de 5% do vídeo nas mesmas condições.

---

## 7. Reprodução e experiência (Activity)

- **Botão "Ativar áudio"** sempre que o `AudioContext` estiver `suspended`. O autoplay é bloqueado sem gesto
  **[medido]**. Um clique em qualquer controle de áudio também serve.
- **Por transmissão:** volume, mudo e, por fonte, "Sistema" e "Microfone" com volume e mudo; indicador de nível
  (`AnalyserNode`) e ícones de estado (ativo / mudo no transmissor / indisponível / sem suporte).
- **Geral:** mudo geral e volume geral. Preferências por transmissão guardadas só na sessão (`sessionStorage`).
- **Nunca toca o áudio da própria transmissão** (marca `owner`, que já existe; também vale na prévia).
- **Eco e microfonia:**

| Risco | Causa | Mitigação |
|---|---|---|
| Eco do sistema | Transmissor com "tela inteira + áudio do sistema" ouve as outras transmissões pela Activity, e elas são recapturadas | Regra anti-eco: se a marca `owner` deste espectador transmite áudio do sistema, **os áudios das outras transmissões começam mudos** para ele, com o aviso "use fones ou compartilhe uma aba". Recomendar **aba**, que não captura o Discord. `restrictOwnAudio`/`suppressLocalAudioPlayback` quando houver suporte [a confirmar] |
| Voz duplicada | A chamada de voz do Discord já leva o microfone de todos | Microfone **desligado por padrão**, com aviso; mesmo ligado, a captura do sistema pode incluir a voz do Discord (aviso no transmissor) |
| Microfonia | Microfone do transmissor capta as caixas de som | `echoCancellation: true` (cancela só o áudio tocado pelo mesmo navegador, não o app do Discord) + aviso de fones |
| Duplicado no espectador | Dois cartões da mesma transmissão | Impossível: um cartão por id (ciclo de vida); um `AudioDecoder` por fonte e transmissão |

---

## 8. Várias transmissões (até 4)

- Cada transmissão tem vídeo, até 2 fontes de áudio, id, estado, volume e mudo **próprios**.
- Silenciar uma transmissão é só ganho 0 (desmutar é imediato) ou, em "Parar de assistir", o cancelamento da
  inscrição. As outras não mudam.
- A janela, a idade e o descarte são por espectador; o bitrate do áudio de uma transmissão só reage à subida dela.
  Um espectador lento perde áudio **dele** (lacunas), nunca o dos outros.
- **Custo estimado com 4 transmissões e 8 fontes no espectador:** decodificação ≈ 8 × 0,3% de um núcleo
  (pelo medido); mixagem no worklet desprezível.

---

## 9. Protocolo (novas mensagens)

**Pacote binário v3 (áudio), 24 bytes + carga Opus:**

| Byte | Conteúdo |
|---|---|
| 0 | versão = 3 |
| 1 | fonte (1 = sistema, 2 = microfone) |
| 2–3 | id da transmissão (conferido com a conexão, como no v2) |
| 4–7 | seq por fonte |
| 8–15 | `captureMs` (relógio do servidor, 1ª amostra) |
| 16–23 | timestamp do encoder (µs) |

**Mensagens JSON:**

| Direção | Mensagem | Conteúdo |
|---|---|---|
| T → S | `audio_config` | `{ sources: [{ source: 'system'\|'mic', codec, sampleRate, channels, frameMs, bitrate }] }` |
| T → S | `audio_state` | `{ source, state: 'live'\|'muted'\|'ended'\|'unavailable' }` |
| S → E | `streams` (já existe) | ganha `audio: { system?: {codec, sampleRate, channels, state}, mic?: {…} }`, só metadados |
| E → S | `subscribe` (já existe) | ganha `audio: true\|false`. O espectador antigo não recebe v3, então nada quebra |
| E → S | `audio_feedback` (a cada 1 s) | buffer, esvaziamentos e atraso por fonte (para o controle e o painel) |
| T/E → S | `metrics` (já existe) | ganha os campos de áudio da seção 10 |

---

## 10. Painel (`/painel`)

| Métrica | Origem | Tipo |
|---|---|---|
| Codec, taxa de amostragem, canais, bitrate alvo (por fonte) | T | medido (configuração real do encoder) |
| Bitrate de áudio enviado / recebido no servidor / recebido pelo espectador | T / S / E | medido |
| Pacotes enviados, recebidos, descartados (por idade, por janela) | T / S / E | medido |
| Buffer de áudio atual e `D` | E | medido |
| Esvaziamentos (falta de dados) por minuto | E | medido |
| Latência de áudio (captura → saída) | E | medida até o worklet + `outputLatency` **estimada** |
| **Diferença de sincronização A/V** | E | medida no espectador: `captureMs` do quadro na tela − `captureMs` do áudio tocando naquele instante (a parte da saída do SO é estimada) |
| Estado do microfone e do áudio do sistema | T | medido (estado da trilha) |
| Alertas novos | | áudio esvaziando; dessincronia acima de 80 ms por 5 s; fonte indisponível; espectador sem suporte; regra anti-eco ativa |

Nunca aparecem amostras, níveis gravados nem conteúdo; o nível de áudio é só um número momentâneo.

---

## 11. Segurança e privacidade

- Captura só pelos diálogos do navegador e só depois de clique; microfone em permissão separada.
- Indicadores visíveis no transmissor ("Áudio do sistema: ATIVO", "Microfone: ATIVO/MUDO") além dos do navegador.
- Nada é gravado; o servidor só repassa bytes, sem armazenar, decodificar ou registrar carga em logs (teste
  automatizado verifica). Nenhum serviço externo.
- Parar a transmissão encerra **todas** as trilhas (`track.stop()`). O `pagehide` faz o mesmo.

---

## 12. Identidade Discord e identificação automática

**Objetivo:** o nome e o avatar do transmissor vêm do Discord, verificados pelo servidor. Não é preciso digitar o nome,
mas um apelido continua possível.

### 12.1 O que já existe e o que foi verificado (somente leitura)
- **SDK 2.5.0 instalado [medido no código]:**
  - `commands.authorize`, `commands.authenticate`, `commands.getInstanceConnectedParticipants` /
    `getActivityInstanceConnectedParticipants`, evento `ACTIVITY_INSTANCE_PARTICIPANTS_UPDATE`;
  - participantes com `id`, `username`, `global_name`, `avatar` e `nickname`.
- **A aplicação oficial** (só consulta, nada é alterado) usa `ready → authorize(prompt: 'none') → troca do código no
  servidor → authenticate`. Ela valida o token em `GET /oauth2/@me`, que devolve o usuário **e a aplicação que emitiu o
  token**, e confere se o usuário está na instância (`activity-instances`, com token de bot).
- **A PoC hoje não tem** segredo de cliente nem token de bot configurados (o token de bot da PoC não existe neste
  ambiente).

### 12.2 Fluxo proposto
1. **Na Activity (espectador):** `sdk.ready()` → `authorize({ response_type: 'code', prompt: 'none', scope: ['identify'] })`.
   Só `identify`; nada de `guilds`, e-mail ou outros. Na 1ª vez o Discord mostra o consentimento.
2. O código vai **pelo WebSocket do espectador** (`{type: 'auth', code}`), nunca em URL.
3. **No servidor da PoC:**
   - troca o código em `https://discord.com/api/oauth2/token` com o **segredo do app de TESTE**, lido de uma variável
     de ambiente local (`POC_DISCORD_CLIENT_SECRET`, definida por você na máquina; nunca no chat nem no Git);
   - chama `GET /oauth2/@me` e exige `application.id` = id do app de teste e o escopo `identify`. Assim tokens de outra
     aplicação são recusados;
   - guarda **em memória, na conexão desse espectador**, só `{ id, username, global_name, avatar }`.
4. **O access token:**
   - nunca vai para disco, log, painel nem URL;
   - se o `authenticate` for necessário para listar participantes **[a confirmar na D0]**, ele volta à Activity pelo
     WebSocket e fica só na memória da página. Senão, o servidor o descarta logo após a validação.
5. **Participação na instância:**
   - com um token de bot do app de teste, o servidor confirma o usuário na instância, como na aplicação oficial;
   - sem ele, a lista de participantes do SDK serve **só para a interface** (quem está na Activity, avatares), nunca
     como prova de identidade. Limitação documentada.

### 12.3 Da Activity para a página externa de transmissão (autorização temporária)
1. O espectador identificado pede `{type: 'share_grant'}`.
2. O servidor cria uma **autorização de uso único**:
   - 128 bits aleatórios, **válida por 60 s**, presa a `{sala, id do usuário}`;
   - guardada só em memória; no máximo 5 por minuto por conexão.
3. O link aberto por `openExternalLink` leva a autorização no **fragmento** (`/share#…&grant=…`), que não vai em
   requisições HTTP nem em `Referer`. Ela **não é** credencial do Discord e não dá acesso a nada fora desta PoC.
4. A página de transmissão manda a autorização na **primeira mensagem do WebSocket**, e não na query string (a mudança
   também vale para a chave atual). O servidor confere existência, validade, sala e uso, **consome** a autorização e
   prende a identidade verificada à transmissão.
5. Reconexões usam o token de retomada (já existe), que carrega a mesma identidade. Uma transmissão nova precisa de
   autorização nova.

### 12.4 Exibição, apelido e saídas
- O cartão mostra avatar (`cdn.discordapp.com`, permitido pela CSP **[medido]**; sem avatar, o padrão do Discord) e
  o nome `global_name ?? username`.
- **Apelido opcional:** limpo como o nome de hoje e exibido como "Apelido · ✓ @username". O `@username` verificado
  sempre aparece, então ninguém se passa por outro.
- **Não confiar no navegador:** `name`, id ou avatar enviados pela página são ignorados quando há identidade
  verificada. Sem ela, o nome digitado aparece com o selo **"não verificado"**.
- **Saiu e entrou de novo:** a nova conexão autentica de novo (silenciosamente, com `prompt: 'none'`). O servidor
  atualiza nome e avatar das transmissões daquele usuário.
- **Falhas:**
  - segredo ausente, autorização recusada, Discord fora do ar (5xx) ou tempo esgotado → fluxo atual, com nome digitado
    e "não verificado";
  - nova tentativa com espera crescente;
  - a transmissão nunca depende do Discord para funcionar.

### 12.5 Testes previstos (identidade)
- Autorização reutilizada, expirada, de outra sala ou inventada → recusada.
- Nome ou id forjado pela página → ignorado com identidade presente.
- Token de outra aplicação → recusado (`/oauth2/@me`, com o Discord simulado).
- Nenhum token, código ou autorização em logs, painel, `streams`, URL de WebSocket ou HTML.
- Discord indisponível ou limitando (429) → transmissão segue, com "não verificado".
- Saiu e entrou → nome e avatar atualizados, sem duplicar o cartão.
- Apelido → exibido com `@username` verificado.
- Limite de autorizações por minuto.

---

## 13. Estrutura de arquivos prevista

| Arquivo | Novo/alterado | Conteúdo |
|---|---|---|
| `src/audio/capture.js` | novo | fontes, permissões, dispositivos, estados |
| `src/audio/encode.js` | novo | AudioEncoder, carimbo comum, pacotes v3, bitrate adaptativo |
| `src/audio/sync.js` | novo (puro, testável) | relógio servidor ↔ AudioContext, controle de `D`, deriva |
| `src/audio/player.js` | novo | AudioContext, decoders, ganhos, fila de vídeo no relógio do áudio |
| `src/audio/playout-worklet.js` | novo (asset próprio, mesmo domínio — CSP) | buffer por tempo, mixagem, correção por amostra |
| `src/identity.js` | novo | autorização no SDK, envio do código, autorização de transmissão |
| `identity.mjs` | novo (servidor) | troca do código, `/oauth2/@me`, autorizações temporárias |
| `src/common.js` | alterado | `packAudio`/`unpackAudio` |
| `server.mjs` | alterado | v3, política de áudio por espectador, `hello` pelo WebSocket, identidade |
| `src/publisher.js`, `src/viewer.js`, `build.mjs` | alterados | interface de modo, controles, "Ativar áudio", avatar |
| `monitor.mjs`, `src/painel.js`, `src/painel-alerts.js` | alterados | métricas e alertas de áudio e identidade |
| `stress/browser.mjs` | alterado | opções de teste: `--use-fake-device-for-media-stream`, `--use-fake-ui-for-media-stream`, `--autoplay-policy=no-user-gesture-required` (só nos testes) |
| `test/audio-*.test.mjs`, `test/identity.test.mjs`, `e2e/audio.e2e.mjs`, `stress/run-network.mjs` (cenários de áudio) | novos/alterados | seção 14 |

**Nenhuma dependência nova:** WebCodecs, Web Audio e o SDK do Discord já estão disponíveis.

---

## 14. Matriz de testes

| # | Cenário | Como (automatizado, salvo indicação) | Critério |
|---|---|---|---|
| 1 | Vídeo sem áudio | e2e atual | métricas de vídeo iguais às de hoje (regressão N1–N11) |
| 2 | Vídeo + sistema | fonte sintética com "claquete": um flash de vídeo e um bip no mesmo `captureMs` a cada 2 s | dessincronia medida pela detecção do flash na imagem e do bip no áudio |
| 3 | Vídeo + microfone | microfone falso do navegador (bip) | idem; estado mudo/ativo |
| 4 | Vídeo + sistema + microfone | as duas fontes sintéticas | mixagem; volumes independentes |
| 5 | 4 transmissores simultâneos | 4 × (sistema + microfone) | CPU, banda, dessincronia por transmissão |
| 6 | Vários espectadores | 3 espectadores, um lento | o lento não afeta os outros (áudio e vídeo) |
| 7 | Mudo/desmudo | transmissor e espectador, por fonte, por transmissão e geral | efeito ≤ 100 ms; nada vaza com mudo |
| 8 | Desconexão/reconexão | queda de transmissor e de espectador (proxy) | sincronia recuperada em ≤ 2 s após a volta |
| 9 | Dispositivo desconectado | parar a trilha falsa do microfone | só o microfone some, com aviso |
| 10 | Autoplay bloqueado | navegador SEM a opção de autoplay | botão "Ativar áudio"; nada toca antes do clique |
| 11 | Rede limitada | cenários N3/N4/N5 com áudio | áudio sem esvaziamentos enquanto o vídeo se adapta |
| 12 | Aba em segundo plano | e2e de segundo plano com áudio | áudio contínuo; vídeo a 7,5 fps |
| 13 | Sessão longa | 30 min | dessincronia sem deriva acumulada; memória estável |
| 14 | Discord real | manual | áudio, sincronia, eco e autoplay dentro do cliente do Discord |
| 15 | Privacidade | logs, painel e relatórios | nenhuma carga de áudio ou token |

**Metas (objetivo; medidas, não garantidas):**

| Métrica | Meta local | Meta pela internet (rede compatível) |
|---|---|---|
| Dessincronia A/V \|p95\| | ≤ 40 ms (limite de percepção: ~45 ms com áudio adiantado, ~125 ms atrasado) | ≤ 80 ms |
| Latência de áudio captura → saída (p95) | ≤ 150 ms | ≤ 300 ms |
| Esvaziamentos de áudio | 0 por minuto em rede estável | ≤ 1 por minuto em rede limitada compatível |
| CPU de áudio por transmissão (codificar + decodificar) | ≤ 2% de um núcleo | |
| Banda de áudio por transmissão | ≤ 130 kbps | |
| Efeito no vídeo | FPS igual; latência do vídeo + no máximo `D` quando há áudio | |

**Garantias de projeto** (verificadas por teste, não por meta):
- nenhuma captura sem clique e permissão;
- nada gravado ou registrado;
- trilhas fechadas ao parar;
- o próprio áudio nunca toca;
- o buffer nunca passa de `D + 200 ms`;
- isolamento por espectador;
- a transmissão funciona sem a identidade do Discord.

---

## 15. Riscos e limitações

| Risco | Impacto | Como tratar |
|---|---|---|
| Iframe do Discord sem `allow="autoplay"` ou com regras próprias de áudio | sem som até um clique; talvez nem assim | D0: verificar no cliente real; o botão "Ativar áudio" cobre o caso comum |
| AudioWorklet bloqueado no proxy (CSP) | sem reprodução precisa | módulo no mesmo domínio (permitido por `script-src 'self'`); reserva: `AudioBufferSourceNode` agendado |
| Decodificação Opus indisponível no cliente do Discord (Electron antigo, celular) | sem áudio naquele dispositivo | detecção e aviso; o vídeo continua |
| Domínios de tempo diferentes entre as trilhas | dessincronia fixa | offset por trilha (5.1) + medição com claquete |
| Quadros-chave grandes à frente do áudio no mesmo TCP | picos de atraso do áudio | `D` + fragmentação (D6) + socket dedicado, se necessário |
| Eco por captura do sistema (tela inteira) | outros ouvem a si mesmos com atraso | regra anti-eco, recomendar aba, fones |
| Voz duplicada com a chamada do Discord | ruído, confusão | microfone desligado por padrão e aviso |
| Áudio de janela no Windows | pode não existir | detecção em tempo de execução |
| Sem token de bot da PoC | não dá para provar que o usuário está na instância | identidade continua verificada por `/oauth2/@me`; participação documentada como não verificada |
| Segredo do app de teste ausente | sem identidade automática | o fluxo atual continua, com "não verificado" |

---

## 16. Plano de implementação (etapas pequenas, cada uma com testes e sem quebrar o vídeo)

| Etapa | Entrega | Precisa de você? |
|---|---|---|
| **D0** Verificações reais | captura de aba/tela/janela com áudio no Edge (manual); no cliente do Discord: autoplay, `AudioContext`, AudioWorklet pelo proxy, decodificação Opus; domínio de tempo das trilhas | sim: ~15 min de teste manual guiado |
| **D1** Protocolo e repasse | pacote v3, `audio_config`/`audio_state`, inscrição com áudio, política de idade e janela no servidor; testes com pacotes sintéticos | não |
| **D2** Áudio do sistema no transmissor | modos de compartilhamento, detecção de trilha, Opus, carimbo comum, indicadores | teste manual da captura real |
| **D3** Reprodução básica | "Ativar áudio", decodificação, worklet com `D` fixo, volume e mudo por transmissão, regra "nunca o próprio áudio" | não |
| **D4** Sincronização | `D` adaptativo, vídeo no relógio do áudio, deriva, claquete automática | não |
| **D5** Microfone | dispositivos, mudo, desconexão, segunda fonte, mixagem, volumes por fonte | teste manual com microfone real |
| **D6** Congestionamento | prioridade, idade, bitrate de áudio, fragmentação de quadros grandes (se medido necessário), cenários de rede com áudio | não |
| **D7** Painel | métricas e alertas de áudio | não |
| **D8** Eco e casos de borda | regra anti-eco, segundo plano, reconexões, sessão longa | teste manual com 2–3 pessoas |
| **ID1** Identidade no servidor | troca do código, `/oauth2/@me` (Discord simulado nos testes), identidade na conexão | você define `POC_DISCORD_CLIENT_SECRET` localmente |
| **ID2** Autorização temporária | autorização de uso único, `hello` pelo WebSocket (sem segredos na query) | não |
| **ID3** Interface | avatar, nome verificado, apelido, "não verificado", participantes | teste no Discord |

As etapas ID podem ser feitas antes ou em paralelo às de áudio: não dependem delas.
