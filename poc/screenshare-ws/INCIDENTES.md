# Incidentes da PoC

## 2026-11-24 — Cartão "fantasma" depois de uma queda (teste manual no Discord)

**Sintoma.** Durante um compartilhamento real, uma conexão caiu. Depois da queda, o cartão antigo ficou na
grade, preto, com "Aguardando o primeiro quadro…", ocupando espaço como se a transmissão existisse.

**Causa provável (análise do código antes da correção).**
- O servidor só removia uma transmissão no evento `close` do WebSocket do transmissor. Numa queda "silenciosa"
  (rede/túnel cai sem fechar o TCP), esse evento só vinha pelo heartbeat, que roda a cada 15 s e derruba na
  2ª falta de resposta: **15–30 s** com a transmissão "viva" no servidor.
- Enquanto isso, o transmissor reconectava e recebia um **novo id**: aparecia um cartão novo e o antigo continuava
  na lista do servidor. O espectador (que também pode ter reconectado) se inscrevia no id antigo, que não mandava
  mais quadros → "Aguardando o primeiro quadro…".
- Não existia estado "reconectando", nem retomada da mesma transmissão, nem remoção por tempo de tolerância.

**Registro.** Detectado em teste manual; a bateria de estresse A–H estava rodando nesse momento, então a
correção só começou nos arquivos usados por ela depois que a bateria terminou.

**Correção (mesmo dia).** Ver "Ciclo de vida das transmissões" no README: estado `reconnecting`, janela de
tolerância de 5 s, retomada da MESMA transmissão com o token `resume`, detecção de queda silenciosa por inatividade
(4 s) e "Sem sinal" no cartão após 2,5 s sem quadros; a aba fechada passou a contar como "Encerrar".
Testes: `test/lifecycle.test.mjs` (12, servidor real) e `e2e/lifecycle.e2e.mjs` (8, interface real no Edge sem janela).

**Ainda pendente:** validar no Discord real, pelo túnel e com captura de tela real.
