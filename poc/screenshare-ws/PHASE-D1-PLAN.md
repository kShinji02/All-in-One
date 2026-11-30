# Phase D · D1 — Protocolo de áudio e repasse no servidor (PLANO, sem implementação)

> Status: **planejamento**. Nada da D1 foi implementado. Começa só com autorização explícita.
> Base: `PHASE-D-AUDIO-PLAN.md` (seções 6, 9 e 16) e `D0-RESULTADOS.md`. Escopo: só `poc/screenshare-ws/`.

## 1. Objetivo

Preparar o **caminho do áudio no servidor** e o **formato dos pacotes**, sem nenhum áudio real ainda:
1. O servidor aceita pacotes de áudio (v3) de um transmissor e os repassa **só** a espectadores que pediram áudio
   daquela transmissão.
2. O áudio tem **prioridade sobre o vídeo** no controle por espectador. Pacotes atrasados ou que não cabem são
   descartados com segurança (sem acumular), sem quebrar o vídeo.
3. Tudo verificável com **pacotes sintéticos** em testes automatizados. A captura real fica para a D2 e a reprodução
   para a D3.

**Critério principal:** com a D1 ligada e **sem áudio na sala**, o comportamento do vídeo é **idêntico** ao de hoje.

## 2. Fora do escopo (etapas seguintes)

| Fora da D1 | Etapa |
|---|---|
| Captura (`getDisplayMedia`/`getUserMedia`), `AudioEncoder`, interface do transmissor | D2 / D5 |
| `AudioDecoder`, AudioWorklet, volumes, "Ativar áudio" | D3 |
| Sincronização (`D` adaptativo, vídeo no relógio do áudio, claquete) | D4 |
| Bitrate de áudio adaptativo, fragmentação de quadros de vídeo, socket dedicado | D6 |
| Telas do painel com áudio (a D1 só expõe contadores no `/poc-api/painel/estado`) | D7 |
| Identidade Discord | ID1–ID3 |

## 3. Onde entra no código atual (análise, sem mudar nada)

| Ponto (arquivo:linha atual) | Hoje | Na D1 |
|---|---|---|
| `server.mjs:717` (`attach`, mensagem binária) | exige `data[0] === FRAME_VERSION` (2); qualquer outro valor fecha a conexão com `invalid_frame` | versão **3** → `forwardAudio()`; versão 2 → `forward()` (sem mudança); outras → como hoje |
| `server.mjs:720` (`notePublisherFrame`) | conta bytes (ACK da subida) e amostra o atraso de chegada | os bytes do áudio **entram** na contagem do ACK (o transmissor também vai contá-los na D2); o atraso de chegada continua só do vídeo nesta etapa |
| `server.mjs:329` (`forward`) | repasse do vídeo com camadas e janela por espectador | **sem mudança** |
| `server.mjs:636` (`subscribe`) | cria `sub` com `needsKey`, `decodeCap`… | aceita `audio: true/false` → `sub.audio`; nova mensagem `audio_subscribe` liga ou desliga sem mexer no vídeo |
| `server.mjs:241` (`describeStream`) | id, nome, config, estado, qualidade | + `audio: { system?, mic? }`, só metadados (codec, taxa, canais, estado) |
| `server.mjs:690` (`attach`) / `:763` (reconectando) / `:673` (`endStream`) | ciclo de vida do vídeo | o estado do áudio acompanha: na retomada, o transmissor reenvia `audio_config`; no encerramento, some junto |
| `server.mjs:795` (estatísticas da transmissão) | contadores do vídeo | + `audio: { in, out, bytesIn, bytesOut, droppedAge, droppedWindow, droppedUndeclared, droppedRate }` por fonte |
| `monitor.mjs:122` (`rates`) | taxas do vídeo | + taxas do áudio por fonte (**S**, medidas no servidor) |
| `src/common.js:54/67` | `packFrame`/`unpackFrame` (v2) | + `packAudio`/`unpackAudio` (v3), funções puras usadas pelos testes agora e pelos clientes na D2/D3 |
| Espectador (`src/viewer.js`) | trata **qualquer** mensagem binária como vídeo | **sem mudança na D1**: como ele nunca pede áudio, o servidor nunca lhe envia v3. Isso protege espectadores antigos |

## 4. Protocolo

### 4.1 Pacote binário v3 (áudio): 24 bytes de cabeçalho + carga

| Bytes | Campo | Validação no servidor |
|---|---|---|
| 0 | versão = **3** | — |
| 1 | fonte: 1 = sistema, 2 = microfone (bits 2–7 reservados = 0) | fonte anunciada em `audio_config`; senão, descarta e conta |
| 2–3 | id da transmissão (LE) | igual ao id **desta conexão** (como no v2); diferente → fecha com `wrong_stream`, como hoje |
| 4–7 | seq por fonte (LE) | só informativo (contagem de lacunas no painel) |
| 8–15 | `captureMs` no relógio do servidor (float64 LE), 1ª amostra do pacote | finito; idade usada no descarte (6.2) |
| 16–23 | timestamp do encoder (µs, float64 LE) | finito |
| 24… | carga (Opus/AAC), sem inspeção | 1 a **2.048 bytes** (um quadro Opus de 20 ms tem no máximo 1.275 B); fora disso, descarta e conta |

**Limite de taxa por fonte:** até 120 pacotes/s (quadros de 10 ms = 100/s). O excesso é descartado e contado, sem
derrubar a conexão (não pode prejudicar o vídeo).

### 4.2 Mensagens JSON

| Direção | Mensagem | Conteúdo | Regras |
|---|---|---|---|
| T → S | `audio_config` | `{ sources: [{ source: 'system'\|'mic', codec: 'opus'\|'mp4a.40.2', sampleRate: 8000–48000, channels: 1\|2, frameMs: 10\|20, bitrate: 6000–256000 }] }` | lista fechada de valores; até 2 fontes; substitui a anterior; vira metadado em `streams` |
| T → S | `audio_state` | `{ source, state: 'live'\|'muted'\|'ended'\|'unavailable' }` | só para fonte anunciada; `streams` reenviado **só se mudar** |
| S → E | `streams` (existente) | + `audio: { system?: { codec, sampleRate, channels, state }, mic?: {…} }` | nunca carga; nunca dados do dispositivo |
| E → S | `subscribe` (existente) | + `audio: boolean` (padrão **false**) | sem o campo = comportamento atual |
| E → S | `audio_subscribe` (nova) | `{ stream, audio: boolean }` | liga ou desliga o áudio sem tocar na inscrição de vídeo; não pede quadro-chave |

Compatibilidade: transmissores antigos não enviam v3 nem `audio_config`; espectadores antigos não pedem áudio.
Nada muda para eles.

## 5. Estado no servidor

```
stream.audio = {
  sources: { system?: { codec, sampleRate, channels, frameMs, bitrate, state }, mic?: {…} },
  stats:   { system?: { in, out, bytesIn, bytesOut, droppedAge, droppedWindow, droppedUndeclared, droppedRate, lastAt }, mic?: {…} },
  rate:    { system?: { second, count }, mic?: {…} },   // limite de 120 pacotes/s
}
sub.audio = false | true                              // por espectador × transmissão
sub.audioStats = { out, droppedAge, droppedWindow }   // para o painel (D7)
```

Ciclo de vida:
- **Reconectando:** `stream.audio.sources[*].state = 'reconnecting'` apenas para exibição; o pedido de áudio dos
  espectadores é mantido.
- **Retomada:** o transmissor reenvia `audio_config` (contadores preservados).
- **Encerrada:** tudo removido junto com a transmissão.

## 6. Política de repasse e prioridade (por espectador)

### 6.1 Ordem de decisão para cada pacote de áudio
1. Espectador sem `sub.audio` → não envia.
2. Socket do espectador fechado ou `bufferedAmount` acima do limite de memória atual (2,4 MB) → descarta (`droppedWindow`).
3. **Idade:** `agora − captureMs > audioMaxAgeMs` (**500 ms**, com folga para o erro do relógio de ±RTT/2) → descarta
   (`droppedAge`). Vale para todos os espectadores; é o "obsoleto".
4. **Janela com prioridade:**
   - limite do áudio = `janela do vídeo + audioCreditBytes` (**48 KB**, ≈ 2–3 s de áudio de 4 transmissões);
   - acima disso → descarta (`droppedWindow`). **Nunca** pede quadro-chave e nunca marca `needsKey`, porque cada pacote
     Opus é independente (medido na D0);
   - o áudio **ignora** o teto de camadas e o teto de segundo plano (o usuário pode estar ouvindo fora da Activity,
     como na D0/A5).
5. Envia o **mesmo buffer** a todos (sem cópia) e soma em `link.sent`. O ACK do espectador já conta todos os bytes
   binários, então o áudio entra no controle sem mudança no espectador.

### 6.2 O vídeo não prejudica o áudio, e vice-versa
- **Áudio sobre vídeo:** o crédito extra faz o vídeo ser descartado ou desbastado primeiro.
- **Vídeo protegido:** o áudio ocupa ≤ 0,5 Mbps no pior caso (4 transmissões × 2 fontes); seus bytes entram na janela
  e na estimativa de fila, então o controle do vídeo enxerga a banda real.
- **Medido, não resolvido na D1:** o bloqueio dentro do TCP (um quadro-chave grande à frente do áudio). A D1 só
  **mede** isso nos testes (atraso do áudio atrás de quadros-chave); a mitigação é na D6.

### 6.3 Transmissor (só preparação)
Na D1 não há transmissor de áudio. Ficam documentados os contratos para a D2:
- somar os bytes do áudio em `s.net.sent` (o ACK do servidor os conta);
- **não** passar o áudio pelo portão do vídeo;
- descartar pacotes de áudio com mais de 300 ms na fila do WebSocket.

## 7. Painel e métricas (só dados na D1)

`/poc-api/painel/estado` ganha, por transmissão e fonte, só com origem **S** (medido no servidor):
- codec, taxa e canais (do `audio_config`);
- estado;
- pacotes/s e kbps de entrada e saída;
- descartes por motivo (idade, janela, não anunciada, taxa).

Por espectador: áudio pedido sim/não, pacotes enviados e descartados. A interface do painel muda só na D7.

## 8. Segurança e privacidade
- A carga nunca é lida, decodificada, registrada ou guardada. Testes verificam que logs, `streams`, painel e relatórios
  não contêm bytes da carga.
- Pacotes v3 só pela conexão autenticada do transmissor (mesmo id conferido). Espectador que envia binário continua
  sendo desconectado (como hoje).
- Limites de tamanho, taxa e idade evitam abuso de memória e banda.

## 9. Testes da D1

**Novo arquivo `test/audio-protocol.test.mjs`** (servidor real, clientes WebSocket sintéticos em Node):

| # | Teste | Critério |
|---|---|---|
| 1 | `packAudio` ↔ `unpackAudio` | campos idênticos; tamanho 24 + carga |
| 2 | v3 é repassado só a quem pediu áudio | espectador com `audio: true` recebe os bytes **idênticos**; sem pedido não recebe nada; v2 continua indo a todos os inscritos |
| 3 | espectador "antigo" (sem campo `audio`) | nunca recebe v3; o vídeo é igual ao de hoje |
| 4 | `audio_subscribe` liga e desliga | efeito imediato; sem quadro-chave pedido; vídeo intacto |
| 5 | fonte não anunciada / carga vazia / > 2.048 B / campos não finitos | descartados e contados; conexão **mantida**; vídeo segue |
| 6 | id de outra transmissão no v3 | fecha com `wrong_stream` (como o v2) |
| 7 | limite de taxa | 200 pacotes/s → ~120 passam, o resto é contado em `droppedRate` |
| 8 | idade | `captureMs` 600 ms no passado → descartado (`droppedAge`); 100 ms → passa |
| 9 | **prioridade sob congestionamento** | espectador que para de confirmar: o vídeo é desbastado ou descartado, o áudio continua até o crédito; em trânsito ≤ janela + 48 KB; **nenhum** pedido de quadro-chave por causa do áudio |
| 10 | espectador lento não afeta o rápido | o rápido recebe 100% do áudio e do vídeo |
| 11 | segundo plano | espectador oculto: vídeo a 7,5 fps, **áudio inteiro** |
| 12 | ciclo de vida | queda → estado do áudio "reconectando"; retomada com `audio_config` → continua no mesmo id; encerramento → some |
| 13 | ACK do transmissor conta o áudio | bytes do ACK = vídeo + áudio recebidos |
| 14 | privacidade | carga marcada (bytes únicos) não aparece em log, `streams`, painel nem relatórios |
| 15 | painel | contadores S do áudio no snapshot; nada de carga |

**Medição exploratória (não é critério de aceite):** um cenário de rede em `stress/` com vídeo real (Edge) + pacotes de
áudio sintéticos injetados por um transmissor Node. Mede o atraso do áudio atrás de quadros-chave (subsídio para a D6).

**Regressão obrigatória:** todas as suítes atuais (unitárias, e2e de ciclo de vida, painel e segundo plano,
resiliência) e os cenários de rede N1, N4 e N11, com os mesmos resultados dentro do ruído das execuções anteriores.

## 10. Critérios de aceite da D1
1. Os 15 testes novos e todas as suítes atuais passam.
2. Sem áudio na sala, N1/N4/N11 ficam dentro do ruído já medido (p95 do vídeo e FPS).
3. Sob congestionamento sintético (teste 9), o áudio entregue ≥ 95% enquanto o vídeo é reduzido, com o em trânsito
   limitado.
4. Nenhum pedido de quadro-chave causado por áudio.
5. Nenhuma carga em logs, painel ou mensagens JSON.

## 11. Riscos da D1

| Risco | Mitigação |
|---|---|
| Quebrar o vídeo ao mexer no repasse binário | o caminho v2 não muda; o v3 vai para outra função; a regressão completa é critério de aceite |
| Diferença entre os bytes contados pelo transmissor e pelo servidor (ACK) quando o áudio existir | contrato documentado (6.3) e teste 13; o transmissor só passa a enviar áudio na D2 |
| Crédito de 48 KB grande ou pequeno demais | valor configurável (`LIMITS`); revisto na D6 com medição real |
| Relógio do transmissor errado → idade errada | folga de 500 ms (> RTT/2 típico); a idade é contada **por fonte** no painel para diagnosticar |

## 12. Entregas e esforço estimado

| Entrega | Tamanho aproximado |
|---|---|
| `src/common.js` — `packAudio`/`unpackAudio` | ~40 linhas |
| `server.mjs` — v3, `audio_config`/`audio_state`/`audio_subscribe`, política de repasse, estado e estatísticas | ~180 linhas |
| `monitor.mjs` — contadores e taxas de áudio (S) | ~40 linhas |
| `test/audio-protocol.test.mjs` | 15 testes |
| Documentação (`PHASE-D-AUDIO-PLAN.md`, `README.md`) | — |

Sem dependências novas. Sem mudança no Discord, na produção ou em credenciais.

---

## 13. Resultado da implementação (2026-11-25)

> **Status: D1 IMPLEMENTADA e verificada.** Nenhuma captura, reprodução, microfone ou sincronização foi implementada.
> A D2 só começa com nova autorização.

### 13.1 Arquivos

| Arquivo | Mudança |
|---|---|
| `src/common.js` | `AUDIO_VERSION`, `AUDIO_SOURCES`, `packAudio`, `unpackAudio` (puros; ainda não usados pelas páginas) |
| `server.mjs` | limites de áudio em `LIMITS`; `parseAudioConfig`; `forwardAudio` (v3) separado do `forward` do vídeo, que não mudou; `audio_config`, `audio_state` e `audio_subscribe`; campo `audio` no `subscribe`; metadados `audio` em `streams` ("reconectando" durante a queda); bytes do áudio no ACK da subida; contadores por fonte e por espectador |
| `monitor.mjs` | `server.audio` por fonte (configuração, estado, pacotes/s, kbps de entrada e saída, descartes por motivo) e `server.audio` por espectador (pedido, enviados, descartados), só com origem S |
| `test/audio-protocol.test.mjs` | **novo**: 15 testes (1–8, 9+10, 9b, 11–15) |
| `stress/probe-audio-hol.mjs` | **novo**: medição exploratória do áudio atrás de quadros-chave |

Nenhuma página do espectador ou do transmissor mudou de comportamento. A única diferença visível é o campo
`audio: null` na lista de transmissões, que os clientes atuais ignoram.

### 13.2 Testes

| Suíte | Resultado |
|---|---|
| D1 — `test/audio-protocol.test.mjs` | **15/15** |
| PoC B — todas as unitárias (servidor, ciclo de vida, controle, indicadores, painel, segundo plano, D0, D1) | **88/88** |
| e2e — ciclo de vida / painel / segundo plano (Edge real) | 8/8 · 4/4 · 5/5 |
| Resiliência (`run-stress`) | todos os itens ok |
| PoC A | 8/8 |

Destaques medidos nos testes da D1:
- **Prioridade sob congestionamento real** (espectador a 1 Mbps, ~2 Mbps de vídeo + ~100 kbps de áudio):
  - o lento recebeu **100% do áudio**, com o vídeo reduzido a 53–64% (duas execuções) e no máximo 80–97 KB em trânsito;
  - o espectador rápido recebeu 100% do áudio e 100% do vídeo.
- Descartar áudio **nunca** pediu quadro-chave (teste 9b, com ~600 KB de áudio contra um espectador travado).
- Espectador em segundo plano: vídeo só na camada base, **áudio inteiro**.
- Idade (600 ms descartado, 100 ms entregue), taxa (≤ 120/s por fonte, isolada entre fontes), tamanho, fonte não
  anunciada e campos inválidos: descartados e contados, **sem derrubar a conexão nem o vídeo**.

### 13.3 Cenários de rede (sem áudio na sala: o vídeo precisa ficar igual)

| Cenário | Antes da D1 (histórico) | Depois da D1 |
|---|---|---|
| N1 (estável, 3 × 1) | p95 15–17 ms, 30 fps | p95 17 ms, 30 fps |
| N4 (espectador a 2 Mbps) | 3–5 fps, p95 400–498 ms | 3–5 fps, p95 423–436 ms |
| N11 (4 × 2, um lento) — espectador rápido | 30 fps, p95 16–18 ms | 1ª execução: 30 fps, **p95 46–48 ms**; repetição: 30 fps, **p95 19–22 ms** |
| N10 (4 × 2, controle) | p95 18–24 ms | p95 26–31 ms |

**Desvio registrado (N11, 1ª execução):** o p95 do espectador rápido subiu para 46–48 ms. Na mesma execução, a CPU
média da máquina estava em **52,9%** (era 32,7% na execução de referência), com 12 processos do Discord rodando fora
do teste. O navegador do teste ficou parecido (2,1 → 2,4 núcleos). A repetição deu **19–22 ms** (CPU da máquina 59,5%),
e o N10 de controle, sem espectador lento, deu 26–31 ms com a CPU a 65%. O vídeo não passa pelo código novo, e sem
áudio na sala o único efeito da D1 é o campo `audio: null`. Conclusão: **variação por carga externa da máquina, não
regressão da D1**, mas registrada porque a 1ª execução ficou fora do histórico. Para comparações finas, repetir os
cenários com a máquina sem o Discord e jogos abertos.

### 13.4 Medição exploratória (subsídio para a D6)

`stress/probe-audio-hol.mjs`: transmissor e espectador sintéticos; vídeo de ~1,4 Mbps com quadro-chave de 70 KB a
cada 3 s; áudio de 20 ms; espectador atrás de um proxy limitado; 20 s; 1.000 pacotes de áudio, **todos entregues**,
0 descartes.

| Link | Atraso do áudio até 500 ms depois de um quadro-chave (p50 / p95 / máx.) | Resto do tempo (p95) | Quadro-chave na velocidade do link |
|---|---|---|---|
| 10 Mbps | 16 / 17 / 17 ms | 17 ms | 57 ms |
| 3 Mbps | 17 / **96** / 113 ms | 17 ms | 191 ms |
| 2 Mbps | **128 / 205 / 209 ms** | 33 ms | 287 ms |

Interpretação:
- o bloqueio dentro do TCP é real e cresce quanto mais perto da capacidade está o link (até ~200 ms a 2 Mbps);
- longe da capacidade, é desprezível;
- confirma a necessidade, na D4/D6, de que o buffer adaptativo `D` absorva esses picos e de avaliar a fragmentação
  de quadros grandes (ou um socket só de áudio) se a meta de latência não for atingida em links limitados.

### 13.5 Critérios de aceite

| Critério | Resultado |
|---|---|
| 15 testes novos e todas as suítes passam | ✔ 15/15; 88/88 no total; e2e e resiliência ok |
| Sem áudio, o vídeo fica igual (N1/N4/N11 dentro do ruído) | ✔ N1 e N4; N11 ✔ na repetição. A 1ª execução ficou fora do histórico por carga externa (13.3) |
| Áudio ≥ 95% sob congestionamento, com o vídeo reduzido | ✔ 100% (vídeo a 53–64%) |
| Nenhum quadro-chave causado por áudio | ✔ (testes 4 e 9b) |
| Nenhuma carga em logs, painel ou JSON | ✔ (teste 14) |

### 13.6 Limitações conhecidas depois da D1
- **Bloqueio dentro do TCP** (13.4): não mitigado na D1, como planejado; fica para a D6.
- **Idade calculada com o relógio estimado do transmissor (±RTT/2).** A folga de 500 ms cobre RTTs normais; um
  relógio muito errado descartaria áudio válido. É visível no painel (`dropped.age`).
- **Limite de taxa por segundo-calendário:** uma rajada que cruza a virada do segundo pode passar até 2 × 120 pacotes
  em ~1 s (aceito; impede o abuso, não suaviza picos).
- **Crédito de 48 KB:** valor inicial, a revisar na D6 com áudio real de 4 transmissões.
- **Taxas por fonte no painel:** a primeira leitura depois que uma fonte começa já é calculada a partir de zero
  (ajuste feito durante a D1).
