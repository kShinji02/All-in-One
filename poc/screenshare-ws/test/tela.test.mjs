import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readEnvFile, setKvId } from '../hospedar.mjs';

/* Telas no All-in-One oficial (docs/TELAS.md): páginas servidas em /tela/ pelo Worker e script de hospedagem. */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('telas no All-in-One oficial', () => {
  test('espectador e transmissor carregam o script por caminho RELATIVO (funciona em / e em /tela/)', async () => {
    for (const page of ['viewer.html', 'share.html']) {
      const html = await readFile(path.join(ROOT, 'dist', page), 'utf8');
      assert.match(html, /<script type="module" src="assets\/[a-z-]+\.js"><\/script>/, page);
    }
  });

  test('o cliente monta config, relatórios, WebSocket e worklet com o prefixo BASE', async () => {
    const common = await readFile(path.join(ROOT, 'src', 'common.js'), 'utf8');
    assert.match(common, /fetch\(`\$\{BASE\}\/poc-api\/config`/);
    assert.match(common, /fetch\(`\$\{BASE\}\/poc-api\/report`/);
    assert.match(common, /\$\{location\.host\}\$\{BASE\}\/ws\?/);
    const player = await readFile(path.join(ROOT, 'src', 'audio', 'player.js'), 'utf8');
    assert.match(player, /workletUrl = `\$\{BASE\}\/assets\/playout-worklet\.js`/);
  });

  test('áudio: pede só o som da janela escolhida e avisa que a tela inteira leva as vozes do Discord', async () => {
    const publisher = await readFile(path.join(ROOT, 'src', 'publisher.js'), 'utf8');
    assert.match(publisher, /systemAudio: 'include', windowAudio: 'window'/);
    assert.match(publisher, /s\.audioSurface === 'monitor'/);
    assert.match(publisher, /inclusive as vozes do Discord/);
    const share = await readFile(path.join(ROOT, 'dist', 'share.html'), 'utf8');
    assert.match(share, /<p id="voice-warning" class="warn" role="alert" hidden><\/p>/);
    assert.match(share, /compartilhe uma <strong>janela<\/strong>/);
  });

  test('compartilhar: se o Discord não abrir o navegador, mostra o motivo e o botão Copiar link', async () => {
    const viewer = await readFile(path.join(ROOT, 'src', 'viewer.js'), 'utf8');
    assert.match(viewer, /result\?\.opened !== false/);
    assert.match(viewer, /showLinkFallback\(url, reason\)/);
    const html = await readFile(path.join(ROOT, 'dist', 'viewer.html'), 'utf8');
    assert.match(html, /<button id="copy-link" class="ghost">Copiar link<\/button>/);
  });

  test('nome: vem do Discord (#nome=) ou do último digitado, sem precisar digitar toda vez', async () => {
    const viewer = await readFile(path.join(ROOT, 'src', 'viewer.js'), 'utf8');
    assert.match(viewer, /me\?\.global_name \?\? me\?\.username \?\? aioName/);
    assert.match(viewer, /&nome=\$\{encodeURIComponent\(discordName\)\}/);
    const publisher = await readFile(path.join(ROOT, 'src', 'publisher.js'), 'utf8');
    assert.match(publisher, /\$\('name'\)\.value = savedName\(\) \?\? discordName \?\? 'Participante'/);
    assert.match(publisher, /rememberName\(name\)/);
  });

  test('câmera: opção Tela/Câmera, getUserMedia só com vídeo; microfone escondido (a voz fica com o Discord)', async () => {
    const share = await readFile(path.join(ROOT, 'dist', 'share.html'), 'utf8');
    assert.match(share, /<select id="source"><option value="screen" selected>Tela, janela ou aba<\/option><option value="camera">Câmera<\/option><\/select>/);
    assert.match(share, /<div id="mic-area" hidden>/);
    const publisher = await readFile(path.join(ROOT, 'src', 'publisher.js'), 'utf8');
    assert.match(publisher, /getUserMedia\(\{[\s\S]{0,220}?audio: false,/);
    assert.match(publisher, /const wantAudio = !camera &&/);
    const viewer = await readFile(path.join(ROOT, 'dist', 'viewer.html'), 'utf8');
    assert.match(viewer, /Compartilhar tela ou câmera \(abre no navegador\)/);
  });

  test('tela + câmera: botão abre outra aba com a outra fonte e uma 2ª autorização de uso único', async () => {
    const viewer = await readFile(path.join(ROOT, 'src', 'viewer.js'), 'utf8');
    assert.match(viewer, /const grant2 = grant \? await requestGrant\(\) : null;/);
    assert.match(viewer, /&grant2=\$\{grant2\}/);
    const publisher = await readFile(path.join(ROOT, 'src', 'publisher.js'), 'utf8');
    assert.match(publisher, /hash\.delete\('grant2'\)/);
    assert.match(publisher, /next\.set\('fonte', other\)/);
    assert.match(publisher, /extraGrant = null; \/\/ uso único/);
    const share = await readFile(path.join(ROOT, 'dist', 'share.html'), 'utf8');
    assert.match(share, /<button id="also" class="ghost">Ligar também a câmera \(nova aba\)<\/button>/);
  });

  test('hospedar: lê o .env sem aspas e grava o id do KV TELA no wrangler.jsonc', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tela-'));
    try {
      const file = path.join(dir, '.env');
      await writeFile(file, 'VITE_DISCORD_CLIENT_ID=123\r\nDISCORD_CLIENT_SECRET="abc def"\n# comentario\nX = \'y\'\n');
      assert.deepEqual(readEnvFile(file), { VITE_DISCORD_CLIENT_ID: '123', DISCORD_CLIENT_SECRET: 'abc def', X: 'y' });
      assert.deepEqual(readEnvFile(path.join(dir, 'nao-existe')), {});
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    const config = await readFile(path.join(ROOT, '..', '..', 'client', 'wrangler.jsonc'), 'utf8');
    const id = 'f'.repeat(32);
    const updated = setKvId(config, id);
    assert.match(updated, new RegExp(`"binding": "TELA", "id": "${id}"`));
    assert.equal(updated.replace(id, ''), config.replace(/("binding": "TELA", "id": ")[^"]*/, '$1'));
  });
});
