/**
 * Antes de publicar: o KV "TELA" do wrangler.jsonc precisa ter um id real. Sem ele o deploy falharia (ou
 * publicaria um Worker que não acha o servidor de telas). O id é gravado por
 * `node poc/screenshare-ws/hospedar.mjs --configurar`.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'wrangler.jsonc');
const config = JSON.parse(readFileSync(file, 'utf8').replace(/^\s*\/\/.*$/gm, ''));
const kv = (config.kv_namespaces ?? []).find((entry) => entry.binding === 'TELA');
if (!kv || !/^[0-9a-f]{32}$/.test(kv.id ?? '')) {
  console.error('[check-kv] o KV "TELA" ainda não foi criado. Rode uma vez, na raiz do projeto:');
  console.error('  node poc/screenshare-ws/hospedar.mjs --configurar');
  process.exit(1);
}
console.log('[check-kv] ok');
