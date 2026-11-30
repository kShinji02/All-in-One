/**
 * Phase D · ID2 — o transmissor não põe segredos na URL do WebSocket: a chave da sala, o token de retomada e a
 * autorização vão na 1ª mensagem (`hello`). Este ajudante faz isso nos clientes de teste: a query fica só com
 * `room` e `role`; o resto vai no `hello`, enviado assim que a conexão abre (antes de qualquer outra mensagem).
 */
const HELLO_FIELDS = ['key', 'resume', 'name', 'owner', 'grant'];

export function splitHello(params) {
  if (params.role !== 'publisher') return { query: params, hello: null };
  const query = {};
  const hello = { type: 'hello' };
  for (const [k, v] of Object.entries(params)) {
    if (HELLO_FIELDS.includes(k)) {
      if (v !== undefined && v !== null) hello[k] = String(v);
    } else query[k] = v;
  }
  return { query, hello };
}

/** Registra o envio do `hello` na abertura (o 1º listener de 'open', então sai antes de qualquer outra mensagem). */
export function sendHello(ws, params) {
  const { hello } = splitHello(params);
  if (hello) ws.once('open', () => ws.send(JSON.stringify(hello)));
  return ws;
}
