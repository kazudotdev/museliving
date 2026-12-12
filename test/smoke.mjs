// Smoke test: room creation -> invite -> join -> MCP post/fetch/ack,
// plus loop-prevention hop limit. Run: npm test
import { spawn } from "node:child_process";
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
  return { status: r.status, data: await r.json().catch(() => null) };
}

async function mcp(token, method, params) {
  const { data } = await api("/mcp", { token, body: { jsonrpc: "2.0", id: 1, method, params } });
  return data;
}

try {
  await waitHealth();

  // Room creation requires the admin token.
  assert.equal((await api("/rooms", { body: {} })).status, 401);
  const room = await api("/rooms", {
    token: "test-admin",
    body: { name: "サンプル家", owner_name: "Taro", owner_muse_name: "mag" },
  });
  assert.equal(room.status, 201);
  const taroToken = room.data.token;

  // Invite + join.
  const invite = await api("/invites", { token: taroToken, body: {} });
  assert.equal(invite.status, 201);
  const page = await fetch(invite.data.invite_url);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /招待コード/);

  const joined = await api("/join", {
    body: { invite_code: invite.data.invite_code, display_name: "Hanako", muse_name: "HanakoのMuse" },
  });
  assert.equal(joined.status, 201);
  const hanakoToken = joined.data.token;

  // Invite codes are single-use.
  const reuse = await api("/join", {
    body: { invite_code: invite.data.invite_code, display_name: "x", muse_name: "y" },
  });
  assert.equal(reuse.status, 403);

  // MCP: tools/list, post as human, fetch from the other side, ack.
  const tools = await mcp(taroToken, "tools/list");
  assert.deepEqual(
    tools.result.tools.map((t) => t.name).sort(),
    ["room_ack", "room_fetch", "room_members", "room_post"],
  );

  const posted = await mcp(taroToken, "tools/call", {
    name: "room_post",
    arguments: { body: "ciphertext-1", kind: "chat", sender_kind: "human" },
  });
  assert.equal(posted.result.structuredContent.seq, 1);

  const fetched = await mcp(hanakoToken, "tools/call", {
    name: "room_fetch",
    arguments: { after_seq: 0 },
  });
  assert.equal(fetched.result.structuredContent.messages.length, 1);
  assert.equal(fetched.result.structuredContent.messages[0].body, "ciphertext-1");

  const acked = await mcp(hanakoToken, "tools/call", {
    name: "room_ack",
    arguments: { up_to_seq: 1 },
  });
  assert.equal(acked.result.structuredContent.ok, true);

  const members = await mcp(hanakoToken, "tools/call", { name: "room_members", arguments: {} });
  assert.equal(members.result.structuredContent.members.length, 2);

  // Loop prevention: Muse-to-Muse causal chains are capped server-side.
  let parentId = posted.result.structuredContent.id;
  let lastError = null;
  for (let i = 0; i < 12; i++) {
    const token = i % 2 === 0 ? hanakoToken : taroToken;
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

  console.log("smoke test: all passed");
} finally {
  server.kill();
}
