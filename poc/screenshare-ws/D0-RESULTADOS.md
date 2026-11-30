# Phase D · D0 — resultados das verificações reais (2026-11-25)

> **Status: CONCLUÍDA** (encerramento aprovado em 2026-11-25). O objetivo da D0 foi atingido: as dúvidas que podiam
> mudar a arquitetura foram verificadas no Edge e no cliente real do Discord. Não foi implementado áudio nem
> identidade; só ferramentas de diagnóstico (`/diagnostico/captura`, `/diagnostico/activity`).

Arquivos brutos (só metadados) em `d0-results/`:
- `2026-11-25T22-00-34-524Z-captura.json`: parte 1, Edge do transmissor (Chromium 158, Windows);
- `2026-11-25T22-14-00-251Z-captura.json` e `2026-11-25T22-19-59-752Z-captura.json`: 2ª e 3ª tentativas do C1
  (aba), no mesmo Edge;
- `2026-11-25T22-07-09-898Z-activity.json` e `2026-11-25T22-10-49-111Z-activity.json`: parte 2, duas execuções
  com resultados iguais, no Discord desktop 1.0.9270 (Chromium 152, Electron 44), Windows.

## Parte 1 — captura (Edge)

| Teste | Resultado | Conclusão |
|---|---|---|
| C0 ambiente | `MediaStreamTrackProcessor`, `AudioEncoder` (Opus estéreo/mono, AAC), `AudioWorkletNode`: sim. `restrictOwnAudio` e `suppressLocalAudioPlayback` aceitos | base do plano confirmada |
| C1 aba (1ª tentativa, 22:00) | não era aba: foi capturada a tela inteira (`monitor`), depois de uma tentativa cancelada | inválida |
| C1 aba (2ª tentativa, 22:14) | **aba** (`browser`) ✔ · trilha de áudio **sim** ✔ · som **não detectado** ✘: nível exatamente 0 nos 4 s, 100 blocos/s chegando, pacotes Opus de **3 B** (silêncio) | trilha sem som: a aba dos bipes não estava tocando (ver abaixo) |
| C1 aba (3ª tentativa, 22:19) | **aba** (`browser`) ✔ · trilha **sim** ✔ · som **detectado** ✔ (nível máx. 0,504) · Opus com **áudio real** ✔ (pacotes de 230 B na mediana, 256 B no p95; 3 B só nos silêncios entre bipes) | **confirmado: a captura do áudio da aba funciona** |
| C2 janela | trilha de áudio **sim**, com som | o áudio da janela existe neste Edge; **não se sabe** se vem só da janela ou do sistema inteiro |
| C3 tela inteira + sistema | trilha **sim**, com som (nível 0,49) | confirmado |
| C4 áudio desmarcado | **nenhuma** trilha | comportamento esperado: a transmissão segue só com vídeo |
| C5 microfone | voz detectada (nível 0,23); com `track.enabled = false` o nível foi **0** | mudo confirmado (o zero era o mudo do próprio teste) |
| C6 desconectar o microfone | não executado (resultados enviados antes dos 30 s) | opcional, pendente |

**C1: conclusão (3ª tentativa).** A captura do áudio de uma **aba** funciona no Edge 158:
- trilha com som real;
- Opus com pacotes de áudio de verdade, intercalados com quadros de silêncio de 3 B entre os bipes;
- trilhas encerradas no fim;
- nenhum erro.

Com isso, as **três modalidades** (aba, janela e tela inteira com áudio do sistema) estão confirmadas.

Na aba, o vídeo veio com só **0,5 quadro/s**: a captura de aba só gera quadros quando a imagem muda (a página de
diagnóstico estava parada). Não é erro, mas tem consequência para a D4: uma aba parada quase não manda vídeo, então a
conversão de tempo do vídeo deve tolerar poucos quadros, e a sincronia não pode depender de quadros frequentes.

**C1, 2ª tentativa: análise** (a hipótese foi confirmada pela 3ª).
- **Confirmado:** escolher "Aba" produz `displaySurface: browser` com uma trilha de áudio que entrega blocos
  normalmente (100/s, 48 kHz, 480 amostras). A trilha existe e está ativa.
- **Não confirmado:** se o som da aba chega. O nível foi **zero absoluto** (silêncio digital) e o Opus gerou só
  quadros de silêncio de 3 B. Nas capturas de tela inteira e janela, o mesmo teste detectou som (0,02–0,49).
- **Causa (confirmada pela 3ª tentativa):** a aba dos bipes **não estava tocando** durante os 4 s.
  - Ela foi iniciada na parte 1 (~21:58) e ficou ~15 min em segundo plano.
  - A página de diagnóstico agenda os bipes com `setTimeout`. Abas ocultas há mais de 5 min sofrem a redução intensiva
    de temporizadores do Chromium (até ~1 por minuto), então provavelmente não houve bipe na janela de medição.
  - Também possível: outra aba escolhida, aba silenciada, ou bipes parados.
  - É uma limitação da **ferramenta de diagnóstico**, não do recurso.
- **Para comprovar:** com a aba dos bipes **visível** (numa janela própria), clicar "Parar" e "Tocar bipes" de novo,
  confirmar que você ouve os bipes e só então executar o C1 escolhendo essa aba.
- **Efeito colateral útil:** uma aba em silêncio custa só ~1,2 kbps em Opus (pacotes de 3 B a cada 20 ms).

**Medições úteis:**
- áudio em blocos de 10 ms (480 amostras), 100 por segundo, 48 kHz, `f32-planar`;
- Opus com o áudio real: pacotes de ~240 B, custo de 1,3–1,8 ms por segundo de áudio.

**Problema encontrado:** em todas as capturas (inclusive as da aba) a trilha veio em **mono** (`channelCount: 1`) e com
`echoCancellation`, `noiseSuppression` e `autoGainControl` **ligados**, o padrão quando o pedido não especifica.
Isso degrada música e som de jogo. A implementação deve pedir esses três **desligados** e 2 canais, e conferir com
`getSettings()` (etapa D2).

**Domínios de tempo:**
- áudio: o timestamp está no relógio da página (`performance.now`), a ~10 ms constantes, com variação < 1 ms;
- vídeo: outro relógio, com origem ~182.918.077 ms (≈ 2,1 dias) antes;
- os dois andam juntos: a diferença variou ~2 ms em 4 s na tela inteira e ~14 ms (p95) na janela.

Na aba, o áudio ficou a **+21 ms** do relógio da página (estável, variação de ~2 ms), contra −10 ms na tela inteira e na
janela. A relação entre o carimbo do áudio e o relógio da página **muda conforme o tipo de captura**. O vídeo
continuou no relógio do sistema: o offset mudou ~15,3 min entre os testes, exatamente o tempo entre as duas cargas da
página, cujo relógio recomeça a cada carga. Isso confirma que o relógio do vídeo é global e o da página é por carga.

Confirma o plano (5.1): conversão **por trilha** para o relógio comum. O alinhamento fino entre áudio e vídeo só pode
ser validado ponta a ponta (claquete na D4), porque o atraso de cada trilha entre a captura e a página não aparece
nesses números.

## Parte 2 — dentro do Discord (desktop, Windows)

| Teste | Resultado | Conclusão |
|---|---|---|
| A0 ambiente | `AudioContext`, `AudioWorkletNode`, `AudioDecoder` e `AudioEncoder` disponíveis; `RTCPeerConnection = null`; política do iframe: autoplay **permitido**, microfone, captura de tela e seleção de saída **bloqueados** | a captura precisa mesmo ser na página externa (como no plano); a reprodução é possível |
| A1 autoplay sem clique | `running` sem clique | no Discord desktop **o som toca sem clique**. O botão "Ativar áudio" fica como reserva para outros clientes (navegador, celular), não testados |
| A2 tom | ouvido | ok |
| A3 AudioWorklet pelo proxy | carregou (CSP ok) e tocou | o mixer/buffer no AudioWorklet é viável |
| A4 Opus | 76 pacotes decodificados em 6–7 ms e ouvidos; AAC também decodifica | codec confirmado no cliente real |
| A5 segundo plano | a página **nunca ficou oculta** (nenhum `visibilitychange`), e os bipes continuaram **audíveis** fora da Activity | o áudio continua com o usuário fora da Activity ✔. Mas o Discord desktop **não avisa** que a Activity saiu de vista |

**Medições com impacto no plano:**
- `outputLatency` = 0 e `getOutputTimestamp` = {0, 0} logo após iniciar. A latência de saída do sistema **não é
  informada** neste cliente, então não dá para compensá-la automaticamente. Fones Bluetooth (100–200 ms) ficariam
  fora da conta. Proposta: ajuste manual de sincronia (±) no espectador e medição ponta a ponta na D4.
- A5: no Discord desktop, o modo "segundo plano" do vídeo (que depende de `visibilityState`) **não é acionado**. Não
  há falso congestionamento (o ACK sai na chegada do quadro), mas quem saiu da Activity continua recebendo vídeo a
  30 fps. Não afeta o áudio.

## Decisões que a D0 permite

1. **Confirmado:** Opus via WebCodecs nas duas pontas, `MediaStreamTrackProcessor` na captura, AudioWorklet no
   espectador, mesmo WebSocket. Nenhuma alternativa precisa ser adotada.
2. **Mudar no plano:**
   - captura do sistema com processamento de voz **desligado** e estéreo;
   - conversão de tempo por trilha (já prevista);
   - ajuste manual de sincronia, porque o atraso de saída é desconhecido;
   - "Ativar áudio" só como reserva no desktop.
3. **Resolvido:** som da aba comprovado (C1, 3ª tentativa).
4. **Limitações não bloqueantes** (registradas ao encerrar a D0; viram verificações nas etapas indicadas):

   | Verificação pendente | Por que não bloqueia | Onde será verificada |
   |---|---|---|
   | **C6** — microfone desconectado durante a captura | o tratamento já está previsto (evento `ended` + aviso; só o microfone para) e é testável com o microfone falso nos testes automatizados | D5 (microfone), teste manual com microfone real |
   | **Isolamento do áudio de janela** (só a janela ou o sistema inteiro?) | só muda a recomendação ao usuário e o aviso de eco; a aba (isolada, confirmada) continua sendo a opção recomendada | D2 (captura), teste manual com dois sons em programas diferentes |
   | **Outros clientes do Discord** (navegador e celular): autoplay e decodificação Opus | o desktop (principal alvo) foi confirmado; a detecção de capacidades e o botão "Ativar áudio" cobrem clientes diferentes | D3 (reprodução) e D8 (casos de borda) |
