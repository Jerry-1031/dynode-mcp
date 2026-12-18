import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("optional project .env respects existing variables and ignores the launch directory", async t => {
  const root = await mkdtemp(join(tmpdir(), "dynode-env-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "client");
  await mkdir(cwd);
  await mkdir(join(root, "dist"));
  await copyFile(new URL("../dist/env.js", import.meta.url), join(root, "dist/env.mjs"));
  await writeFile(join(cwd, ".env"), "DYNODE_EXECUTABLE=wrong.exe");
  const env = { ...process.env, DYNODE_HTTP_PORT: "9095" };
  delete env.DYNODE_EXECUTABLE;
  function check(expected) {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import "../dist/env.mjs";
      import assert from "node:assert/strict";
      assert.equal(process.env.DYNODE_EXECUTABLE, ${JSON.stringify(expected)});
      assert.equal(process.env.DYNODE_HTTP_PORT, "9095");
    `], { cwd, env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "");
  }
  check(undefined);
  await writeFile(join(root, ".env"), 'DYNODE_EXECUTABLE="D:/我的谱面 #1/DyNode.exe"\nDYNODE_HTTP_PORT=8787');
  check("D:/我的谱面 #1/DyNode.exe");
});
