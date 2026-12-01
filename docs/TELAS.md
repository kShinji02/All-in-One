# Compartilhamento de tela (uso entre amigos)

O Discord bloqueia o WebRTC dentro das Activities, então o All-in-One transmite telas com WebCodecs por
WebSocket:
- **quem transmite** escolhe a tela numa aba do navegador (Edge ou Brave);
- **quem assiste** vê dentro da Activity;
- **o código** fica em `poc/screenshare-ws/`.

Na página de transmissão, cada pessoa escolhe **Tela, janela ou aba** (com áudio opcional) ou **Câmera** (só vídeo).
Não há microfone nem chat de voz próprio, porque a voz fica com a chamada do Discord.

## Como funciona (custo zero)

| Parte | Onde roda | Custo |
|---|---|---|
| Interface da Activity e páginas `/tela/` | Cloudflare Workers (`client/worker/index.js`) | plano Free, que não cobra excedente |
| Servidor de telas, que repassa o vídeo | **o seu computador**, porta 5190 | R$ 0 |
| Ligação entre os dois | Cloudflare Quick Tunnel, com endereço salvo no KV `TELA` | plano Free |
| Chat, login e aceite dos termos | Render e Neon, como antes | sem mudança |

- **Por que não no Render:** o plano gratuito inclui só 5 GB de banda por mês, e passar disso desliga **todos**
  os serviços até o mês seguinte. Uma hora de vídeo em 720p consome cerca de 1 GB por espectador.
- **Caminho de uma requisição:** o Discord manda tudo de `/` para o Worker. O Worker encaminha `/tela/*` para o
  endereço atual do túnel, que fica gravado no KV, sem o prefixo `/tela`. Não é preciso mudar nada no Developer
  Portal.

## Configuração (uma vez)

1. Instale o `cloudflared`: `winget install --id Cloudflare.cloudflared`.
2. Faça login no Wrangler: `npx --yes wrangler@4.158.0 login`.
3. Crie o KV na sua conta e grave o id dele em `client/wrangler.jsonc`:
   ```powershell
   node poc/screenshare-ws/hospedar.mjs --configurar
   ```
4. Publique o frontend com o Worker novo. Dentro de `client/`, rode `npm run cf:deploy`.

## Para liberar as telas

```powershell
node poc/screenshare-ws/hospedar.mjs
```

O script faz quatro coisas:
- gera as páginas;
- liga o servidor de telas com o Client ID e o Client Secret do app oficial, lidos do `.env` da raiz e nunca
  impressos;
- abre o túnel;
- grava o endereço do túnel no KV.

### Em segundo plano (sem deixar janela aberta)

- **Ligar:** dê dois cliques em `poc\screenshare-ws\ligar-telas.cmd`. As telas continuam ligadas mesmo depois de
  fechar o PowerShell. O que o script escreve vai para `poc\screenshare-ws	elas.log`.
- **Desligar:** dê dois cliques em `poc\screenshare-ws\desligar-telas.cmd`. Ele encerra o servidor e o túnel e apaga
  o endereço do KV.

Na Activity, o painel **Tela e câmera** passa a mostrar **Ligado**, e o botão **Abrir telas** leva às telas.
Para desligar, use Ctrl+C: o script apaga o endereço do KV, e a Activity volta a mostrar **Desligado**.

## Limites conhecidos

- As telas só funcionam com o seu computador ligado e o script rodando.
- **Uma transmissão:**
  - até 4 transmissões ao mesmo tempo;
  - 720p a 30 fps é o padrão recomendado;
  - 1080p só com 1 ou 2 transmissões.
- **Rede:**
  - o vídeo passa pela sua internet: cada espectador recebe cerca de 2–4 Mbps por transmissão assistida;
  - todo o tráfego sai da sua conexão de upload.
- Ao abrir as telas, o chat da Activity fecha. Para voltar, use **← Voltar ao All-in-One**.
- Reiniciar o script troca a chave da sala: quem estava transmitindo gera o link de novo.
- O plano Free da Cloudflare tem limite diário de requisições. Cada conexão das telas conta uma vez, o que sobra
  muito para um grupo de amigos. Acima do limite, as telas param até o dia seguinte, sem cobrança.
