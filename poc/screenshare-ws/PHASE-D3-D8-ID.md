# Phase D · D3–D8 e ID1–ID3 — reprodução, sincronização, microfone, congestionamento, painel, casos de borda e identidade (2026-11-26; D6 c em 2026-11-28)

Plano oficial: `PHASE-D-AUDIO-PLAN.md`, seção 16. Todo o código está em `poc/screenshare-ws/`.

**Como ler as evidências:**
- **[auto-sintético]:** teste automático com fonte sintética (osciladores, quadros desenhados) no Edge real sem janela;
- **[auto-captura real]:** teste automático pelo `getDisplayMedia` de verdade (a aba é escolhida pelo título por uma opção de teste do Chromium);
- **[manual pendente]:** depende de você (`ROTEIRO-MANUAL-FINAL.md`).

Os números das suítes estão no relatório final (`FINAL-PROJECT-REPORT.md`, seção 5); aqui ficam as medições que justificam cada decisão.

## D3 — Reprodução básica · implementada; aguarda validação manual (ouvir no Discord)

**Entrega (plano, 2 e 7):**
- `src/audio/player.js`:
  - `AudioDecoder` (Opus) por fonte e transmissão;
  - relógio do servidor → quadro do `AudioContext` (`getOutputTimestamp`);
  - ganhos fonte → transmissão → geral;
  - "Ativar áudio".
- `src/audio/playout-worklet.js` (asset no mesmo domínio, exigência da CSP do proxy):
  - um buffer circular por fonte, indexado pelo quadro absoluto;
  - mixer, com rampa de 5 ms nas lacunas (antecipada pela leitura adiante);
  - conta os esvaziamentos;
  - nunca toca a mesma amostra duas vezes.
- Espectador (`src/viewer.js`):
  - pede o áudio na inscrição, **menos o da própria transmissão**;
  - controles por cartão (Silenciar e Volume, por fonte com nível);
  - barra geral (Ativar áudio, Silenciar tudo, Volume geral);
  - preferências só na sessão.

**Medido [auto-sintético], `e2e/audio-playback.e2e.mjs`:**
- 0 pacotes atrasados e 0 esvaziamentos em regime;
- mudo zera a saída da transmissão no relatório seguinte do worklet (≤ 200 ms) e desmutar volta;
- a própria transmissão não é pedida nem decodificada.

**Autoplay bloqueado** [auto-sintético], `e2e/audio-autoplay.e2e.mjs`, navegador SEM a opção de autoplay:
- o contexto fica suspenso, aparece "Ativar áudio", nada é escrito no buffer e o vídeo segue sem fila;
- um clique de verdade (evento de mouse do navegador) libera o som.

**Achado e correção:**
- O espectador agora pede áudio por padrão. O contrato da D1 continua valendo: quem não pede não recebe nenhum pacote v3.
- O e2e da D2 ganhou um espectador "antigo" explícito, que confirma isso: em 3 s, 90 quadros de vídeo e 0 pacotes de áudio.

## D4 — Sincronização · implementada; validada automaticamente (inclusive pela captura real); falta a escuta no Discord

> **2026-11-28 — duas correções da rodada final** (detalhes em `FINAL-PROJECT-REPORT.md`, seção 9, nº 29 e 30):
> 1. **Fila de capturas do player:** saídas do decodificador anteriores ao worklet retornavam sem consumir a fila de
>    capturas → defasagem permanente de N × 20 ms (claquete sintética −105 a −332 ms constantes em parte das
>    execuções; a medida contínua não via). Agora a fila é consumida antes de qualquer retorno.
> 2. **Calibração da apresentação:** sem a defasagem, o vídeo saía adiantado de forma consistente (sintética −22 a −29
>    ms; captura real −38 a −43 ms). A regra passou de "8 ms antes" para **15 ms depois** de o áudio audível chegar à
>    captura do quadro (`PRESENT.earlyMs = −15`). Depois: sintética \|p95\| 8–12 ms; captura real 22–36 ms (4/4).
>    A diferença A/V contínua do painel é relatada em relação a esse alvo (coincide com a claquete).

**Entrega (plano, 5):**
- `src/audio/sync.js` (puro, com testes):
  - **D adaptativo**: p95 de 5 s de max(necessidade do áudio, prontidão do vídeo) + 20, entre 60 e 400 ms;
  - D sobe na hora e desce no máximo 10 ms a cada 2 s;
  - **escrita contínua com compressão/expansão** de no máximo 0,5%;
  - teto D + 200 ms, com pulo;
  - relógio servidor ↔ contexto.
- **Vídeo no relógio do áudio**: o quadro é desenhado quando o áudio que está SAINDO chega à captura dele. A fila tem no máximo 8 quadros e 300 ms; no excesso, o mais velho é desenhado antes da hora (o vídeo nunca congela).
- Reconexão: buffers esvaziados, e D volta a 120 ms.
- **Base de tempo do vídeo** pelo mesmo método do áudio (5.1).
- Claquete sintética (`?claquete`) e real (`/diagnostico/claquete`), com a medição no espectador; os números vão ao painel.

**Decisões tomadas por medição** (cada uma corrige um erro visto no Edge):

1. **D inclui o caminho de saída do navegador.**
   - O worklet precisa do dado quando o RENDER chega à posição, ~51 ms antes da SAÍDA.
   - Sem isso, D ficava curto: buffer de 22 ms e esvaziamentos.
2. **O AudioEncoder sintetiza o timestamp** (1ª entrada + duração das saídas).
   - Depois de uma travada, os pacotes saíam com o horário de captura **488 ms no passado**, para sempre. Medido: depois de uma reconexão, D foi a 400 e vieram centenas de cortes.
   - Agora o timestamp do codificador é só um **índice de amostra**. O instante real vem dos blocos de entrada (envelope inferior de 1 s sobre a variação de entrega). O espectador associa as saídas do decodificador aos pacotes pela ordem.
3. **Trilhas no relógio da página** (o áudio capturado, |diferença| < 1 s): o timestamp JÁ é a captura.
   - Somar o envelope somava o atraso de entrega, um erro sistemático de dezenas de ms na claquete.
4. **Aquecimento de 1 s** depois de começar ou reconectar: o 1º quadro-chave e a carga do worklet levavam D ao teto (390 ms) e o vídeo congelava.
5. **Detector da claquete:** a borda de subida do bipe zerava o contador de silêncio e nenhum bipe era detectado. Agora conta "amostras desde a última amostra alta".

**Medido:**

| Teste | Resultado |
|---|---|
| Claquete sintética | ver relatório final, 5 |
| **Claquete pela captura REAL de aba** (`e2e/real-capture.e2e.mjs`) | mediana **−9,2 ms**, \|p95\| **14,3 ms** (meta local ≤ 40), 0 cortes |
| Diferença contínua (captura do quadro − captura do áudio saindo) | \|p95\| ≤ 8 ms em regime |
| Sessão longa de 30 min (build anterior) | claquete de −6,5 a −7,4 ms: **deriva −0,8 ms**; A/V contínua com deriva +0,3 ms |
| Reconexão do transmissor | sincronia recuperada em ~0,45 s depois da volta (meta ≤ 2 s) |

Limitação: a saída do Edge sem janela não tem alto-falante. A latência do dispositivo real só entra no teste manual (M2/M13).

## D5 — Microfone · implementado; aguarda o microfone real (M4)

**Entrega:**
- Permissão em **outro clique** ("Ligar microfone"):
  - tratamentos de voz ligados, mono, Opus 32 kbps;
  - mudo: não envia e o estado vira "muted", com a trilha aberta;
  - troca de dispositivo pela lista, nunca automática;
  - desconexão → "indisponível", só o microfone some.
- Desligado por padrão, com o aviso da voz do Discord.
- No espectador, uma segunda fonte com controle e nível próprios.

**Medido [auto-sintético]** (microfone falso do Chromium + permissão automática), `e2e/audio-mic.e2e.mjs`, 7/7:
- as duas fontes chegam separadas;
- mutar só o microfone no espectador mantém o sistema;
- mudo → 0 pacotes em 1,5 s, desmudo em ~170 ms;
- desconexão → "indisponível" no transmissor e no espectador.

**Desvio do plano (DTX desligado):**
- O plano previa `usedtx: true`. Medido: com DTX, o AudioEncoder **não gera saída** no silêncio e o timestamp conta só as saídas.
- Depois de um silêncio, os pacotes saíam **310 ms no passado** e 122 em 3 s eram descartados por idade.
- Sem DTX: 32 kbps contínuos e horário correto (~42 kbps com cabeçalhos).

## D6 — Congestionamento e fragmentação cadenciada · implementada e validada automaticamente; meta da queda brusca da subida AINDA NÃO atingida de forma consistente

### D6 (a/b) — entregas anteriores (mantidas)

- Prioridade do áudio na subida:
  - quando há áudio, a janela do vídeo usa a vazão **entregue** (não o alvo);
  - a fila-alvo do vídeo vai de 250 para 120 ms;
  - o quadro-chave **periódico** fica a cada 10 s com a subida instável (os pedidos do servidor continuam valendo na hora).
- **Escada de bitrate do áudio:** 96 → 64 → 48 → mono 32 kbps, só com o vídeo no degrau mínimo **e** limitado; volta degrau a degrau.
- D reage a atraso **sustentado** (≥ 3 em 1 s): vai já ao maior visto, depois segura 30 s sem descer. Cada atraso isolado soma 10 ms.
- **Lado do espectador** (servidor): com o espectador recebendo áudio, a janela de admissão do vídeo tem piso de 48 KB e fila-alvo de 100 ms.
- **Fila de apresentação de 450 ms** (o plano dizia 300; D vai até 400).
- Sem áudio, nada disso muda.

### D6 (c) — fragmentação cadenciada (nova)

**Problema medido.** Num único TCP, o que já foi entregue ao socket não pode ser reordenado. Um quadro-chave
inteiro (até 4× a janela) ia de uma vez para o TCP e o áudio esperava atrás dele, e a janela de admissão (com o
"cano" calculado pelo RTT, que cresce com a própria fila) deixava uma fila fixa na frente do áudio.

**Solução.** O vídeo não vai mais direto para o socket quando há áudio: vai para uma **fila cadenciada** e sai em
**pedaços de até 16 KB** só enquanto os bytes em trânsito cabem na **janela da cadência**. O áudio **não** entra nessa
fila: passa entre os pedaços. Vale nos dois sentidos:

| Sentido | Quem cadencia | Quem remonta | Quando liga |
|---|---|---|---|
| Subida (transmissor → servidor) | transmissor (`src/publisher.js`, `pumpUp`) | servidor (`server.mjs`, mensagem binária v4 do transmissor) | o servidor anuncia `fragments: true` no `welcome` do transmissor **e** a transmissão tem áudio ao vivo **e** o controle (Fase C) está ligado |
| Descida (servidor → espectador) | servidor (`pumpVideo`, fila `link.vq` por espectador) | espectador (`src/viewer.js`, `onFragment`) | o espectador declara `{type:'caps', frag:true}` **e** recebeu áudio nos últimos 2 s **e** o ACK dele está ativo |

Espectadores antigos (sem `caps`) e espectadores só de vídeo recebem exatamente o protocolo anterior (v2 inteiro).

**Protocolo — pedaço v4** (little-endian, 8 bytes de cabeçalho + fatia):

| Bytes | Campo |
|---|---|
| `[0]` | versão = **4** |
| `[1]` | bit 0 = último pedaço do quadro |
| `[2..3]` | índice do pedaço (0, 1, 2…) |
| `[4..7]` | id do quadro (contador por conexão/espectador) |
| `[8..]` | fatia seguinte do pacote **v2 original** (o cabeçalho v2 de 24 bytes vai dentro do 1º pedaço) |

- Um quadro que cabe num pedaço sai como **v2 normal** (sem cabeçalho extra).
- Os pedaços de um quadro saem **em ordem e sem outro vídeo no meio** (a fila é FIFO por conexão); só áudio (v3) passa entre eles.

**Remontagem no servidor (subida)** — `server.mjs`:
- só um quadro incompleto por conexão do transmissor (`ws.frag`); memória limitada a `maxMessageBytes` (1 MB) por quadro;
- pedaço fora de ordem, id diferente, novo índice 0 com outro incompleto, ou **quadro v2 inteiro no meio** → o incompleto é **descartado inteiro** (nunca é repassado pela metade); contador `fragmentsDiscarded`;
- incompleto há mais de `fragmentMaxAgeMs` (2 s) → expirado e descartado;
- o quadro remontado passa pelas MESMAS verificações de um v2 (versão, tamanho, **id da transmissão desta conexão**: outro id fecha a conexão com `wrong_stream`); depois segue o caminho normal (`forward`);
- o ACK da subida conta os bytes de cada pedaço na chegada;
- não há mistura entre transmissões, salas ou transmissores: o estado de remontagem é da conexão do transmissor.

**Remontagem no espectador (descida)** — `src/viewer.js`: o mesmo; incompleto (fora de ordem, outro id, v2 no meio) é
descartado inteiro (`fragmentStats.discarded`) e o decodificador nunca recebe um quadro parcial.

**Cadência (janela própria, separada da janela de admissão):**

```
janela da cadência = max( 32 KB , vazão entregue × 1,25 × (25 ms + min(RTT mínimo, 100 ms) + 10 ms) )
```

- **Piso 32 KB**, **teto de 100 ms** para o RTT (o RTT medido cresce com a fila; sem teto, a janela se realimentava).
- Com áudio, os **ACKs** saem a cada **25 ms** nos dois sentidos (espectador → servidor e servidor → transmissor; antes,
  100 ms). São mensagens de ~60 bytes (~2,4 KB/s). Sem cadência anunciada pelo servidor, tudo fica como antes (100 ms).
- A **admissão** (descartar quadros quando não cabem, conforme as camadas) continua igual e conta também o que está na
  fila cadenciada: a fila nunca cresce sem limite.
- Cancelar a inscrição tira da fila os quadros ainda não iniciados dessa transmissão (o que já começou termina, para
  não deixar o espectador com um quadro pela metade).

**Como a cadência chegou a esta forma (medido, nada escolhido "no papel"):**

| Versão | N3A (espectador a 5 Mbps) | N4A (2 Mbps) | Diagnóstico |
|---|---|---|---|
| Pedaços com a janela de ADMISSÃO | 10–12 cortes/transmissão (base do dia: 3) | 12–15 (base: 1) | a fila cadenciada preenchia cada lacuna: fila fixa à frente do áudio |
| Janela própria: vazão × 1,5 × (100 + RTT mín. + 20) | 6 | 1–5 | chegada do áudio p50 116 / p95 184 ms: o termo de 100 ms do ACK ainda deixava ~180 ms de fila |
| vazão × 1,25 × (25 + RTT mín. + 10), ACK a 25 ms | 0 | 0–1 | chegada do áudio p50 ~40 / p95 ~65 ms em N3A; **mas** a regressão abaixo |
| **Final:** + ACK adiado (o ACK pulado sai no fim do intervalo) + fila esvaziada quando a cadência acaba | ver a comparação A/B | ver a comparação A/B | vídeo sem perda de vazão (e2e `audio-capture`: 60–61 quadros em 2 s, igual ao sem cadência) |
| Testado e **revertido:** janela pela "capacidade" (máximo da vazão medida com vídeo esperando) em vez da vazão entregue | 1 | 1 | chegada do áudio p95 60 → 111 ms (N3A) e 120 → 164 ms (N4A); A/V \|p95\| em N4A até 90 ms; queda da subida 2 · 0 · 2 |

**Regressão encontrada e corrigida (pela regressão completa, `e2e/audio-capture`):** com a cadência ligada, o vídeo de
uma fonte sintética 720p30 caía a **~17–20 fps** (34–40 quadros em 2 s, contra 61 sem a cadência), sem nenhum
congestionamento. Causa: o espectador só confirma na chegada de uma mensagem e no máximo a cada 25 ms; com a janela da
cadência cheia, as últimas mensagens chegavam dentro desses 25 ms, o ACK era pulado e nada mais chegava para
dispará-lo, então ele só saía no temporizador de 100 ms (≈ 32 KB por 100 ms ≈ 2,6 Mbps). Correções:
- o ACK pulado pelo intervalo é **adiado** para o fim do intervalo (espectador e servidor → transmissor);
- quando a cadência acaba (sem áudio há 2 s), a fila é **esvaziada** na hora e o vídeo volta ao envio direto;
- o ACK rápido do espectador usa o mesmo critério do servidor para "recebendo áudio" (2 s).
Depois: 60–61 quadros em 2 s, 0 descartes, fila vazia (3 execuções). O e2e agora exige ≥ 45 quadros em 2 s, e
`test/fragments.test.mjs` nº 8 cobre o esvaziamento. A comparação A/B abaixo foi **refeita** depois dessa correção
(a anterior fica em `stress-results/ab-d6c-antes-do-ack-adiado.log`, só como histórico).

### Comparação A/B (D6 c) — `stress/ab-d6c.sh` + `stress/ab-summary.mjs` [auto-sintético]

**Método:** os dois braços alternados na mesma máquina, uma execução por vez, mesmas condições (3 transmissores
720p30 sintéticos com áudio, 1 espectador, 12 s de preparação + 40 s medidos; a queda da subida: 1 transmissor, 4 s de
transição + 60 s). Braço "sem" = `POC_PACED=0` (o servidor não anuncia a cadência; transmissor e espectador ficam
exatamente no protocolo anterior, ACK a 100 ms). 3 rodadas por braço, **no código final**. Registro:
`stress-results/ab-d6c-final.log` e os relatórios `stress-results/rede-2026-11-28T18-48-37` … `T19-04-58`.

> Duas baterias anteriores ficam só como histórico e **não** entram na conclusão: a 1ª (4 rodadas) porque o
> espectador acelerava o ACK também no braço "sem" (braço "sem" artificialmente pior); a 2ª
> (`ab-d6c-antes-do-ack-adiado.log`) porque foi feita antes da correção da regressão de vazão descrita acima.

| Cenário · medida | **Sem D6 (c)** | **Com D6 (c)** |
|---|---|---|
| **N3A** (espectador a 5 Mbps) · cortes por transmissão em 40 s, por rodada | [5,5,5] · [5,5,3] · [0,0,0] (média **3,1**) | [0,0,0] · [0,0,0] · [0,0,0] (média **0,0**) |
| N3A · pacotes de áudio atrasados | 3/3/3 · 4/4/3 · 0/0/0 | 0 em todas |
| N3A · chegada do áudio no espectador p50 / p95 / máx. | 104/211/272 · 134/238/325 · 30/145/225 ms | 41/61/81 · 36/59/74 · 37/62/73 ms |
| N3A · vídeo decodificado (média) · latência p95 (média) | 16,3 fps · 366 ms | **18,9 fps · 274 ms** |
| N3A · D máx. (média) · A/V \|p95\| (média) | 345 ms · 36,3 ms | 286 ms · 17,8 ms |
| **N4A** (espectador a 2 Mbps) · cortes por transmissão | [1,3,2] · [3,3,3] · [3,1,1] (média **2,2**) | [0,0,0] · [0,0,0] · [1,1,1] (média **0,3**; o corte foi simultâneo nas 3) |
| N4A · chegada do áudio p50 / p95 / máx. | 50/187/296 · 31/144/300 · 66/206/315 ms | 75/125/148 · 73/119/149 · 70/112/140 ms |
| N4A · vídeo · latência p95 | 4,6 fps · 382 ms | **6,5 fps · 352 ms** |
| N4A · D máx. · A/V \|p95\| | 374 ms · 7,4 ms | 370 ms · **29,5 ms** (pior; dentro do alerta de 80 ms) |
| **Queda da subida** 2,5 livres → 1,5 Mbps · cortes na transição (4 s) | 9 · 11 · 9 (média **9,7**) | 10 · 7 · 6 (média **7,7**) |
| Queda · cortes no minuto seguinte | 3 · 5 · 3 (média **3,7**) | **0 · 1 · 1** (média **0,7**) |
| Queda · vídeo · latência p95 | 25,5–25,8 fps · 367–397 ms | 24,1–25,0 fps · 363–380 ms |
| Queda · em trânsito máx. na subida | 59–69 KB | 32–42 KB (+ 18–38 KB esperando na fila cadenciada do transmissor) |
| Queda · fila da subida máx. (medida no servidor; inclui o vídeo esperando) | 234–266 ms | 241–320 ms |
| Queda · RTT máx. do transmissor | 15–50 ms | 15–119 ms |
| Queda · quadros pulados pela rede no transmissor | 2–5 | 0–6 |
| Pedaços: perdidos na remontagem (todas as execuções) | — | **0** |

Mais 3 execuções do `e2e/audio-congestion` (mesmo cenário da queda, com a D6 c): minuto seguinte **0 · 0 · 2**. No
total, **≤ 1 corte no minuto seguinte em 5 de 6 execuções** com a D6 (c) (sem ela: 0 de 3).

**Leitura:**
- No espectador limitado (N3A/N4A) o efeito é grande e consistente: o áudio deixa de esperar atrás do vídeo no TCP (a
  chegada p95 cai de ~145–240 para ~60–125 ms) e os cortes vão a zero (1 corte simultâneo em 1 das 6 rodadas). O vídeo
  também melhora (mais quadros e menos latência), porque o excedente espera na fila do servidor e é descartado de forma
  consciente das camadas, em vez de envelhecer no TCP.
- Custo: em N4A, a diferença A/V \|p95\| subiu de ~7 para ~30 ms (o vídeo, que espera na fila cadenciada, chega mais
  perto do limite da fila de apresentação). Fica dentro do alerta de 80 ms; registrado.
- Na queda brusca da subida, o minuto seguinte cai de 3,7 para 0,7 corte em média, dentro da meta (≤ 1) em 5 de 6
  execuções, **não em todas**. A transição (a banda cai à metade de uma vez) continua com 6–10 cortes.
- **Espera de D depois de um atraso isolado** (D4/D6, `isolatedLateHoldMs` = 30 s): na queda da subida, D descia de
  ~370 para ~210 ms no minuto seguinte e o próximo pico pegava D baixo. Mantida, **menos na partida** (primeiros 10 s,
  `isolatedHoldAfterMs`): a regressão mostrou que, com um corte isolado de partida, D ficava ~132 ms por 30 s numa rede
  local estável (critério do `e2e/audio-playback`: ≤ 120 ms). Coberto por `test/audio-sync.test.mjs`.

**Claquete pela captura real de aba (Edge sem janela, local), 5 + 5 execuções no código final:** com a D6 (c),
\|p95\| 31,8 · 40,7 · 36,9 · 21,5 · 240,8 ms (2 acima de 40); sem a D6 (c), 30,8 (só 2 pares) · 210,3 · 15,0 · 193,7 ·
36,3 ms (3 fora da meta). A variação (um par isolado de ~150–240 ms, ou um desvio constante numa execução) aparece
**nos dois braços**: é do caminho de captura real sem janela, não da cadência. De manhã, o mesmo teste deu 1 fora da
meta em 6. Fica registrada como limitação (o M2 mede com a captura e o alto-falante de verdade).

**Onde fica o atraso** (diagnóstico novo, `stress/diag-late.mjs`: chegada do pacote no WebSocket × saída do decodificador
de áudio × caminho de saída, mais tarefas longas da página):
- rede limitada sem a cadência: o atraso é de **rede/fila** (chegada p95 ~200–300 ms);
- com a cadência: a chegada cai a ~60–125 ms; o que sobra é o decodificador de áudio da página (p95 ~40–80 ms, picos de
  até ~170 ms) e o caminho de saída (~52 ms). Nenhuma tarefa longa (≥ 50 ms) da página foi registrada nos cortes;
- num espectador a 3 Mbps com quadros-chave forçados a cada 2,5 s (`e2e/fragments.e2e.mjs`), a chegada fica em ~30–37
  ms; os cortes que esse teste conta (3–8, com ou sem a cadência) são da **partida**: o rastro de D
  (`stress/probe-d-trace.mjs`) mostra os 3 atrasos nos primeiros ~2 s de áudio, com D ainda no valor inicial (120 ms)
  contra a decodificação + saída (~115–127 ms); D sobe a ~147 ms e, em 20 s seguintes com 8 quadros-chave forçados,
  não há mais nenhum atraso. Não é transporte (e a sessão longa mede 0 cortes depois do 1º minuto).
- **Correção (29/11/2026):** o D inicial passou de 120 para **150 ms** (`PLAYOUT.initialMs`; desvio medido do plano
  5.5). No `e2e/audio-playback`, 4 de 4 execuções passaram com 0 cortes de partida (antes: cortes em 1 de 4), D ≤ 120 ms
  em rede estável e claquete \|p95\| 6–10 ms.

**D6 (d) — WebSocket só de áudio: não implementado, por decisão medida.** Com a cadência, a fila do TCP à frente do
áudio já é pequena (chegada p95 ~60–125 ms em 2–5 Mbps). Num gargalo real (fila FIFO de roteador), um 2º TCP espera na
MESMA fila; só ajudaria com perda/retransmissão (cabeça de fila do TCP), que o proxy de teste não simula. O proxy
também limita cada conexão separadamente, então uma medição local daria um ganho falso.

**Testes:**
- `test/fragments.test.mjs` (7): pedaços em ordem e remontagem byte a byte; com o ACK parado, só a janela vai ao TCP e
  o áudio passa à frente dos pedaços que esperam; compatibilidade (sem `caps.frag` ou sem áudio: v2 inteiro);
  cancelar a inscrição limpa a fila; subida remontada no servidor com áudio entre os pedaços e o ACK contando os
  pedaços; incompleto expirado, v2 no meio e pedaços de outra transmissão (`wrong_stream`) nunca viram quadro;
  contadores reais no painel.
- `e2e/fragments.e2e.mjs`: navegador real, nos dois sentidos (ex.: 122 pedaços → 61 quadros remontados na subida,
  108 → 54 na descida, 0 descartados, vídeo decodificando sem erro, áudio tocando).
- `e2e/independent-viewer.e2e.mjs`: o acordo da cadência com o transmissor e com os espectadores.
- `e2e/audio-congestion.e2e.mjs`: a queda da subida continua `todo` (meta não atingida de forma consistente).
- `test/audio-sync.test.mjs`: a espera de D depois de atraso isolado.

## D7 — Painel · implementado e testado

- **Por fonte:**
  - estado, codec, kHz, canais, alvo, tratamentos de voz;
  - enviado (T) × servidor entrada → saída (S);
  - descartes do transmissor **por causa** (idade, sem conexão, fila, codificador). Isso resolve a falta de causa da ressalva do A2 para os próximos testes.
  - descartes do servidor (idade, janela, taxa, inválidos);
  - navegador e tipo de fonte.
- **Por espectador:** D, buffer, cortes, A/V p50 / |p95|, estado do contexto, anti-eco e claquete.
- **Gráficos:** kbps de áudio e sincronia.
- **Alertas novos:** áudio esvaziando, dessincronia > 80 ms por 5 s, fonte indisponível, espectador sem suporte, regra anti-eco (informação).
- **Testes:** `test/painel-audio.test.mjs` e a lista branca do monitor. Sinal da diferença A/V preservado, com o novo tipo `snum`.
- **D6 (c), 2026-11-28 — fragmentação no painel (valores medidos, nunca estimados):**
  - por transmissão: pedaços enviados pelo transmissor (T), quadros remontados e descartados na remontagem do servidor (S), o que espera na fila cadenciada do transmissor (T);
  - por espectador: se está na cadência, pedaços enviados pelo servidor (S), quadros remontados e descartados pelo espectador (E), fila cadenciada do servidor para ele (S); um descarte aparece em vermelho;
  - teste: `test/fragments.test.mjs` nº 7 (os contadores do snapshot do painel conferem com o que foi enviado).

## D8 — Eco e casos de borda · implementado; eco com pessoas reais pendente (M14)

- **Regra anti-eco:** se a transmissão DESTE espectador leva o áudio do sistema, as outras começam mudas, com aviso. Uma reativação feita com a regra valendo é respeitada; quando a regra deixa de valer, os cartões voltam ao som. Testado [auto-sintético].
- **Segundo plano** (`e2e/audio-background.e2e.mjs`, com a redução de temporizadores LIGADA):
  - oculto, o áudio segue **inteiro**: 50 pac/s, 0 cortes, contexto `running`;
  - o vídeo cai para ~7,7 fps;
  - na volta, A/V |p95| ~7 ms.
  - **Correção:** oculto, D ganha piso de 200 ms (ninguém vê o vídeo; o segundo plano tem menos CPU). Antes havia 1 corte intermitente em 15 s.
- **Espectador oculto × transmissão parada** (os "93 reconectes", corrigido na D2): sonda de 120 s na regressão.
- **Sessão longa:** ver D4. Memória: RSS do servidor +7 MB em 30 min (estabiliza ~90 MB); heap JS do espectador em serra entre 4 e 30 MB, sem subida contínua.
- **Cortes isolados sob carga de CPU** na sessão longa (build anterior: 34 em 30 min, com outros testes rodando juntos) → correção "+10 ms por atraso" (D6). Nova sessão longa na regressão final.

## ID1–ID3 — Identidade Discord · implementada; aguarda o segredo do app de teste e o cliente do Discord (M15)

**ID1** (`identity.mjs`):
- `{type:'auth', code}` pelo WebSocket;
- troca em `/api/oauth2/token` com `POC_DISCORD_CLIENT_SECRET` (**só variável de ambiente local**);
- validação em `/api/v10/oauth2/@me`: aplicação = este app, e escopo `identify`;
- guarda só `{id, username, global_name, avatar}`, na conexão;
- o access token volta UMA vez à página (para o SDK listar participantes) e não é guardado no servidor;
- 6 tentativas por minuto;
- falhas (5xx, 429 com espera, fora do ar) → "não verificado", e o espectador tenta de novo com espera crescente.

**ID2:**
- autorização de **uso único**: 128 bits, 60 s, presa a sala + usuário, 5 por minuto;
- vai no **fragmento** do link e some da barra de endereço;
- o transmissor manda a chave, a retomada e a autorização no **1º `hello`**; a URL do WebSocket leva só `room` e `role`;
- segredo na query → recusado (`secret_in_query`); sem `hello` em 5 s → derrubado.

**ID3:**
- avatar (só dentro do Discord; fora dele nada é buscado no CDN);
- "Apelido · ✓ @usuário" ou "não verificado";
- o transmissor mostra como está transmitindo;
- lista de participantes (só interface, nunca prova);
- saiu e entrou → nome e avatar atualizados sem duplicar o cartão.

**Medido:**
- `test/identity.test.mjs` 11/11, com o Discord simulado:
  - outra aplicação, sem escopo, código inválido, 5xx/429/fora do ar;
  - autorização reutilizada, de outra sala, vencida ou inventada;
  - identidade forjada no `hello`;
  - limites;
  - **nenhum código, token, segredo ou autorização em logs, painel ou `streams`**.
- `e2e/identity.e2e.mjs` 4/4: SDK simulado no espectador.

**Mudança de protocolo:** todos os testes e sondas passaram a usar o `hello` (`test/hello.mjs`).

**Limitação do plano mantida:** sem token de bot da PoC, a participação na instância não é verificada (a identidade é).
