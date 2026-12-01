#!/usr/bin/env node
/**
 * Hospeda o compartilhamento de tela do All-in-One oficial NESTE computador, com custo zero.
 *
 *   node poc/screenshare-ws/hospedar.mjs --configurar   (uma vez: cria o KV "TELA" na sua conta Cloudflare)
 *   node poc/screenshare-ws/hospedar.mjs                (sempre que quiser liberar as telas para os amigos)
 *
 * O que ele faz:
 *  1. gera o build das páginas de tela (dist/);
 *  2. inicia o servidor de telas na porta 5190, com o Client ID e o Client Secret do app OFICIAL lidos do .env da
 *     raiz (os valores nunca são impressos);
 *  3. abre um Cloudflare Quick Tunnel para ele (endereço novo a cada execução);
 *  4. grava esse endereço no KV "TELA" (chave "origem"): o Worker do frontend passa a encaminhar /tela/* para cá.
 *     Nada muda no Discord Developer Portal.
 *  Ctrl+C: apaga o endereço do KV e encerra tudo (a Activity passa a mostrar "servidor de telas desligado").
 *
 * Pré-requisitos: `cloudflared` instalado e o Wrangler logado (`npx --yes wrangler@4.158.0 login`, uma vez).
 */
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const CLIENT = path.join(ROOT, 'client');
/** Número do processo do script ligado (para `--desligar`, quando ele roda em segundo plano sem janela). */
export const PID_FILE = path.join(HERE, '.telas.pid');
const WRANGLER = ['--yes', 'wrangler@4.158.0'];
const PORT = Number(process.env.TELA_PORT ?? 5190);
const PUBLIC_URL = (process.env.TELA_PUBLIC_URL ?? 'https://all-in-one-frontend.all-in-one-activity.workers.dev/tela').replace(/\/+$/, '');
const isWin = process.platform === 'win32';

const log = (msg) => console.log(`[telas] ${msg}`);
const fail = (msg) => {
  console.error(`[telas] ${msg}`);
  process.exit(1);
};

function npx(args, { cwd = CLIENT, capture = false } = {}) {
  const result = spawnSync(isWin ? 'npx.cmd' : 'npx', [...WRANGLER, ...args], { cwd, encoding: 'utf8', shell: isWin, stdio: capture ? 'pipe' : 'inherit' });
  return result;
}

/** .env da raiz → objeto (KEY=VALUE, sem aspas). Nunca imprime valores. */
export function readEnvFile(file) {
  const env = {};
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return env;
  }
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (match) env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return env;
}

/** Atualiza o id do KV "TELA" no client/wrangler.jsonc (mantém o resto do arquivo). */
export function setKvId(text, id) {
  return text.replace(/("binding":\s*"TELA",\s*"id":\s*")[^"]*(")/, `$1${id}$2`);
}

function configure() {
  log('Criando o KV "TELA" na sua conta Cloudflare (plano Free, sem custo)…');
  const result = npx(['kv', 'namespace', 'create', 'TELA'], { capture: true });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const id = output.match(/"id":\s*"([0-9a-f]{32})"/)?.[1] ?? output.match(/\b([0-9a-f]{32})\b/)?.[1];
  if (!id) fail(`Não consegui criar o KV. Confira o login do Wrangler (npx --yes wrangler@4.158.0 login).\n${output}`);
  const file = path.join(CLIENT, 'wrangler.jsonc');
  const updated = setKvId(readFileSync(file, 'utf8'), id);
  writeFileSync(file, updated);
  log(`KV criado e gravado em client/wrangler.jsonc (id ${id}).`);
  log('Agora publique o frontend uma vez:  cd client  e depois  npm run cf:deploy');
}

const portFree = (port) =>
  new Promise((resolve) => {
    const server = net.createServer().once('error', () => resolve(false)).once('listening', () => server.close(() => resolve(true)));
    server.listen(port, '127.0.0.1');
  });

async function waitHttp(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { cache: 'no-store' });
      if (res.ok) return true;
    } catch {
      // ainda subindo
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

function startTunnel() {
  return new Promise((resolve, reject) => {
    const child = spawn('cloudflared', ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${PORT}`], { stdio: ['ignore', 'pipe', 'pipe'], shell: isWin, windowsHide: true });
    const timer = setTimeout(() => reject(new Error('o cloudflared não informou o endereço em 60 s')), 60_000);
    const onData = (chunk) => {
      const url = String(chunk).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/)?.[0];
      if (url) {
        clearTimeout(timer);
        resolve({ child, url });
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error.code === 'ENOENT' ? new Error('cloudflared não encontrado (winget install --id Cloudflare.cloudflared)') : error);
    });
  });
}

function publishOrigin(url) {
  const result = npx(['kv', 'key', 'put', 'origem', url, '--binding', 'TELA', '--remote'], { capture: true });
  if (result.status !== 0) throw new Error(`não consegui gravar o endereço no KV:\n${result.stderr ?? ''}`);
}

function clearOrigin() {
  npx(['kv', 'key', 'delete', 'origem', '--binding', 'TELA', '--remote'], { capture: true });
}

async function host() {
  const kvId = readFileSync(path.join(CLIENT, 'wrangler.jsonc'), 'utf8').match(/"binding":\s*"TELA",\s*"id":\s*"([^"]*)"/)?.[1];
  if (!/^[0-9a-f]{32}$/.test(kvId ?? '')) fail('O KV "TELA" ainda não existe. Rode antes:  node poc/screenshare-ws/hospedar.mjs --configurar');

  const env = readEnvFile(path.join(ROOT, '.env'));
  if (!env.VITE_DISCORD_CLIENT_ID) fail('Falta VITE_DISCORD_CLIENT_ID no .env da raiz.');
  if (!env.DISCORD_CLIENT_SECRET) log('Aviso: sem DISCORD_CLIENT_SECRET no .env, os nomes aparecem como "não verificado".');
  if (!(await portFree(PORT))) fail(`A porta ${PORT} já está em uso (outro servidor de telas ligado?). Encerre-o e tente de novo.`);

  log('Gerando as páginas de tela…');
  if (spawnSync(process.execPath, [path.join(HERE, 'build.mjs')], { stdio: 'inherit' }).status !== 0) fail('o build falhou.');

  const server = spawn(process.execPath, [path.join(HERE, 'server.mjs')], {
    stdio: ['ignore', 'inherit', 'inherit'],
    windowsHide: true,
    env: {
      ...process.env,
      POC_PORT: String(PORT),
      POC_PUBLIC_URL: PUBLIC_URL,
      POC_DISCORD_CLIENT_ID: env.VITE_DISCORD_CLIENT_ID,
      ...(env.DISCORD_CLIENT_SECRET ? { POC_DISCORD_CLIENT_SECRET: env.DISCORD_CLIENT_SECRET } : {}),
    },
  });
  if (!(await waitHttp(`http://127.0.0.1:${PORT}/poc-api/config`, 20_000))) fail('o servidor de telas não respondeu.');
  log(`Servidor de telas ligado em http://127.0.0.1:${PORT}.`);
  writeFileSync(PID_FILE, String(process.pid));

  let tunnel = null;
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    log('Encerrando: apagando o endereço do KV…');
    clearOrigin();
    rmSync(PID_FILE, { force: true });
    tunnel?.child.kill();
    server.kill();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  server.once('exit', (code) => {
    if (!stopping) {
      log(`O servidor de telas parou (código ${code}).`);
      stop();
    }
  });

  const openTunnel = async () => {
    tunnel = await startTunnel();
    log(`Túnel: ${tunnel.url}`);
    if (!(await waitHttp(`${tunnel.url}/poc-api/config`, 60_000))) log('Aviso: o túnel ainda não responde; gravando o endereço mesmo assim.');
    publishOrigin(tunnel.url);
    log(`Pronto! Telas liberadas em ${PUBLIC_URL}/ e no botão "Abrir telas" da Activity. Ctrl+C para desligar.`);
    tunnel.child.once('exit', () => {
      if (stopping) return;
      log('O túnel caiu; abrindo outro…');
      openTunnel().catch((error) => log(`Falha ao reabrir o túnel: ${error.message}`));
    });
  };
  await openTunnel();
}

/**
 * `--desligar`: encerra o script que roda em segundo plano (sem janela, sem Ctrl+C). Fecha o processo e os filhos
 * (servidor de telas e túnel) e apaga o endereço do KV, como o Ctrl+C faria.
 */
function shutdown() {
  let pid = null;
  try {
    pid = Number(readFileSync(PID_FILE, 'utf8').trim()) || null;
  } catch {
    pid = null;
  }
  if (pid) {
    const killed = isWin
      ? spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8', windowsHide: true }).status === 0
      : (() => {
          try {
            process.kill(pid, 'SIGTERM');
            return true;
          } catch {
            return false;
          }
        })();
    log(killed ? `Script de telas (processo ${pid}) encerrado.` : 'O script de telas já não estava rodando.');
  } else {
    log('Nenhum script de telas registrado como ligado.');
  }
  log('Apagando o endereço do KV…');
  clearOrigin();
  rmSync(PID_FILE, { force: true });
  log('Telas desligadas.');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  if (process.argv.includes('--configurar')) configure();
  else if (process.argv.includes('--desligar')) shutdown();
  else host().catch((error) => fail(error.message));
}
