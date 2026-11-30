# Roteiro manual FINAL — All-in-One Screen Share PoC (Phase D) — rodada única

Substitui o `D2-ROTEIRO-MANUAL.md` (histórico do A1–A3). Contém **só** o que depende de uma pessoa ou de configuração
externa: escolher no diálogo do navegador, ouvir com os próprios ouvidos, um microfone real, o cliente do Discord e
outras pessoas. Todo o resto já foi validado automaticamente (ver `FINAL-PROJECT-REPORT.md`, seções 5 e 6).

**Já aprovados — NÃO repetir:**

| Teste | Situação |
|---|---|
| A1 (Edge, aba com áudio) | aprovado |
| A3 (Edge, tela inteira com áudio) | aprovado |
| Brave, aba com áudio | aprovado |
| **M1 / A4** (Edge, fonte sem áudio) | **aprovado em 2026-11-28** (evidências abaixo) |
| A2 (Edge, janela) | testado com **ressalva** (1 descarte no transmissor, causa não determinada). Não precisa repetir; se repetir, o painel agora mostra a causa de cada descarte |

**Como me mandar o resultado:** só o identificador ("M3 feito"), sem encerrar a transmissão quando o passo pedir. Eu
leio as medições direto do servidor local: o painel (`http://localhost:5190/poc-api/painel/estado`), o registro do
servidor e `d0-results/`. Se algo sair diferente do esperado, mande também uma captura de tela.

---

## Antes de começar (vale para todos os testes)

- Servidor local: `http://localhost:5190`, já rodando. **Não use o endereço antigo do túnel.**
- Use **fones de ouvido** nos testes em que você ouve o áudio.
- Encerre a transmissão (**Encerrar**) só quando o passo pedir.

### Procedimento das duas abas (obrigatório quando você assiste ou ouve a sua própria transmissão)

O espectador reconhece o link que **ele mesmo** gerou como a **própria transmissão** e, de propósito, **não a assiste
nem toca o próprio áudio** (economiza banda e evita eco). Foi isso que invalidou a 1ª execução do M2. Por isso:

| Aba | Para quê | Como abrir |
|---|---|---|
| **Aba G** (gera o link) | só gerar o link do transmissor | `http://localhost:5190/` → **"Compartilhar minha tela"** → **copie** o link `http://localhost:5190/share#…` e cole numa aba nova **do mesmo navegador** (não clique: o clique pode abrir o navegador padrão) |
| **Aba E** (espectador independente) | assistir, ouvir, medir | uma aba nova em que você **digita** `http://localhost:5190/` |

- **Não duplique** a aba G para criar a aba E (a duplicação copia a marca de dono). Digite o endereço.
- Na aba G, o cartão da sua transmissão aparece sem imagem e sem som: **é o esperado**.
- Os ajustes da aba E (por exemplo, "Medir claquete") valem só para ela.
- Conferido automaticamente pela captura real de aba no Edge (`e2e/independent-viewer.e2e.mjs`).

**Dependências externas** (marcadas em cada teste): **[Portal]** = endereço público + mapeamento de URL no app de
**teste** no Discord Developer Portal, feitos **por você**; **[Segredo]** = `POC_DISCORD_CLIENT_SECRET` do app de teste,
definido **por você** no terminal do servidor. Eu não acesso nem altero essas configurações.

---

## Parte 1 — Microsoft Edge (≈ 35 min)

### M1 · A4 — fonte sem áudio — **APROVADO, não repetir**
- **Resultado (2026-11-28): APROVADO.** Transmissão nº 2 ("FaeL"), iniciada às 09:48:29, no Edge (`browser: edge`, UA `Edg/`), captura de aba (`surface: browser`), VP8 1280×720 L1T3. Seis leituras do painel entre 09:50:15 e 09:50:34, com as métricas do transmissor de 0,8 a 1,8 s de idade:
  - `audioState: missing` nas seis leituras;
  - nenhum áudio anunciado pelo servidor: `server.audio` nulo (sem fonte, sem configuração, sem pacotes); espectador com `audio: subscribed false`;
  - vídeo chegando: no servidor 29,6–31 fps, 1,4–1,8 Mbps, último quadro 12–27 ms antes; no espectador, decodificados e pintados 29,5–30,5 fps, latência p95 de 20–24 ms, sem "Sem sinal" nem segundo plano. O registro do transmissor mostra ~28–30 fps a ~1,1 Mbps.
  - Observação: às 09:50:18 houve uma leitura isolada de 15 fps decodificados no espectador, enquanto o servidor recebia 29,9 fps; as quatro leituras seguintes voltaram a 30 fps. É uma oscilação momentânea no espectador, não uma falha de chegada.

### M2 · Claquete real — sincronia de áudio e vídeo (D4)
- **Objetivo:** medir a diferença real entre imagem e som pelo caminho real (captura → servidor → espectador), com alto-falante/fone de verdade.
- **Preparação:** Edge; fones; abas G e E; uma **janela separada** para a claquete. Endereços: `http://localhost:5190/` (G e E), o link do transmissor (gerado na G) e `http://localhost:5190/diagnostico/claquete`.
- **Passo a passo:**
  1. **Aba G:** abra `http://localhost:5190/` e clique em **"Compartilhar minha tela"**. Copie o link (não o use ainda).
  2. **Aba E:** numa aba nova, **digite** `http://localhost:5190/`. No rodapé, marque **"Medir claquete (teste de sincronia)"**.
  3. Numa **outra janela**, abra `http://localhost:5190/diagnostico/claquete` e clique em **"Começar a claquete"** (pisca e bipa a cada 2 s).
  4. Cole o link da aba G numa aba nova (o transmissor). **Marque "Incluir o áudio"** → **Compartilhar tela** → guia **Aba** → a aba **"Claquete (sincronia A/V)"** → deixe **"Compartilhar áudio da guia" marcado** → **Compartilhar**.
  5. Volte à **aba E**. Se aparecer, clique em **"Ativar áudio"**. Deixe a aba E e a janela da claquete **lado a lado por 30 s**, sem minimizar.
- **Resultado esperado:** na aba E, a claquete pisca e você **ouve** o bipe junto com o clarão. O transmissor mostra "Áudio: ATIVO".
- **Critério de aprovação:** no painel, para o espectador da aba E, `claquetePairs` ≥ 8 e `claqueteAbsP95Ms` ≤ 80 (meta para rede real; a meta local do plano é ≤ 40, e eu informo as duas); e, de ouvido, junto.
- **Evidência que você envia:** "M2 feito" + "pareceu junto / adiantado / atrasado". **Não encerre** (o M3 continua nela). Eu leio: `audioState: live`, `surface: browser`, ~50 pac/s, `subscribers` = 1, `audio: subscribed true`, `audioPlayer: running`, `claquetePairs`, `claqueteP50Ms`, `claqueteAbsP95Ms`, `avSyncAbsP95Ms`, `audioDelayMs`, `audioUnderruns`.
- **1ª execução — INVÁLIDA (2026-11-28, transmissão nº 3, 13:00:44):** sem medição. O link foi gerado na mesma aba que deveria assistir (0 assinantes) e "Incluir o áudio" estava desmarcado (sem áudio no servidor). O vídeo chegava normalmente (~27–31 fps). **Não é falha do código:** é o comportamento previsto; o passo foi corrigido acima.

### M3 · Reprodução, volume e mudo (D3)
- **Objetivo:** confirmar com os ouvidos os controles do espectador.
- **Preparação:** a **aba E** do M2, com a mesma transmissão (claquete com áudio).
- **Passo a passo (na aba E):** no cartão, **Silenciar** → **Ativar som**; **Volume** em 30% → 100%; no topo, **Silenciar tudo** → **Ativar som geral**.
- **Resultado esperado:** o som some e volta na hora (≤ 0,1 s), sem estalos; o volume muda de forma suave.
- **Critério de aprovação:** nenhum som com o mudo ligado, volta imediata, sem estalos.
- **Evidência que você envia:** "M3 feito" + qualquer estalo, eco ou atraso notado. Depois, **Encerrar** no transmissor. Eu leio: `audioPlayer: running`, `audioUnderruns` sem salto durante os cliques, o áudio continuando a ir à aba E (o mudo é local).

### M4 · Microfone real (D5)
- **Objetivo:** o microfone com o diálogo de permissão real, mudo, troca e desconexão.
- **Preparação:** Edge, um microfone (o do fone serve); abas G e E. Endereços: o link do transmissor (novo, gerado na G) e a aba E.
- **Passo a passo:**
  1. Gere um link novo na aba G e transmita uma aba qualquer (sem áudio, se preferir).
  2. No transmissor, **"Ligar microfone"** → **permita** no diálogo do Edge → fale por 10 s.
  3. **"Silenciar microfone"** → fale (não deve ir) → **"Ativar microfone"**.
  4. Se houver mais de um microfone, escolha outro na lista.
  5. Opcional: desconecte o microfone USB ou o fone.
  6. Confira a **aba E** em cada etapa.
- **Resultado esperado:** transmissor: "Microfone (…): ATIVO — 48 kHz, mono, Opus 32 kbps". Aba E: fonte **Microfone** com nível; no mudo, "mudo no transmissor"; ao desconectar, "indisponível". (Com fones, você ouve a própria voz na aba E com o atraso do sistema: é o esperado.)
- **Critério de aprovação:** `micState` passando por live → muted → live, ~50 pacotes/s e 0 pacotes no mudo; se desconectou, `unavailable`.
- **Evidência que você envia:** "M4 feito". Depois, **Desligar microfone** e **Encerrar**. Eu leio: `micState`, `micPacketsPerSec`, `micSentKbps`, `micLevel`, `micDropped`; no servidor, a fonte `mic`; na aba E, `micBufferMs`, `micLevel`.

### M5 · C7 no Edge — isolamento do áudio de janela
- **Objetivo:** descobrir se capturar uma janela leva só o som dela (fato sobre o navegador, não falha).
- **Preparação:** Edge (duas janelas) e Brave. Não usa o espectador. Endereços: `http://localhost:5190/diagnostico/captura` (duas janelas do Edge) e `http://localhost:5190/diagnostico/tom?f=1300` (Brave).
- **Passo a passo:**
  1. **Janela A** do Edge: `/diagnostico/captura` → **"Tocar bipes de teste (660 Hz) nesta aba"**.
  2. **Janela B** do Edge: `/diagnostico/captura` → **"Tocar tom contínuo de 1000 Hz nesta janela"**.
  3. **Brave:** `/diagnostico/tom?f=1300` → **Tocar**.
  4. Na janela B, em **C7**, **Executar C7** → guia **Janela** → a **janela A** → **Compartilhar**.
  5. Espere a frase do C7 (~6 s) e clique em **Enviar resultados**.
- **Resultado esperado:** ISOLADO, ou NÃO isolado (mesmo navegador), ou NÃO isolado (sistema).
- **Critério de aprovação:** resultado **válido** (qualquer um dos três). Se "INVÁLIDO", repita corrigindo o que a frase disser.
- **Evidência que você envia:** "M5 feito". Eu leio o arquivo do C7 em `d0-results/`.

### M6 · Ciclo de vida (D2: fim da trilha e Encerrar)
- **Objetivo:** o fim da captura pela barra do navegador e o Encerrar removem a transmissão e o áudio dela.
- **Preparação:** Edge; abas G e E.
- **Passo a passo:**
  1. Gere o link na aba G e transmita uma aba com som ("Incluir o áudio" marcado); confira o som na aba E.
  2. Clique em **"Parar compartilhamento"** na barra do Edge.
  3. Gere outro link na aba G, transmita de novo e clique em **Encerrar**.
- **Resultado esperado:** nos dois casos, "Áudio: desligado." no transmissor e o cartão some da aba E em até 2 s.
- **Critério de aprovação:** o servidor remove a transmissão e não resta áudio dela.
- **Evidência que você envia:** "M6 feito". Eu leio o registro do servidor (fim e motivo) e o painel.

### M7 · Espectador em segundo plano por 7 min (os "93 reconectes"; D8)
- **Objetivo:** um espectador escondido por muito tempo não reconecta e o som não para.
- **Preparação:** Edge; abas G e E **na mesma janela**; o transmissor em **outra janela**.
- **Passo a passo:**
  1. Gere o link na aba G. De **outra janela**, transmita uma aba parada (sem animação) **com áudio** (por exemplo, uma aba tocando um som contínuo).
  2. Confira que a **aba E** mostra o cartão e toca o som.
  3. Deixe a **aba E escondida por 7 min** (fique na aba G ou noutra aba por cima, na mesma janela).
  4. Volte à aba E.
- **Resultado esperado:** o cartão continua lá, sem "reconectando"; o som não parou.
- **Critério de aprovação:** **0 reconexões** do espectador da aba E e áudio sem cortes no período.
- **Evidência que você envia:** "M7 feito". Eu leio `reconnects`, `audioUnderruns` antes e depois, `background` e o registro do servidor.

---

## Parte 2 — Brave (≈ 10 min)

Preparação comum: o link do transmissor sempre gerado numa aba G **do mesmo navegador** do transmissor.

### M8 · B2 — janela com áudio
- **Objetivo:** como o Brave entrega o áudio de uma janela.
- **Preparação:** Brave; aba G no Brave; uma janela com som tocando.
- **Passo a passo:** aba G → link → transmissor no Brave → "Incluir o áudio" → **Compartilhar tela** → guia **Janela** → a janela com som → **Compartilhar**. Espere 10 s.
- **Resultado esperado:** com áudio, ou o aviso "não trouxe áudio" (as duas respostas são válidas).
- **Critério de aprovação:** `browser: brave`, `surface: window`; com áudio: estéreo, 48 kHz, ~50 pac/s, 0 descartes; sem áudio: `audioState: missing` e o vídeo chegando.
- **Evidência que você envia:** "M8 feito". Depois, **Encerrar**.

### M9 · B3 — tela inteira com áudio do sistema
- **Objetivo:** áudio do sistema no Brave.
- **Preparação:** Brave; aba G; algum som tocando no computador.
- **Passo a passo:** link novo → transmissor → "Incluir o áudio" → guia **Tela inteira** → marque **"Compartilhar áudio do sistema"** → **Compartilhar**. Espere 10 s.
- **Resultado esperado:** "Áudio: ATIVO".
- **Critério de aprovação:** `surface: monitor`, estéreo, 48 kHz, ~50 pac/s, ~106 kbps, 0 descartes.
- **Evidência que você envia:** "M9 feito". Depois, **Encerrar**.

### M10 · C7 no Brave
- **Objetivo:** o mesmo do M5, no Brave.
- **Preparação:** janelas A e B no **Brave** em `/diagnostico/captura`; o tom de 1300 Hz no **Edge** (`/diagnostico/tom?f=1300`).
- **Passo a passo:** como o M5, com os papéis trocados.
- **Resultado esperado / critério:** resultado **válido**.
- **Evidência que você envia:** "M10 feito".

### M11 · Brave como espectador
- **Objetivo:** reprodução e sincronia num segundo navegador.
- **Preparação:** transmissor no Edge (aba G do Edge → link → uma aba com som, "Incluir o áudio" marcado). O Brave é outro navegador: já é um espectador independente.
- **Passo a passo:** no **Brave**, abra `http://localhost:5190/` e ouça por 30 s (clique em "Ativar áudio" se aparecer).
- **Resultado esperado:** som audível, imagem e som juntos.
- **Critério de aprovação:** o espectador do Brave com `audio: subscribed true`, `audioPlayer: running`, sem cortes; `avSyncAbsP95Ms` ≤ 80.
- **Evidência que você envia:** "M11 feito".

---

## Parte 3 — Discord Activity (cliente desktop) (≈ 20 min, com 2–3 pessoas)

**Dependências externas, feitas por você:** **[Portal]** um endereço público HTTPS para a porta 5190 (por exemplo, um
túnel iniciado por você) e o mapeamento de URL desse endereço no app de **teste** "All-in-One PoC" no Developer
Portal. **[Segredo]** só para o M15. Eu não inicio túneis nem toco no Portal.

**Quem assiste a quem:** a Activity em que o link foi gerado não assiste à própria transmissão (como a aba G). Quem
ouve ou mede é a Activity de **outra pessoa** (B) no mesmo canal. As páginas `/diagnostico/…` só abrem no computador do
servidor; por isso a claquete do M13 é transmitida desse computador e medida pela Activity de B.

### M12 · Áudio na Activity [Portal]
- **Objetivo:** o áudio toca dentro da Activity real.
- **Preparação:** Discord desktop; A = você, B = outra pessoa (ou outro computador), no mesmo canal de voz.
- **Passo a passo:** A abre a Activity → "Compartilhar minha tela" → abre o link no navegador → transmite uma aba com som ("Incluir o áudio"). B abre a Activity e ouve por 30 s; B testa volume e mudo.
- **Resultado esperado:** na Activity de **B**, o som toca **sem clique** (no D0 o autoplay foi permitido); volume e mudo funcionam.
- **Critério de aprovação:** espectador de B com `audioPlayer: running`, `audio: subscribed true`, sem cortes contínuos; se precisou de "Ativar áudio", anote (não reprova).
- **Evidência que você envia:** "M12 feito" + "sem clique" ou "precisou de Ativar áudio".

### M13 · Claquete dentro do Discord [Portal]
- **Objetivo:** sincronia A/V pela rede real e pelo proxy do Discord.
- **Preparação:** como o M12; o transmissor e a claquete no **computador do servidor** (A).
- **Passo a passo:** A abre `http://localhost:5190/diagnostico/claquete` → "Começar a claquete"; gera o link **na sua Activity** e transmite a aba "Claquete (sincronia A/V)" com o áudio da guia. B marca **"Medir claquete"** no rodapé da Activity, clica em "Ativar áudio" se aparecer, e assiste por 30 s.
- **Resultado esperado:** B vê o clarão e ouve o bipe juntos.
- **Critério de aprovação:** no painel, para o espectador de B, `claquetePairs` ≥ 8 e `claqueteAbsP95Ms` ≤ 80; de ouvido (B), junto.
- **Evidência que você envia:** "M13 feito" + o que B percebeu.

### M14 · Eco com 2–3 pessoas (D8) [Portal]
- **Objetivo:** a regra anti-eco com pessoas reais.
- **Preparação:** 2–3 pessoas na Activity.
- **Passo a passo:** A transmite a **tela inteira com áudio do sistema**, com a Activity aberta no mesmo computador; B transmite uma aba com som. Depois, A troca para transmitir só uma **aba**.
- **Resultado esperado:** na Activity de A, as **outras** transmissões **começam mudas** com o aviso de eco; ninguém ouve o próprio som repetido; com A transmitindo uma aba, não há eco.
- **Critério de aprovação:** `echoGuard` ligado no espectador de A durante a tela inteira; ninguém relata eco.
- **Evidência que você envia:** "M14 feito" + relato de eco (sim/não) de cada pessoa.

### M15 · Identidade [Portal] [Segredo]
- **Objetivo:** identidade verificada pelo Discord e autorização de uso único.
- **Preparação:** `POC_DISCORD_CLIENT_SECRET` do app de **teste** definido por você no terminal do servidor; me peça para reiniciar o servidor (não me mande o segredo).
- **Passo a passo:** A abre a Activity, aceita o consentimento na 1ª vez (só "identify") e transmite pelo botão da Activity; depois sai e entra de novo.
- **Resultado esperado:** o cartão (na Activity de A e na de B) mostra o avatar e "Apelido · ✓ @usuário"; o transmissor mostra "Transmitindo como … (verificado pelo Discord)"; ao entrar de novo, **sem novo consentimento** e sem cartão duplicado.
- **Critério de aprovação:** `identity` da transmissão no painel; no registro, a troca do código e a autorização de uso único consumida.
- **Evidência que você envia:** "M15 feito".

### M16 · Segundo plano no Discord [Portal]
- **Objetivo:** o som continua quando o espectador sai da Activity.
- **Preparação:** como o M12 (B ouvindo a transmissão de A).
- **Passo a passo:** B sai da Activity (troca de canal de texto ou minimiza) por 30 s e volta.
- **Resultado esperado:** o som continua enquanto B está fora (D0) e, na volta, imagem e som seguem juntos.
- **Critério de aprovação:** espectador de B sem reconexão, `audioUnderruns` sem salto, `avSyncAbsP95Ms` ≤ 80 depois da volta.
- **Evidência que você envia:** "M16 feito".

---

## Checklist

| Código | Ambiente | Depende de | Feito? | Observação |
|---|---|---|---|---|
| M1 | Edge · sem áudio | — | ☑ aprovado (2026-11-28) | transmissão nº 2 |
| M2 | Edge · claquete real (abas G + E) | — | ☐ | 1ª execução **inválida** (transmissão nº 3) · ☐ junto ☐ adiantado ☐ atrasado |
| M3 | Edge · volume e mudo (aba E) | — | ☐ | |
| M4 | Edge · microfone real (aba E) | microfone | ☐ | |
| M5 | Edge · C7 | — | ☐ | ☐ isolado ☐ mesmo navegador ☐ sistema |
| M6 | Edge · fim da trilha / Encerrar (aba E) | — | ☐ | |
| M7 | Edge · aba E oculta 7 min | — | ☐ | |
| M8 | Brave · janela | — | ☐ | ☐ com áudio ☐ sem áudio |
| M9 | Brave · tela inteira | — | ☐ | |
| M10 | Brave · C7 | — | ☐ | ☐ isolado ☐ mesmo navegador ☐ sistema |
| M11 | Brave · espectador | — | ☐ | |
| M12 | Discord · áudio (B ouve A) | [Portal], 2 pessoas | ☐ | ☐ sem clique ☐ precisou de "Ativar áudio" |
| M13 | Discord · claquete (B mede) | [Portal], 2 pessoas | ☐ | |
| M14 | Discord · eco | [Portal], 2–3 pessoas | ☐ | |
| M15 | Discord · identidade | [Portal] [Segredo] | ☐ | |
| M16 | Discord · segundo plano (B) | [Portal], 2 pessoas | ☐ | |
