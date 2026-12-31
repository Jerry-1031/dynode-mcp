// Run against a local build with Dynaria and a chart with absolute audio paths.
// Only a scratch copy is opened. No save or export is requested.
import assert from "node:assert/strict";
import { copyFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const [, , chart, start = "17", end = "25"] = process.argv;
assert.ok(chart, "Pass a .dyn chart followed by optional start and end bars");
const from = Number(start), to = Number(end);
const scratch = await mkdtemp(join(tmpdir(), "dynode-dynaria-"));
const path = join(scratch, "scratch.dyn");
await copyFile(chart, path);
const client = new Client({ name: "dynode-dynaria-smoke", version: "1" });
const server = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const run = async (name, args = {}) => {
  const result = await client.callTool({ name: "dynode_" + name, arguments: args });
  if (result.isError) throw new Error(result.content.map(b => b.text).join("\n"));
  return result.structuredContent;
};
const selected = async () => {
  let offset = 0;
  const notes = [];
  do {
    const page = await run("list_notes", { from: { bar: from }, to: { bar: to }, limit: 100, offset });
    notes.push(...page.notes);
    offset = page.nextOffset;
  } while (offset != null);
  return notes.sort((a, b) => a.id.localeCompare(b.id));
};
async function wait(jobId) {
  const deadline = Date.now() + 300000;
  let last;
  while (Date.now() < deadline) {
    const job = await run("dynaria_status", { jobId });
    if (job.status !== "running") {
      assert.equal(job.status, "completed", job.error);
      if (job.kind !== "generate") {
        assert.ok(job.analysis);
        console.log(job.kind, job.analysis);
        return job;
      }
      assert.ok(job.edit.added > 0);
      console.log(job.status, job.edit, job.elapsedSeconds, { cache: job.cacheHit, model: job.modelHit });
      return job;
    }
    if (last !== job.progress) console.log(job.progress, job.message);
    last = job.progress;
    await delay(500);
  }
  await run("dynaria_cancel", { jobId });
  throw new Error("Generation timed out");
}

try {
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [server], env: process.env }));
  const opened = await run("open_chart", { path });
  assert.ok(opened.audioPath && opened.timing.length);
  const original = await selected();
  const context = await run("get_context", { from, to });
  console.log("Context", context.statistics);
  assert.equal(context.statistics.notes, original.length);
  assert.ok(context.statistics.crossingHolds >= 0);
  const env = await run("dynaria_environment");
  console.log("Environment", env);
  assert.ok(env.cacheWritable);
  const before = await run("dynaria_cache_info");
  console.log("Initial cache", before);
  assert.deepEqual((await run("get_context", { from, to })).dynaria.lastCacheCheck, before);
  if (!before.midiReady) await assert.rejects(run("dynaria_get_midi", { from, to }), /prepare_audio/);
  const probe = await run("dynaria_estimate_timing", { bpmOnly: true });
  await assert.rejects(run("dynaria_release"), /current Dynaria job/);
  assert.equal((await run("dynaria_cancel", { jobId: probe.jobId })).status, "cancelled");
  const pending = await run("dynaria_prepare_audio", { enable_midi: true });
  const prepared = await wait(pending.jobId);
  assert.equal(prepared.analysis.cacheHit, before.featuresReady);
  const ready = await run("dynaria_cache_info");
  assert.ok(ready.featuresReady && ready.midiReady && ready.stems.length === 4);
  assert.equal((await run("dynaria_status", { jobId: pending.jobId })).status, "completed");
  for (const stem of ready.stems) {
    const result = await client.callTool({ name: "dynode_dynaria_preview_stem",
      arguments: { stem, from, to: Math.min(to, from + 1) } });
    assert.ok(!result.isError, result.content[0].text);
    const block = result.content.find(b => b.type === "audio");
    assert.equal(block.mimeType, "audio/wav");
    const wav = Buffer.from(block.data, "base64");
    assert.equal(wav.toString("ascii", 0, 4), "RIFF");
    assert.equal(wav.readUInt32LE(40), wav.length - 44);
    console.log("Stem", stem, wav.length);
  }
  const midi = await run("dynaria_get_midi", { from, to, limit: 5 });
  assert.ok(midi.events.every(e => e.startMs >= context.statistics.startMs && e.startMs < context.statistics.endMs
    && e.endMs > e.startMs && e.pitch >= 0 && e.pitch <= 127));
  if (midi.nextOffset != null) {
    const next = await run("dynaria_get_midi", { fromMs: context.statistics.startMs,
      toMs: context.statistics.endMs, offset: midi.nextOffset, limit: 5 });
    assert.equal(next.total, midi.total);
    assert.ok(next.events[0].startMs >= midi.events.at(-1).startMs);
  }
  console.log("MIDI events", midi.total);
  const estimate = await wait((await run("dynaria_estimate_timing")).jobId);
  assert.ok(estimate.analysis.bpm > 0 && Number.isFinite(estimate.analysis.phaseMs));
  assert.equal(estimate.analysis.applied, false);
  if (opened.timing[0].bpm >= 30 && opened.timing[0].bpm <= 500)
    assert.equal(estimate.analysis.projectGrid.bpm, opened.timing[0].bpm);
  assert.deepEqual((await run("get_chart")).timing, opened.timing);
  assert.deepEqual(await selected(), original);
  assert.ok((await run("dynaria_release")).released);
  console.log("PASS analysis, four previews, MIDI, unchanged Timing and notes.");
  const options = { difficulty: 14.5, model: "giga", enable_midi: true, triple_bias: -0.1 };
  if (env.supportsBpmFold) options.auto_fold_extreme_bpm = true;
  const job = await run("dynaria_generate", { from, to, options });
  const { startMs: fromMs, endMs: toMs } = job.range;
  await assert.rejects(run("dynaria_status", { jobId: "wrong" }), /Unknown Dynaria job/);
  await assert.rejects(run("dynaria_generate", { from, to }), /current Dynaria job/);
  assert.equal((await run("dynaria_cancel", { jobId: job.jobId })).status, "cancelled");
  assert.deepEqual(await selected(), original);
  const undo = async () => {
    assert.ok((await run("history", { action: "undo" })).changed);
    assert.deepEqual(await selected(), original);
  };
  for (const range of [{ from, to }, { fromMs, toMs }]) {
    const result = await wait((await run("dynaria_generate", { ...range, options })).jobId);
    if ("fromMs" in range) assert.ok(result.modelHit && result.cacheHit);
    const generated = await selected();
    assert.ok(generated.length);
    assert.ok((await run("preview_chart", { from: { bar: from }, to: { bar: to } })).heightPx > 0);
    await undo();
  }
  const tap = { face: "front", type: "NORMAL", pos: 2.5, width: 1, time_ms: (fromMs + toMs) / 2 };
  await assert.rejects(run("replace_range", { from, to, notes: [tap, { ...tap, time_ms: toMs }] }));
  assert.deepEqual(await selected(), original);
  const patch = await run("replace_range", { fromMs, toMs, notes: [tap] });
  assert.equal(patch.added, 1);
  await undo();
  console.log("PASS cancellation, two range modes, regenerated preview, replacement and undo.", scratch);
} finally {
  await client.close();
}
