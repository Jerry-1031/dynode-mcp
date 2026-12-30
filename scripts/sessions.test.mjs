import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

test("only live invitations are listed, claims are exclusive and revoked sessions stay disconnected", async t => {
  const root = await mkdtemp(join(tmpdir(), "dynode-session-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  process.env.LOCALAPPDATA = root;
  process.env.DYNODE_EXECUTABLE = join(root, "must-never-launch.exe");
  const { Editor } = await import("../dist/editor.js");
  const sessionId = "A".repeat(20);
  const invite = async id => {
    const dir = join(root, "DyNode-MCP", id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "alive"), "1");
    await writeFile(join(dir, "session.json"), JSON.stringify({ protocol: 1, sessionId: id, title: "Live" }));
    return dir;
  };
  const dir = await invite(sessionId);
  const stale = await invite("B".repeat(20));
  await utimes(join(stale, "alive"), 0, 0);
  await invite("invalid");
  const user = new Editor(), other = new Editor();
  const signal = AbortSignal.timeout(5000);
  assert.deepEqual((await user.sessions()).sessions, [{ sessionId, title: "Live", busy: false }]);
  await assert.rejects(user.attach("../escape", signal), /unavailable/);
  const pending = user.attach(sessionId, signal);
  let packet;
  while (!packet) {
    signal.throwIfAborted();
    const raw = await readFile(join(dir, "request.json"), "utf8").catch(() => null);
    if (raw) packet = JSON.parse(raw);
    else await delay(10);
  }
  assert.equal(packet.action, "attach");
  assert.equal(packet.sessionId, sessionId);
  assert.equal(packet.client, await readFile(join(dir, "owner"), "utf8"));
  await assert.rejects(other.attach(sessionId, signal), /claimed/);
  await rm(join(dir, "request.json"));
  await writeFile(join(dir, "response-" + packet.id + ".json"), JSON.stringify({ ok: true, data: { sessionId } }));
  assert.deepEqual(await pending, { sessionId });
  assert.equal((await user.sessions()).attached, sessionId);
  await rm(join(dir, "alive"));
  await assert.rejects(user.request("get", {}), /disconnected/);
  assert.equal((await user.detach()).detached, sessionId);
  assert.equal(await readFile(join(dir, "ended"), "utf8"), "1");
  assert.deepEqual(await user.sessions(), { attached: null, sessions: [] });
  await user.close();
  await other.close();
});
