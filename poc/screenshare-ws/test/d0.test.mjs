import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

/* Phase D · D0: páginas de diagnóstico e registro de resultados (só metadados). Não testam áudio (não há áudio ainda). */

const dir = mkdtempSync(path.join(os.tmpdir(), 'poc-d0-'));
process.env.POC_D0_DIR = dir;
const { createWsPocServer } = await import('../server.mjs');

let server;
let port;
before(async () => {
  server = createWsPocServer({ log: () => undefined, publicUrl: null, discordClientId: null });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  port = server.address().port;
});
after(async () => {
  await server.shutdown();
  rmSync(dir, { recursive: true, force: true });
});

function request(method, pathname, body, host = 'abc.trycloudflare.com') {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathname, headers: { host, 'content-type': 'application/json' } }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, body: data, type: res.headers['content-type'] }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

describe('D0: páginas de diagnóstico', () => {
  test('páginas e scripts são servidos (também pelo túnel/proxy, para rodar dentro do Discord)', async () => {
    for (const p of ['/diagnostico/captura', '/diagnostico/activity', '/diagnostico/tom', '/diagnostico/claquete']) {
      const r = await request('GET', p);
      assert.equal(r.status, 200, p);
      assert.match(r.type, /text\/html/);
    }
    for (const p of ['/assets/d0-capture.js', '/assets/d0-activity.js', '/assets/d0-worklet.js', '/assets/d0-tom.js', '/assets/d0-claquete.js', '/assets/playout-worklet.js']) {
      const r = await request('GET', p);
      assert.equal(r.status, 200, p);
      assert.match(r.type, /javascript/);
    }
    assert.match((await request('GET', '/assets/d0-worklet.js')).body, /registerProcessor/);
  });

  test('o espectador tem o link para o diagnóstico (e continua igual no resto)', async () => {
    const html = (await request('GET', '/')).body;
    assert.match(html, /id="d0link"/);
    assert.match(html, /id="grid"/);
  });

  test('resultado válido é gravado como JSON de metadados; inválido ou grande demais é recusado', async () => {
    const ok = await request('POST', '/poc-api/d0/resultado', JSON.stringify({ page: 'activity', steps: { A1: { stateWithoutGesture: 'suspended' } } }));
    assert.equal(ok.status, 200);
    const file = JSON.parse(ok.body).file;
    assert.match(file, /activity\.json$/);
    const saved = JSON.parse(readFileSync(path.join(dir, file), 'utf8'));
    assert.equal(saved.steps.A1.stateWithoutGesture, 'suspended');
    assert.equal((await request('POST', '/poc-api/d0/resultado', JSON.stringify({ page: 'outra', steps: {} }))).status, 400);
    assert.equal((await request('POST', '/poc-api/d0/resultado', '{nao json')).status, 400);
    assert.equal((await request('POST', '/poc-api/d0/resultado', JSON.stringify({ page: 'captura', steps: {}, pad: 'x'.repeat(70_000) }))).status, 400);
    assert.equal(readdirSync(dir).length, 1);
  });
});
