/**
 * Copia os documentos legais (../legal-site) para dist/legal/, para que a Cloudflare os publique junto com o
 * frontend (https://<frontend>/legal/terms.html e /legal/privacy.html). Os bytes são copiados sem alteração:
 * o hash SHA-256 registrado no servidor (server/legal/config.js) é o do arquivo em legal-site/.
 */
import { copyFileSync, mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const client = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = path.resolve(client, '..', 'legal-site');
const target = path.join(client, 'dist', 'legal');

mkdirSync(target, { recursive: true });
const files = readdirSync(source).filter((name) => /\.(html|css)$/.test(name));
for (const name of files) copyFileSync(path.join(source, name), path.join(target, name));
console.log(`[copy-legal] ${files.length} arquivo(s) em dist/legal/: ${files.join(', ')}`);
