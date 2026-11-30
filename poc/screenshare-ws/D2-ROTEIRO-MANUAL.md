# D2 — Roteiro dos testes manuais (áudio do sistema) — HISTÓRICO

> **Substituído por `ROTEIRO-MANUAL-FINAL.md`** (rodada única de todos os testes manuais restantes da Phase D). Este
> arquivo fica como registro do A1–A3 já executados.
>
> **Não use este arquivo para assistir ou ouvir uma transmissão.** Os passos daqui medem só o transmissor. A aba do
> espectador que gera o link **não assiste à própria transmissão** (por projeto): para ver ou ouvir, siga o
> procedimento de duas abas (aba G gera o link, aba E assiste) do `ROTEIRO-MANUAL-FINAL.md`.

Este roteiro cobre só o que **depende de você** no navegador: escolher a fonte no diálogo de compartilhamento.
Todo o resto já foi testado automaticamente (ver `PHASE-D2.md`, seção 2).

**Você não precisa copiar números nem JSON.** Quando terminar um passo, escreva só o código dele (por exemplo
"A1 feito"). Eu leio as evidências direto do servidor local:
- o painel (`/poc-api/painel/estado`): canais, taxa, tratamentos de voz, pacotes/s, kbps e descartes do áudio;
- o registro do servidor: navegador (Edge ou Brave) e tipo de fonte;
- os arquivos de `d0-results/` (C7).

Se algo der diferente do esperado, mande também **uma captura de tela** da página do transmissor.

## Antes de começar

- Servidor local: `http://localhost:5190` (já rodando). **Não use o endereço antigo do túnel.**
- O link "Compartilhar minha tela" do espectador já aponta para `http://localhost:5190`.
- Tenha som ligado no computador, num volume baixo.
- Faça um passo de cada vez e encerre a transmissão (botão **Encerrar**) antes do próximo.

### Como abrir o transmissor (vale para A e B)

1. No navegador do passo, abra `http://localhost:5190/` (o espectador).
2. Clique em **"Compartilhar minha tela (abre no navegador)"**. Aparece um link `http://localhost:5190/share#room=…`
   abaixo do botão. **Copie o link e cole** numa **nova aba** do mesmo navegador. Não clique nele: o clique pode abrir
   o navegador padrão do sistema. Foi o que aconteceu na 1ª tentativa do A1, que o servidor identificou como Brave.
3. Na página do transmissor, marque **"Incluir o áudio (da aba, da janela ou do sistema…)"**.
4. Deixe a qualidade em 720p · 30 fps.

### Fontes de som

- **Aba com som:** abra `http://localhost:5190/diagnostico/tom?f=1000` numa aba e clique em **Tocar**.
- **Janela com som:** a mesma página, numa **janela separada** (Ctrl+N e cole o endereço), tocando.
- **Tela inteira:** qualquer som tocando (por exemplo, a janela acima).

---

## A — Microsoft Edge

| Passo | O que fazer | Resultado esperado na página do transmissor |
|---|---|---|
| **A1 · Aba** | Abra a aba com som (1000 Hz) tocando. No transmissor: **Compartilhar tela** → guia **Aba** → a aba "Tom de teste (1000 Hz)" → deixe marcado **"Compartilhar áudio da guia"** → **Compartilhar**. Espere 15 s. | "Áudio do sistema (browser): ATIVO — 48 kHz, estéreo, Opus 96 kbps · tratamentos de voz desligados" |
| **A2 · Janela** | Janela com som tocando. **Compartilhar tela** → guia **Janela** → a janela do tom → marque o áudio se a opção aparecer. Espere 15 s. | "Áudio do sistema (window): ATIVO — …". Se o Edge não oferecer áudio de janela, o esperado é "a fonte escolhida não trouxe áudio… Transmitindo só vídeo" e o vídeo continua. **As duas respostas são válidas**: anote qual saiu |
| **A3 · Tela inteira** | Som tocando. **Compartilhar tela** → guia **Tela inteira** → marque **"Compartilhar áudio do sistema"**. Espere 15 s. | "Áudio do sistema (monitor): ATIVO — 48 kHz, estéreo…" |
| **A4 · Sem áudio** | **Compartilhar tela** → qualquer fonte → **desmarque** o áudio no diálogo. | "a fonte escolhida não trouxe áudio (ou o áudio foi desmarcado no diálogo). Transmitindo só vídeo." O vídeo aparece no espectador |

Ao fim de cada passo, **Encerrar** e escreva "A1 feito" (A2, A3, A4).

## B — Brave

A **aba** no Brave já tem evidência (26/11, medida pelo servidor). Faça só:

| Passo | O que fazer | Esperado |
|---|---|---|
| **B2 · Janela** | Igual ao A2, no Brave. | igual ao A2 (as duas respostas são válidas) |
| **B3 · Tela inteira** | Igual ao A3, no Brave. | igual ao A3 |

## C — C7: isolamento do áudio de JANELA

Rode primeiro no Edge (**C-Edge**) e depois no Brave (**C-Brave**). São três sons ao mesmo tempo:

1. **Janela A — bipes (660 Hz):** no navegador do teste, abra uma **janela nova** (Ctrl+N) em
   `http://localhost:5190/diagnostico/captura` e clique em **"Tocar bipes de teste (660 Hz) nesta aba"**.
   Deixe essa janela visível, sem minimizar.
2. **Janela B — 1000 Hz:** em **outra janela** do mesmo navegador, abra `http://localhost:5190/diagnostico/captura`
   e clique em **"Tocar tom contínuo de 1000 Hz nesta janela"**.
3. **Outro programa — 1300 Hz:** no **outro navegador** (Brave se o teste é no Edge; Edge se o teste é no Brave), abra
   `http://localhost:5190/diagnostico/tom?f=1300` e clique em **Tocar**.
4. Na **janela B**, role até **C7** e clique em **"Executar C7"** → guia **Janela** (não "Aba", não "Tela inteira") →
   escolha a **janela A (bipes)** → marque o áudio se aparecer → **Compartilhar**.
5. Espere a frase do C7 (cerca de 6 s). Ela diz um destes:
   - **ISOLADO**: só o som da janela capturada;
   - **NÃO isolado: outras janelas do mesmo navegador**;
   - **NÃO isolado: outro programa (áudio do sistema)**;
   - **INVÁLIDO: …**: a fonte não era uma janela, ou não havia som, ou não havia bipes. **Repita** corrigindo o que a
     frase disser.
6. Role até o fim e clique em **"Enviar resultados"**. Escreva "C-Edge feito" (ou "C-Brave feito").

Qualquer uma das três conclusões válidas é um **resultado**. O teste só falha se sair INVÁLIDO.

## D — Ciclo de vida (no Edge)

| Passo | O que fazer | Esperado |
|---|---|---|
| **D1 · Fim da trilha** | Transmita uma **aba** com som (como A1). Na barra do Edge "Compartilhando esta guia…", clique em **Parar compartilhamento**. | A transmissão termina; o indicador volta a "Áudio: desligado." e o espectador remove o cartão |
| **D2 · Encerrar** | Transmita de novo (A1) e clique em **Encerrar**. | "Áudio: desligado."; o cartão some do espectador em até 2 s |
| **D3 · Espectador em segundo plano** (o problema dos "93 reconectes") | Abra o espectador `http://localhost:5190/` numa aba. Transmita uma **aba parada** (uma página sem animação, sem som) a partir de **outra janela**. Na janela do espectador, abra uma aba nova por cima e deixe o espectador **escondido por 7 minutos**. Depois volte a ele. | O cartão da transmissão continua lá, sem "reconectando". Eu confiro no servidor quantas vezes o espectador reconectou (esperado: 0) |

Escreva "D1 feito", "D2 feito" e "D3 feito".

---

## Checklist (preencha e me devolva, ou só escreva os códigos)

| Código | Navegador | Fonte | Feito? | O que apareceu (resumo) |
|---|---|---|---|---|
| A1 | Edge | Aba | ☑ 26/11 | **APROVADO** · transmissão nº 4 · estéreo 48 kHz · ~50 pac/s · 103,4–107 kbps · 0 descartes |
| A2 | Edge | Janela | ☑ 26/11 | ☑ com áudio ☐ sem áudio · **com ressalva:** 1 descarte no transmissor, 0 no servidor · transmissão nº 3 |
| A3 | Edge | Tela inteira | ☑ 26/11 | **APROVADO** · transmissão nº 6 · estéreo 48 kHz · 50 pac/s · 106 kbps estáveis após silêncio inicial na fonte · 0 descartes |
| A4 | Edge | sem áudio | ☐ | |
| B2 | Brave | Janela | ☐ | ☐ com áudio ☐ sem áudio |
| B3 | Brave | Tela inteira | ☐ | |
| C-Edge | Edge | Janela (C7) | ☐ | ☐ isolado ☐ mesmo navegador ☐ sistema |
| C-Brave | Brave | Janela (C7) | ☐ | ☐ isolado ☐ mesmo navegador ☐ sistema |
| D1 | Edge | fim da trilha | ☐ | |
| D2 | Edge | Encerrar | ☐ | |
| D3 | Edge | espectador oculto 7 min | ☐ | |

**Como eu registro a evidência:** para cada código, anoto em `PHASE-D2.md` o que o servidor mediu (navegador, fonte,
canais, taxa, tratamentos, pacotes/s, kbps, descartes; no C7, o arquivo em `d0-results/` e os níveis de cada tom).
Um passo sem medição do servidor fica como "relatado, sem evidência".
