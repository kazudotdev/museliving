// Smoke test: room creation -> owner invite -> OAuth join (PKCE) ->
// MCP invite -> second member OAuth join -> post/fetch/ack -> refresh ->
// hop limit -> leave. Run: npm test
import { spawn, execFileSync } from "node:child_process";
import { writeFileSync, readFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert";

const port = 18787;
const base = `http://localhost:${port}`;
const dbPath = join(mkdtempSync(join(tmpdir(), "museliving-")), "test.db");

const server = spawn("node", ["src/node.ts"], {
  env: { ...process.env, PORT: String(port), DB_PATH: dbPath, ADMIN_TOKEN: "test-admin", BASE_URL: base },
  stdio: ["ignore", "pipe", "inherit"],
});

async function waitHealth() {
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`${base}/health`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server did not start");
}

async function api(path, { token, method = "POST", body } = {}) {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, data: await r.json().catch(() => null), headers: r.headers };
}

async function mcp(token, method, params) {
  const { data } = await api("/mcp", { token, body: { jsonrpc: "2.0", id: 1, method, params } });
  return data;
}

// Simulate what Muse's OAuth connector flow does: DCR, authorize page
// (human enters invite code + names), token exchange with PKCE.
async function oauthJoin(inviteCode, displayName, museName) {
  const reg = await api("/oauth/register", {
    body: { redirect_uris: ["https://example.com/callback"], client_name: "test" },
  });
  assert.equal(reg.status, 201);
  const clientId = reg.data.client_id;

  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const authUrl =
    `${base}/oauth/authorize?response_type=code&client_id=${clientId}` +
    `&redirect_uri=${encodeURIComponent("https://example.com/callback")}` +
    `&code_challenge=${challenge}&code_challenge_method=S256&state=xyz&scope=room&resource=${encodeURIComponent(base + "/mcp")}`;
  const page = await fetch(authUrl);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /招待コード/);

  const form = new URLSearchParams({
    client_id: clientId,
    redirect_uri: "https://example.com/callback",
    code_challenge: challenge,
    state: "xyz",
    invite_code: inviteCode,
    display_name: displayName,
    muse_name: museName,
  });
  const approved = await fetch(`${base}/oauth/authorize`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form,
    redirect: "manual",
  });
  assert.equal(approved.status, 302);
  const back = new URL(approved.headers.get("location"));
  assert.equal(back.searchParams.get("state"), "xyz");
  const code = back.searchParams.get("code");
  assert.ok(code);

  const tokenRes = await fetch(`${base}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: "https://example.com/callback",
    }),
  });
  assert.equal(tokenRes.status, 200);
  return tokenRes.json();
}

function inviteCodeFromUrl(url) {
  return url.split("/invite/")[1];
}

try {
  await waitHealth();

  // Discovery metadata.
  const meta = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
  assert.equal(meta.registration_endpoint, `${base}/oauth/register`);
  const prm = await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json();
  assert.equal(prm.resource, `${base}/mcp`);

  // Setup package is served.
  const manual = await (await fetch(`${base}/setup/manual.md`)).text();
  assert.match(manual, /セットアップマニュアル/);

  // Unauthenticated MCP gets a resource_metadata challenge.
  const unauth = await api("/mcp", { body: { jsonrpc: "2.0", id: 1, method: "ping" } });
  assert.equal(unauth.status, 401);
  assert.match(unauth.headers.get("www-authenticate"), /resource_metadata/);

  // Room creation requires the admin token and returns an owner invite.
  assert.equal((await api("/rooms", { body: { name: "x" } })).status, 401);
  const room = await api("/rooms", { token: "test-admin", body: { name: "サンプル家" } });
  assert.equal(room.status, 201);
  assert.ok(room.data.owner_invite_url);

  // Invite page shows inviter/room/expiry and the bootstrap prompt.
  const page = await fetch(room.data.owner_invite_url);
  assert.equal(page.status, 200);
  const pageText = await page.text();
  assert.match(pageText, /サンプル家/);
  assert.match(pageText, /setup\/manual\.md/);

  // Owner joins via OAuth.
  const owner = await oauthJoin(inviteCodeFromUrl(room.data.owner_invite_url), "Taro", "mag");
  const taroToken = owner.access_token;

  // Invite codes are single-use.
  await assert.rejects(async () => {
    const reg = await api("/oauth/register", {
      body: { redirect_uris: ["https://example.com/callback"] },
    });
    const form = new URLSearchParams({
      client_id: reg.data.client_id,
      redirect_uri: "https://example.com/callback",
      code_challenge: "x",
      invite_code: inviteCodeFromUrl(room.data.owner_invite_url),
      display_name: "x",
      muse_name: "y",
    });
    const r = await fetch(`${base}/oauth/authorize`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form,
      redirect: "manual",
    });
    assert.equal(r.status, 302); // must not succeed
  });

  // Owner invites the second member through MCP (no curl, no token handling).
  const tools = await mcp(taroToken, "tools/list");
  assert.ok(tools.result.tools.map((t) => t.name).includes("room_invite"));
  const invite = await mcp(taroToken, "tools/call", {
    name: "room_invite",
    arguments: { expected_name: "Hanako" },
  });
  const inviteUrl = invite.result.structuredContent.invite_url;
  const invitePageText = await (await fetch(inviteUrl)).text();
  assert.match(invitePageText, /招待者: <strong>Taro<\/strong>/);

  const hanako = await oauthJoin(`  ${inviteUrl}  `, "Hanako", "HanakoのMuse"); // URL paste + whitespace tolerated
  const hanakoToken = hanako.access_token;

  // New member is pending: room access is denied until owner approval.
  const status0 = await mcp(hanakoToken, "tools/call", { name: "member_status", arguments: {} });
  assert.equal(status0.result.structuredContent.status, "pending");
  const denied = await mcp(hanakoToken, "tools/call", {
    name: "room_fetch",
    arguments: { after_seq: 0 },
  });
  assert.ok(denied.error, "pending member must not read the room");

  // Owner is auto-approved (first join at room creation).
  const ownerStatus = await mcp(taroToken, "tools/call", { name: "member_status", arguments: {} });
  assert.equal(ownerStatus.result.structuredContent.status, "active");

  // Key preparation with the distributed crypto script.
  const work = mkdtempSync(join(tmpdir(), "museliving-keys-"));
  const cryptoPath = join(work, "crypto.mjs");
  writeFileSync(cryptoPath, await (await fetch(`${base}/setup/crypto.mjs`)).text());
  const runCrypto = (...args) =>
    execFileSync("node", [cryptoPath, ...args], { encoding: "utf8" }).trim();
  const hanakoPub = runCrypto("gen-identity", join(work, "hanako-id.json"));
  const reg = await mcp(hanakoToken, "tools/call", {
    name: "key_register",
    arguments: { public_key: hanakoPub },
  });
  assert.ok(reg.result.structuredContent.fingerprint);
  runCrypto("gen-room-key", join(work, "room.json"));

  // Approval list shows expected vs registered name; approve, then deliver key.
  const pending = await mcp(taroToken, "tools/call", { name: "approval_list", arguments: {} });
  assert.equal(pending.result.structuredContent.pending.length, 1);
  assert.equal(pending.result.structuredContent.pending[0].expected_name, "Hanako");
  assert.equal(pending.result.structuredContent.pending[0].name_matches, true);
  const hanakoId = pending.result.structuredContent.pending[0].member_id;
  const approved = await mcp(taroToken, "tools/call", {
    name: "approval_approve",
    arguments: { member_id: hanakoId },
  });
  assert.equal(approved.result.structuredContent.public_key, hanakoPub);
  const wrapped = runCrypto("wrap", join(work, "room.json"), hanakoPub);
  const delivered = await mcp(taroToken, "tools/call", {
    name: "key_deliver",
    arguments: { to_member_id: hanakoId, epoch: 0, wrapped },
  });
  assert.equal(delivered.result.structuredContent.ok, true);

  const status1 = await mcp(hanakoToken, "tools/call", { name: "member_status", arguments: {} });
  assert.equal(status1.result.structuredContent.status, "active");
  const envelopes = await mcp(hanakoToken, "tools/call", { name: "key_fetch", arguments: {} });
  assert.equal(envelopes.result.structuredContent.envelopes.length, 1);
  const env0 = envelopes.result.structuredContent.envelopes[0];
  runCrypto("unwrap", join(work, "hanako-id.json"), env0.wrapped, join(work, "hanako-room.json"));
  await mcp(hanakoToken, "tools/call", { name: "key_ack", arguments: { envelope_id: env0.id } });
  const envelopes2 = await mcp(hanakoToken, "tools/call", { name: "key_fetch", arguments: {} });
  assert.equal(envelopes2.result.structuredContent.envelopes.length, 0);

  // Encrypted round-trip with the distributed room key.
  const cipherBody = runCrypto("encrypt", join(work, "room.json"), "こんにちは、リビング");
  const encPost = await mcp(taroToken, "tools/call", {
    name: "room_post",
    arguments: { body: cipherBody, kind: "chat", sender_kind: "human" },
  });
  const encFetch = await mcp(hanakoToken, "tools/call", {
    name: "room_fetch",
    arguments: { after_seq: encPost.result.structuredContent.seq - 1 },
  });
  const plain = runCrypto(
    "decrypt",
    join(work, "hanako-room.json"),
    encFetch.result.structuredContent.messages[0].body,
  );
  assert.equal(plain, "こんにちは、リビング");

  // Join notifications were posted by the server.
  const fetched0 = await mcp(taroToken, "tools/call", {
    name: "room_fetch",
    arguments: { after_seq: 0 },
  });
  const systems = fetched0.result.structuredContent.messages.filter(
    (m) => m.envelope.system === "member_joined",
  );
  assert.equal(systems.length, 2);

  // Post as human, fetch from the other side, ack, members.
  const posted = await mcp(taroToken, "tools/call", {
    name: "room_post",
    arguments: { body: "ciphertext-1", kind: "chat", sender_kind: "human" },
  });
  const seq = posted.result.structuredContent.seq;
  const fetched = await mcp(hanakoToken, "tools/call", {
    name: "room_fetch",
    arguments: { after_seq: seq - 1 },
  });
  assert.equal(fetched.result.structuredContent.messages[0].body, "ciphertext-1");
  const acked = await mcp(hanakoToken, "tools/call", {
    name: "room_ack",
    arguments: { up_to_seq: seq },
  });
  assert.equal(acked.result.structuredContent.ok, true);
  const members = await mcp(hanakoToken, "tools/call", { name: "room_members", arguments: {} });
  assert.equal(members.result.structuredContent.members.length, 2);
  assert.equal(
    members.result.structuredContent.members.find((m) => m.display_name === "Taro").role,
    "owner",
  );

  // Opinion collection: one sealed response per participant per instruction.
  const memberList = await mcp(taroToken, "tools/call", { name: "room_members", arguments: {} });
  const ids = memberList.result.structuredContent.members.map((m) => m.id);
  const disc = await mcp(taroToken, "tools/call", {
    name: "discussion_start",
    arguments: {
      body: runCrypto("encrypt", join(work, "room.json"), "週末の予定、候補を出して"),
      participant_ids: ids,
      deadline_minutes: 60,
      envelope: { scope: "shared calendar only" },
    },
  });
  const discussionId = disc.result.structuredContent.discussion_id;
  assert.ok(discussionId);

  const resp1 = await mcp(taroToken, "tools/call", {
    name: "discussion_respond",
    arguments: {
      discussion_id: discussionId,
      body: runCrypto("encrypt", join(work, "room.json"), "土曜午前が空いてる"),
      response_type: "answer",
    },
  });
  assert.equal(resp1.result.structuredContent.discussion_status, "open");

  // Sealed: hanako cannot see taro's response before close.
  const sealedFetch = await mcp(hanakoToken, "tools/call", {
    name: "room_fetch",
    arguments: { after_seq: 0, limit: 200 },
  });
  const sealedBodies = sealedFetch.result.structuredContent.messages
    .filter((m) => m.envelope.discussion_role === "response");
  assert.equal(sealedBodies.length, 0, "responses must stay sealed until close");

  // One response only.
  const dup = await mcp(taroToken, "tools/call", {
    name: "discussion_respond",
    arguments: { discussion_id: discussionId, body: "x", response_type: "answer" },
  });
  assert.ok(dup.error, "second response must be rejected");

  const resp2 = await mcp(hanakoToken, "tools/call", {
    name: "discussion_respond",
    arguments: {
      discussion_id: discussionId,
      body: runCrypto("encrypt", join(work, "hanako-room.json"), "日曜午後なら可能"),
      response_type: "answer",
    },
  });
  assert.equal(resp2.result.structuredContent.discussion_status, "closed");

  // After close both responses are readable.
  const openFetch = await mcp(hanakoToken, "tools/call", {
    name: "room_fetch",
    arguments: { after_seq: 0, limit: 200 },
  });
  const revealed = openFetch.result.structuredContent.messages
    .filter((m) => m.envelope.discussion_role === "response");
  assert.equal(revealed.length, 2);
  const status = await mcp(taroToken, "tools/call", {
    name: "discussion_status",
    arguments: { discussion_id: discussionId },
  });
  assert.equal(status.result.structuredContent.status, "closed");
  assert.ok(status.result.structuredContent.participants.every((x) => x.responded));

  // Card renderer: every theme renders the same data deterministically.
  const renderPath = join(work, "render.mjs");
  writeFileSync(renderPath, await (await fetch(`${base}/setup/render.mjs`)).text());
  const cardData = {
    room_name: "サンプル家",
    unread: 3,
    messages: [
      { sender_name: "Taro", sender_kind: "human", is_me: true, text: "日曜の予定、重なりそう" },
      { sender_name: "Hanakoの Muse", sender_kind: "muse", is_other_muse: true, text: "10時は空いてます", note: "根拠：共有カレンダー" },
    ],
    request: { addressee: "マグ", actor: "マグ", approver: "Taro", text: "予定 8:00 → 10:00 へ変更" },
  };
  const cardPath = join(work, "card.json");
  writeFileSync(cardPath, JSON.stringify(cardData));
  for (const theme of ["line", "warm", "mono", "board", "dark"]) {
    const html = execFileSync("node", [renderPath, theme, cardPath], { encoding: "utf8" });
    assert.match(html, /サンプル家/);
    assert.match(html, /宛先：マグ/);
    assert.match(html, /承認する/);
    assert.match(html, /Hanakoの Muse（相手）/);
  }
  assert.throws(() => execFileSync("node", [renderPath, "nope", cardPath], { encoding: "utf8" }));

  // Rich content: image, link card, sandboxed HTML.
  const richData = {
    room_name: "サンプル家",
    messages: [
      { sender_name: "Taro", sender_kind: "human", is_me: true, image_url: "https://example.com/a.jpg", text: "写真" },
      { sender_name: "Hanakoの Muse", sender_kind: "muse", is_other_muse: true,
        link: { url: "https://example.com", title: "記事", description: "概要" },
        html: "<b>表</b><script>alert(1)</script>" },
    ],
  };
  const richPath = join(work, "rich.json");
  writeFileSync(richPath, JSON.stringify(richData));
  const richHtml = execFileSync("node", [renderPath, "line", richPath], { encoding: "utf8" });
  assert.match(richHtml, /<img src="https:\/\/example\.com\/a\.jpg"/);
  assert.match(richHtml, /記事/);
  assert.match(richHtml, /<iframe sandbox=""/);
  assert.doesNotMatch(richHtml, /<script>alert/);

  // Encrypted attachment round-trip through the mailbox.
  const imgPath = join(work, "img.bin");
  writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5]));
  const attCipher = execFileSync("node", [cryptoPath, "encrypt-file", join(work, "room.json"), imgPath], { encoding: "utf8" }).trim();
  const put = await mcp(taroToken, "tools/call", { name: "attachment_put", arguments: { ciphertext: attCipher } });
  const attId = put.result.structuredContent.attachment_id;
  assert.ok(attId);
  const got = await mcp(hanakoToken, "tools/call", { name: "attachment_get", arguments: { attachment_id: attId } });
  assert.equal(got.result.structuredContent.ciphertext, attCipher);
  const attCipherPath = join(work, "att.txt");
  writeFileSync(attCipherPath, got.result.structuredContent.ciphertext);
  const outPath = join(work, "img-out.bin");
  execFileSync("node", [cryptoPath, "decrypt-file", join(work, "hanako-room.json"), attCipherPath, outPath]);
  assert.deepEqual([...readFileSync(outPath)], [0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5]);
  const tooBig = await mcp(taroToken, "tools/call", {
    name: "attachment_put",
    arguments: { ciphertext: "x".repeat(3_000_001) },
  });
  assert.ok(tooBig.error || tooBig.result?.isError);

  // Wake stream (per-user bridge): ping on other's post, not on own.
  const wakeTok = await mcp(hanakoToken, "tools/call", { name: "wake_token_create", arguments: {} });
  const wakeToken = wakeTok.result.structuredContent.wake_token;
  assert.ok(wakeToken);
  const badStream = await fetch(`${base}/wake/stream`, { headers: { authorization: "Bearer nope" } });
  assert.equal(badStream.status, 401);
  const streamRes = await fetch(`${base}/wake/stream`, { headers: { authorization: `Bearer ${wakeToken}` } });
  assert.equal(streamRes.status, 200);
  const reader = streamRes.body.getReader();
  const decoder = new TextDecoder();
  let received = "";
  const readUntil = async (needle, timeoutMs = 3000) => {
    const start = Date.now();
    while (!received.includes(needle)) {
      if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${needle}: ${received}`);
      const { done, value } = await reader.read();
      if (done) break;
      received += decoder.decode(value, { stream: true });
    }
  };
  await readUntil("event: ready");
  await mcp(taroToken, "tools/call", {
    name: "room_post",
    arguments: { body: cipherBody, kind: "chat", sender_kind: "human" },
  });
  await readUntil("event: wake");
  assert.match(received, /"type":"new_message"/);
  assert.doesNotMatch(received, /こんにちは/); // ping carries no body
  await reader.cancel();

  // Bridge script is served and parses.
  const bridgePath = join(work, "bridge.mjs");
  writeFileSync(bridgePath, await (await fetch(`${base}/setup/bridge.mjs`)).text());
  execFileSync("node", ["--check", bridgePath]);

  // Request-box lifecycle: create -> decide (approver only) -> report.
  const membersNow = await mcp(taroToken, "tools/call", { name: "room_members", arguments: {} });
  const taroId = membersNow.result.structuredContent.members.find((m) => m.display_name === "Taro").id;
  const reqCreate = await mcp(hanakoToken, "tools/call", {
    name: "request_create",
    arguments: { actor_id: taroId, approver_id: taroId, expires_in_hours: 24 },
  });
  const requestId = reqCreate.result.structuredContent.request_id;
  assert.equal(reqCreate.result.structuredContent.status, "pending");
  const wrongDecide = await mcp(hanakoToken, "tools/call", {
    name: "request_decide",
    arguments: { request_id: requestId, decision: "approved" },
  });
  assert.ok(wrongDecide.error || wrongDecide.result?.isError);
  const decide = await mcp(taroToken, "tools/call", {
    name: "request_decide",
    arguments: { request_id: requestId, decision: "approved" },
  });
  assert.equal(decide.result.structuredContent.status, "approved");
  const report = await mcp(taroToken, "tools/call", {
    name: "request_report",
    arguments: { request_id: requestId },
  });
  assert.equal(report.result.structuredContent.status, "done");
  const reqList = await mcp(hanakoToken, "tools/call", { name: "request_list", arguments: {} });
  assert.equal(reqList.result.structuredContent.requests[0].status, "done");

  // Read receipts.
  const readStatus = await mcp(taroToken, "tools/call", { name: "room_read_status", arguments: {} });
  assert.ok(Array.isArray(readStatus.result.structuredContent.read_status));

  // Discussion card + request status rendering.
  const discData = {
    room_name: "サンプル家",
    messages: [],
    discussion: {
      topic: "週末の過ごし方",
      status_text: "2人中1人回答・同時公開待ち",
      responses: [
        { sender_name: "Taroの Muse", response_type: "answer", sealed: true },
        { sender_name: "Hanakoの Muse", response_type: "abstain", text: "範囲外のため辞退" },
      ],
    },
    request: { addressee: "マグ", actor: "マグ", approver: "Taro", text: "予定変更", status: "done" },
  };
  const discPath = join(work, "disc.json");
  writeFileSync(discPath, JSON.stringify(discData));
  const discHtml = execFileSync("node", [renderPath, "line", discPath], { encoding: "utf8" });
  assert.match(discHtml, /意見収集：週末の過ごし方/);
  assert.match(discHtml, /封筒の中/);
  assert.match(discHtml, /完了/);
  assert.doesNotMatch(discHtml, /承認する/);

  // Refresh rotation: old refresh token dies, new access token works.
  const refreshed = await fetch(`${base}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: hanako.refresh_token }),
  });
  assert.equal(refreshed.status, 200);
  const hanako2 = await refreshed.json();
  const reuse = await fetch(`${base}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: hanako.refresh_token }),
  });
  assert.equal(reuse.status, 400);

  // Loop prevention: Muse-to-Muse causal chains are capped server-side.
  let parentId = posted.result.structuredContent.id;
  let lastError = null;
  for (let i = 0; i < 12; i++) {
    const token = i % 2 === 0 ? hanako2.access_token : taroToken;
    const r = await mcp(token, "tools/call", {
      name: "room_post",
      arguments: { body: `cipher-${i}`, sender_kind: "muse", parent_id: parentId },
    });
    if (r.error) {
      lastError = r.error;
      break;
    }
    parentId = r.result.structuredContent.id;
  }
  assert.ok(lastError, "hop limit should eventually reject");
  assert.match(lastError.message, /causal chain/);

  // Leave revokes access.
  const left = await mcp(hanako2.access_token, "tools/call", { name: "room_leave", arguments: {} });
  assert.equal(left.result.structuredContent.ok, true);
  const afterLeave = await api("/mcp", {
    token: hanako2.access_token,
    body: { jsonrpc: "2.0", id: 1, method: "ping" },
  });
  assert.equal(afterLeave.status, 401);

  console.log("smoke test: all passed");
} finally {
  server.kill();
}
