/**
 * Phase D · ID1/ID2 — identidade Discord na PoC (servidor). Plano: PHASE-D-AUDIO-PLAN.md, seção 12.
 *
 * ID1: o espectador manda o `code` do `authorize` (escopo só `identify`) pelo WebSocket. Aqui ele é trocado em
 *      https://discord.com/api/oauth2/token com o segredo do app de TESTE (variável de ambiente local
 *      POC_DISCORD_CLIENT_SECRET), e o token é validado em GET /oauth2/@me: tem de ter sido emitido para ESTE app
 *      (application.id) e com `identify`. Só { id, username, global_name, avatar } ficam, em memória, na conexão.
 *      O access token nunca vai para disco, log, painel, `streams` nem URL.
 * ID2: autorização de uso único (128 bits, 60 s, presa a sala + usuário) para a página externa de transmissão, que a
 *      apresenta na 1ª mensagem do WebSocket (`hello`), nunca na URL.
 *
 * Sem segredo configurado, tudo isto fica desligado e a PoC segue com o nome digitado e o selo "não verificado".
 */
import { randomBytes } from "node:crypto";

export const DISCORD_API = "https://discord.com/api";
export const IDENTITY_LIMITS = Object.freeze({
  exchangeTimeoutMs: 5000,
  grantTtlMs: 60_000,
  grantsPerMinute: 5, // por conexão de espectador
  maxPendingGrants: 1000,
  authPerMinute: 6, // tentativas de autenticação por conexão
});

const USER_ID = /^\d{1,20}$/;
const AVATAR = /^(a_)?[0-9a-f]{32}$/;

/** Usuário do Discord reduzido ao que a PoC mostra. Formato fora do esperado → null. */
export function pickUser(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || !USER_ID.test(raw.id) || typeof raw.username !== "string") return null;
  const clean = (v, max) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max) || null : null);
  return {
    id: raw.id,
    username: clean(raw.username, 32) ?? "usuario",
    global_name: clean(raw.global_name, 32),
    avatar: typeof raw.avatar === "string" && AVATAR.test(raw.avatar) ? raw.avatar : null,
  };
}

export class IdentityError extends Error {
  constructor(reason, retryAfterMs = null) {
    super(reason);
    this.reason = reason; // código curto: vai ao cliente (nunca o corpo da resposta do Discord)
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * @param {{ clientId: string|null, clientSecret: string|null, fetchImpl?: typeof fetch, now?: () => number, log?: (s: string) => void, limits?: typeof IDENTITY_LIMITS }} options
 */
export function createIdentity({ clientId, clientSecret, fetchImpl = globalThis.fetch, now = Date.now, log = () => undefined, limits = IDENTITY_LIMITS }) {
  const enabled = Boolean(clientId && clientSecret);
  const grants = new Map(); // token -> { room, user, expiresAt }

  async function call(url, init) {
    let response;
    try {
      response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(limits.exchangeTimeoutMs) });
    } catch (error) {
      log(`[identidade] Discord fora de alcance (${error?.name ?? "erro"})`);
      throw new IdentityError("discord_unreachable");
    }
    if (response.status === 429) {
      const retry = Number(response.headers?.get?.("retry-after"));
      throw new IdentityError("discord_rate_limited", Number.isFinite(retry) ? Math.round(retry * 1000) : 5000);
    }
    if (response.status >= 500) throw new IdentityError("discord_unavailable");
    const body = await response.json().catch(() => null);
    return { status: response.status, body };
  }

  return {
    get enabled() {
      return enabled;
    },
    /** Troca o código e valida o token. Devolve { user, accessToken } ou lança IdentityError. */
    async exchange(code) {
      if (!enabled) throw new IdentityError("identity_disabled");
      if (typeof code !== "string" || code.length < 6 || code.length > 128 || !/^[A-Za-z0-9._~-]+$/.test(code)) throw new IdentityError("invalid_code");
      const token = await call(`${DISCORD_API}/oauth2/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, grant_type: "authorization_code", code }),
      });
      const accessToken = token.body?.access_token;
      if (token.status !== 200 || typeof accessToken !== "string") throw new IdentityError("code_rejected");
      const me = await call(`${DISCORD_API}/v10/oauth2/@me`, { headers: { Authorization: `Bearer ${accessToken}` } });
      const info = me.body;
      if (me.status !== 200 || typeof info?.application?.id !== "string" || !Array.isArray(info?.scopes)) throw new IdentityError("token_rejected");
      if (info.application.id !== clientId) {
        log("[identidade] token emitido para outra aplicação recusado");
        throw new IdentityError("wrong_application");
      }
      if (!info.scopes.includes("identify")) throw new IdentityError("missing_scope");
      const user = pickUser(info.user);
      if (!user) throw new IdentityError("invalid_user");
      return { user, accessToken };
    },
    /** ID2: autorização de uso único para a página de transmissão. */
    createGrant(room, user) {
      const at = now();
      for (const [k, g] of grants) if (g.expiresAt <= at) grants.delete(k);
      if (grants.size >= limits.maxPendingGrants) return null;
      const token = randomBytes(16).toString("hex"); // 128 bits
      grants.set(token, { room, user, expiresAt: at + limits.grantTtlMs });
      return { token, expiresInMs: limits.grantTtlMs };
    },
    /** Confere e CONSOME a autorização. Devolve o usuário ou null (inexistente, vencida, de outra sala, já usada). */
    consumeGrant(token, room) {
      if (typeof token !== "string" || !/^[0-9a-f]{32}$/.test(token)) return null;
      const g = grants.get(token);
      if (!g) return null;
      grants.delete(token); // uso único, mesmo se recusada por sala errada
      if (g.expiresAt <= now() || g.room !== room) return null;
      return g.user;
    },
    get pendingGrants() {
      return grants.size;
    },
  };
}
