# PoC — compartilhamento de tela (Fase A)

Prova de conceito **isolada**: não faz parte do `client/` nem do `server/`, não usa a autenticação,
o chat, o aceite nem o banco do All-in-One, e não é publicada em lugar nenhum.

Objetivo: comprovar que (1) o transmissor captura a tela numa **aba do navegador**, (2) o vídeo vai
por **WebRTC** e (3) os espectadores **assistem dentro do iframe da Discord Activity**.

## Custo zero garantido

- Mídia **P2P** entre os navegadores, com STUN público e gratuito (`stun.cloudflare.com`, sem conta).
- **Nenhum** serviço pago, SFU, TURN, cartão ou faturamento. O Cloudflare Realtime SFU **não** foi
  habilitado: a documentação não garante um teto que impeça cobrança acima da franquia.
- O servidor da PoC só repassa a sinalização (SDP/ICE) e roda na sua máquina durante o teste.

Limitação esperada sem TURN: em redes com NAT simétrico/corporativas, a conexão direta pode falhar
(o diagnóstico mostra isso). Malha P2P: adequada para 2 a 4 espectadores na PoC.

## Rodar localmente

```powershell
node poc/screenshare/build.mjs
node poc/screenshare/server.mjs        # http://127.0.0.1:5190  (espectador: /   transmissor: /share)
node --test poc/screenshare/test/      # testes do servidor de sinalização
```

Teste automático sem permissão de captura: abra `/` numa aba e
`/share?fake=1#room=local&key=<publishKey>` em outra (fonte sintética).

## Teste real no Discord (manual)

Usa um **aplicativo de TESTE** separado, para não mexer na Activity oficial em produção.

1. No [Developer Portal](https://discord.com/developers/applications), crie um aplicativo novo
   (ex.: "All-in-One PoC"), habilite **Activities** e copie o **Client ID** (é público).
2. Crie `poc/screenshare/dist/poc-config.json` (fica fora do Git):
   `{ "publicUrl": "https://<túnel>.trycloudflare.com", "discordClientId": "<Client ID do app de teste>" }`
3. Suba o servidor e o túnel: `node poc/screenshare/server.mjs` e
   `cloudflared tunnel --url http://localhost:5190`.
4. No app de teste, **Activities → URL Mappings**: `/` → `<túnel>.trycloudflare.com`.
5. Num canal de voz, abra a Activity do app de teste com duas contas (A transmite, B assiste).
6. A clica em **Compartilhar tela (abre no navegador)** → confirma o link do Discord → na aba do
   navegador escolhe a qualidade e clica em **Compartilhar tela**.
7. B (dentro do Discord) deve ver o vídeo, com estatísticas e o diagnóstico na própria tela.

Os resultados (sem IPs nem SDP) aparecem no terminal do servidor como linhas `[poc] {...}`.
Ao terminar, pare o servidor e o túnel e apague o app de teste se quiser.
