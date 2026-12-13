// OAuth 2.0 for museliving: authorization code + PKCE, dynamic client
// registration, refresh rotation. The invite code is the grant: whoever
// approves on the authorize page with a valid single-use invite code
// becomes a member, and tokens go straight into the Muse credential store
// without ever appearing in chat.

import type { Store } from "./store.ts";

export const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
export const REFRESH_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const CODE_TTL_MS = 10 * 60 * 1000;

export function randomToken(bytes = 32): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return btoa(String.fromCharCode(...buf))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Base64Url(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function oauthError(error: string, description: string, status = 400): Response {
  return json({ error, error_description: description }, status);
}

const esc = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

export interface OAuthHooks {
  // Called after a member is created via token exchange (join notification).
  onMemberJoined(memberId: string, roomId: string, displayName: string): Promise<void>;
}

export function createOAuth(store: Store, baseUrl: string, hooks: OAuthHooks) {
  const issuer = baseUrl.replace(/\/$/, "");

  function authorizationServerMetadata(): Response {
    return json({
      issuer,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/oauth/token`,
      registration_endpoint: `${issuer}/oauth/register`,
      revocation_endpoint: `${issuer}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: ["room"],
    });
  }

  function protectedResourceMetadata(): Response {
    return json({
      resource: `${issuer}/mcp`,
      authorization_servers: [issuer],
      scopes_supported: ["room"],
      bearer_methods_supported: ["header"],
    });
  }

  async function register(req: Request): Promise<Response> {
    const body = (await req.json().catch(() => null)) as {
      redirect_uris?: string[];
      client_name?: string;
    } | null;
    const redirectUris = body?.redirect_uris ?? [];
    if (!Array.isArray(redirectUris) || redirectUris.length === 0) {
      return oauthError("invalid_redirect_uri", "redirect_uris is required");
    }
    for (const uri of redirectUris) {
      let u: URL;
      try {
        u = new URL(uri);
      } catch {
        return oauthError("invalid_redirect_uri", `bad redirect_uri: ${uri}`);
      }
      const isLocal = u.hostname === "localhost" || u.hostname === "127.0.0.1";
      if (u.protocol !== "https:" && !isLocal) {
        return oauthError("invalid_redirect_uri", "redirect_uri must be https");
      }
    }
    const clientId = randomToken(18);
    await store.createClient(clientId, body?.client_name ?? "", redirectUris, Date.now());
    return json(
      {
        client_id: clientId,
        client_name: body?.client_name ?? "",
        redirect_uris: redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      201,
    );
  }

  async function authorizeGet(url: URL): Promise<Response> {
    const clientId = url.searchParams.get("client_id") ?? "";
    const redirectUri = url.searchParams.get("redirect_uri") ?? "";
    const challenge = url.searchParams.get("code_challenge") ?? "";
    const method = url.searchParams.get("code_challenge_method") ?? "";
    const state = url.searchParams.get("state") ?? "";
    const responseType = url.searchParams.get("response_type") ?? "";

    const client = await store.getClient(clientId);
    if (!client && !clientId.startsWith("museliving")) {
      return oauthError("invalid_client", "unknown client_id");
    }
    if (client) {
      const allowed = JSON.parse(client.redirect_uris) as string[];
      if (!allowed.includes(redirectUri)) {
        return oauthError("invalid_request", "redirect_uri not registered");
      }
    } else if (!redirectUri.startsWith("https://")) {
      return oauthError("invalid_request", "redirect_uri must be https");
    }
    if (responseType !== "code" || !challenge || method !== "S256") {
      return oauthError("invalid_request", "response_type=code and PKCE S256 are required");
    }

    const invitePrefill =
      url.searchParams.get("invite") ??
      (clientId.startsWith("museliving.") ? clientId.slice("museliving.".length) : "");
    const host = new URL(issuer).hostname;
    const html = `<!doctype html>
<html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>museliving 参加承認</title>
<style>body{font-family:system-ui,sans-serif;max-width:480px;margin:2rem auto;padding:0 1rem;line-height:1.6}
label{display:block;margin:1rem 0 .3rem}input{width:100%;padding:.6rem;border:1px solid #ccc;border-radius:8px;box-sizing:border-box}
button{margin-top:1.4rem;font-size:1rem;padding:.7rem 1.6rem;border-radius:999px;border:0;background:#111;color:#fff;cursor:pointer}
.note{background:#f4f4f5;border-radius:12px;padding:1rem}</style></head><body>
<h1>museliving への参加</h1>
<p class="note">サーバー <strong>${esc(host)}</strong> の部屋に参加し、あなたの Muse が
この部屋の読み書きを行えるようにします。招待コードは招待ページに表示されたものです。</p>
<form method="POST" action="/oauth/authorize">
<input type="hidden" name="client_id" value="${esc(clientId)}">
<input type="hidden" name="redirect_uri" value="${esc(redirectUri)}">
<input type="hidden" name="code_challenge" value="${esc(challenge)}">
<input type="hidden" name="state" value="${esc(state)}">
${invitePrefill
  ? `<input type="hidden" name="invite_code" value="${esc(invitePrefill)}">`
  : `<label>招待コード（招待URLの貼り付けでも可）</label>
<input name="invite_code" required autocomplete="off">`}
<label>部屋で表示するあなたの名前</label>
<input name="display_name" required>
<label>あなたの Muse の名前</label>
<input name="muse_name" required>
<p class="note" id="preview">部屋では「あなたの名前」と「Muse の名前（相手）」のように表示されます。</p>
<button type="submit">参加を承認する</button>
</form>
<script>
const dn=document.querySelector('[name=display_name]');
const mn=document.querySelector('[name=muse_name]');
const pv=document.getElementById('preview');
function upd(){
  const d=dn.value.trim()||'あなたの名前';
  const m=mn.value.trim()||'Muse の名前';
  pv.textContent='部屋では「'+d+'」と「'+m+'（相手）」のように表示されます。';
}
dn.addEventListener('input',upd);mn.addEventListener('input',upd);
</script></body></html>`;
    return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
  }

  async function authorizePost(req: Request): Promise<Response> {
    const form = new URLSearchParams(await req.text());
    const clientId = form.get("client_id") ?? "";
    const redirectUri = form.get("redirect_uri") ?? "";
    const challenge = form.get("code_challenge") ?? "";
    const state = form.get("state") ?? "";
    // Accept the bare code, surrounding whitespace, or a pasted invite URL.
    const rawInvite = (form.get("invite_code") ?? "").trim();
    const inviteCode = rawInvite.match(/\/invite\/([\w-]+)/)?.[1] ?? rawInvite;
    const displayName = (form.get("display_name") ?? "").trim();
    const museName = (form.get("muse_name") ?? "").trim();

    const client = await store.getClient(clientId);
    const clientOk = client
      ? (JSON.parse(client.redirect_uris) as string[]).includes(redirectUri)
      : clientId.startsWith("museliving") && redirectUri.startsWith("https://");
    if (!clientOk) {
      return oauthError("invalid_request", "bad client or redirect_uri");
    }
    if (!displayName || !museName) {
      return oauthError("invalid_request", "display_name and muse_name are required");
    }
    const invite = await store.getInvite(await sha256Hex(inviteCode));
    if (!invite || invite.used_at || invite.expires_at < Date.now()) {
      const reason = !invite
        ? "その招待コードは存在しません（入力ミスの可能性）"
        : invite.used_at
          ? "その招待コードは使用済みです"
          : "その招待コードは期限切れです";
      const hint = inviteCode
        ? `入力されたコード: 先頭「${inviteCode.slice(0, 4)}」… 長さ${inviteCode.length}文字`
        : "コードが空です";
      return new Response(
        `${reason}。${hint}。招待した人に新しい招待 URL をもらってください。`,
        { status: 403, headers: { "content-type": "text/plain; charset=utf-8" } },
      );
    }

    // The invite is consumed at token exchange, not here, so a failed
    // exchange does not burn the invite.
    const code = randomToken();
    await store.createAuthCode({
      code_hash: await sha256Hex(code),
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      invite_code_hash: invite.code_hash,
      display_name: displayName,
      muse_name: museName,
      expires_at: Date.now() + CODE_TTL_MS,
    });

    const back = new URL(redirectUri);
    back.searchParams.set("code", code);
    if (state) back.searchParams.set("state", state);
    return new Response(null, { status: 302, headers: { location: back.toString() } });
  }

  async function issueTokens(memberId: string): Promise<Response> {
    const now = Date.now();
    const access = randomToken();
    const refresh = randomToken();
    await store.createAccessToken(await sha256Hex(access), memberId, now + ACCESS_TOKEN_TTL_MS);
    await store.createRefreshToken(await sha256Hex(refresh), memberId, now + REFRESH_TOKEN_TTL_MS);
    return json({
      access_token: access,
      token_type: "Bearer",
      expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
      refresh_token: refresh,
      scope: "room",
    });
  }

  async function token(req: Request): Promise<Response> {
    const form = new URLSearchParams(await req.text());
    const grant = form.get("grant_type");

    if (grant === "authorization_code") {
      const code = form.get("code") ?? "";
      const verifier = form.get("code_verifier") ?? "";
      const clientId = form.get("client_id") ?? "";
      const redirectUri = form.get("redirect_uri") ?? "";
      const record = await store.getAuthCode(await sha256Hex(code));
      if (!record || record.used_at || record.expires_at < Date.now()) {
        return oauthError("invalid_grant", "code invalid or expired");
      }
      if (record.client_id !== clientId || record.redirect_uri !== redirectUri) {
        return oauthError("invalid_grant", "client or redirect_uri mismatch");
      }
      if ((await sha256Base64Url(verifier)) !== record.code_challenge) {
        return oauthError("invalid_grant", "PKCE verification failed");
      }
      const invite = await store.getInvite(record.invite_code_hash);
      if (!invite || invite.used_at || invite.expires_at < Date.now()) {
        return oauthError("invalid_grant", "invite no longer valid");
      }
      await store.useAuthCode(record.code_hash, Date.now());
      const memberId = crypto.randomUUID();
      // Auto-approve only the owner's first join (room creation flow):
      // an owner invite while the room has no active owner yet.
      // Everyone else waits for the owner's approval before key exchange.
      const autoApprove =
        invite.role === "owner" && !(await store.hasActiveOwner(invite.room_id));
      await store.addMember({
        id: memberId,
        room_id: invite.room_id,
        display_name: record.display_name,
        muse_name: record.muse_name,
        role: invite.role,
        status: autoApprove ? "active" : "pending",
        expected_name: invite.expected_name,
        joined_at: Date.now(),
        left_at: null,
      });
      await store.useInvite(invite.code_hash, memberId, Date.now());
      if (autoApprove) {
        await hooks.onMemberJoined(memberId, invite.room_id, record.display_name);
      }
      return issueTokens(memberId);
    }

    if (grant === "refresh_token") {
      const presented = form.get("refresh_token") ?? "";
      const hash = await sha256Hex(presented);
      const record = await store.getRefreshToken(hash);
      if (!record || record.revoked_at || record.expires_at < Date.now()) {
        return oauthError("invalid_grant", "refresh token invalid or expired");
      }
      const member = await store.getMember(record.member_id);
      if (!member || member.left_at) {
        return oauthError("invalid_grant", "member no longer in room");
      }
      await store.revokeRefreshToken(hash, Date.now()); // rotation
      return issueTokens(record.member_id);
    }

    return oauthError("unsupported_grant_type", `grant_type ${grant} not supported`);
  }

  async function revoke(req: Request): Promise<Response> {
    const form = new URLSearchParams(await req.text());
    const presented = form.get("token") ?? "";
    await store.revokeRefreshToken(await sha256Hex(presented), Date.now());
    return json({});
  }

  return { authorizationServerMetadata, protectedResourceMetadata, register, authorizeGet, authorizePost, token, revoke };
}
