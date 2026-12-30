import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { createCanvas, loadImage } from "@napi-rs/canvas";

const temp = await mkdtemp(join(tmpdir(), "dynode-mcp-smoke-"));
const bundledRenderer = fileURLToPath(new URL("../vendor/DynaChartView/windows-x64-static/DynaChartView.exe", import.meta.url));
const hasRenderer = Boolean(process.env.DYNACHARTVIEW_EXECUTABLE)
  || (process.platform === "win32" && existsSync(bundledRenderer));
const audioPath = join(temp, "测试音频.wav");
const projectPath = join(temp, "测试谱面.dyn");
const xmlPath = join(temp, "测试谱面.xml");

// Standard 4-second mono PCM WAV with a 440 Hz tone.
const sampleRate = 16000;
const wave = Buffer.alloc(44 + sampleRate * 8);
wave.write("RIFF", 0);
wave.writeUInt32LE(wave.length - 8, 4);
wave.write("WAVEfmt ", 8);
wave.writeUInt32LE(16, 16);
wave.writeUInt16LE(1, 20);
wave.writeUInt16LE(1, 22);
wave.writeUInt32LE(sampleRate, 24);
wave.writeUInt32LE(sampleRate * 2, 28);
wave.writeUInt16LE(2, 32);
wave.writeUInt16LE(16, 34);
wave.write("data", 36);
wave.writeUInt32LE(wave.length - 44, 40);
for (let i = 0; i < sampleRate * 4; i++) {
  wave.writeInt16LE(Math.round(8000 * Math.sin(2 * Math.PI * 440 * i / sampleRate)), 44 + 2 * i);
}
await writeFile(audioPath, wave);

const client = new Client({ name: "dynode-mcp-smoke", version: "0.1.0" });
const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
let child;
async function startHttp() {
  const token = randomBytes(32).toString("hex");
  child = spawn(process.execPath, [entry, "--http"], {
    env: { ...process.env, DYNODE_HTTP_TOKEN: token, DYNODE_HTTP_HOST: "127.0.0.1", DYNODE_HTTP_PORT: "0" },
    windowsHide: true,
  });
  const [line] = await once(child.stderr, "data", { signal: AbortSignal.timeout(10000) });
  const match = /127\.0\.0\.1:\d+\/mcp/.exec(line.toString());
  assert.ok(match, line.toString());
  child.stderr.pipe(process.stderr);
  const url = new URL(`http://${match[0]}`);
  const headers = { Authorization: `Bearer ${token}` };
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: { ...headers, Origin: "https://example.org" } })).status, 403);
  const connect = () => new StreamableHTTPClientTransport(url, { requestInit: { headers } });
  const first = connect();
  await client.connect(first);
  assert.ok(first.sessionId);
  const other = new Client({ name: "second-client", version: "1" });
  const second = connect();
  try {
    await other.connect(second);
    const id = second.sessionId;
    assert.ok(id && id !== first.sessionId);
    await second.terminateSession();
    assert.equal((await fetch(url, { headers: { ...headers, "Mcp-Session-Id": id } })).status, 404);
  } finally {
    await other.close();
  }
  return first;
}

const stdio = new StdioClientTransport({
  command: process.execPath,
  args: [entry],
  env: Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== undefined)),
  stderr: "inherit",
});

async function call(name, args = {}) {
  const result = await client.callTool({ name: `dynode_${name}`, arguments: args }, { timeout: 60_000 });
  if (result.isError) throw new Error(`${name}: ${result.content.map(block => block.text).join("\n")}`);
  return result;
}
async function run(name, args) {
  return (await call(name, args)).structuredContent;
}

try {
  const http = process.argv.includes("--http") ? await startHttp() : undefined;
  if (!http) await client.connect(stdio);
  const list = await client.listTools();
  assert.equal(list.tools.length, 34);
  for (const name of ["get_context", "dynaria_environment", "dynaria_cache_info", "dynaria_prepare_audio",
    "dynaria_estimate_timing", "dynaria_get_midi", "dynaria_preview_stem", "dynaria_release"])
    assert.ok(list.tools.some(tool => tool.name === "dynode_" + name));
  for (const name of ["list_sessions", "attach", "detach", "dynaria_generate", "dynaria_status", "dynaria_cancel", "replace_range"])
    assert.ok(list.tools.some(tool => tool.name === "dynode_" + name));
  assert.equal((await run("list_sessions")).attached, null);
  await assert.rejects(run("attach", { sessionId: "../untrusted" }));
  await assert.rejects(run("dynaria_generate", { from: 1, toMs: 2000 }));
  await assert.rejects(run("dynaria_generate", { from: 1, to: 3, options: { max_chord: 4 } }));
  await assert.rejects(run("dynaria_generate", { from: 1, to: 3, options: { python: "invalid" } }));
  await assert.rejects(run("replace_range", { from: 1, to: 3, notes: [] }));
  assert.ok(list.tools.every(tool => tool.inputSchema.type === "object"));
  const spectrum = await call("spectrogram", { audioPath, startMs: 750, endMs: 1750 });
  assert.equal(spectrum.structuredContent.startMs, 750);
  assert.equal(spectrum.structuredContent.highHz, 8000);
  const image = spectrum.content.find(block => block.type === "image");
  assert.equal(image.mimeType, "image/png");
  const png = Buffer.from(image.data, "base64");
  const decoded = await loadImage(png);
  const ctx = createCanvas(decoded.width, decoded.height).getContext("2d");
  ctx.drawImage(decoded, 0, 0);
  const { left, top, width, height } = spectrum.structuredContent.plot;
  const column = ctx.getImageData(left + width / 2, top, 1, height).data;
  let brightestRow = 0;
  for (let y = 1; y < height; y++) {
    if (column[y * 4 + 1] > column[brightestRow * 4 + 1]) brightestRow = y;
  }
  const { lowHz, highHz } = spectrum.structuredContent;
  const peak = highHz * (lowHz / highHz) ** ((brightestRow + 0.5) / height);
  assert.ok(Math.abs(peak - 440) <= 12, `Expected a 440 Hz peak, observed ${peak} Hz`);
  await writeFile(join(temp, "spectrogram.png"), png);
  const detail = await call("spectrogram", { audioPath, startMs: 750, endMs: 1750, lowHz: 400, highHz: 480, resolution: "frequency" });
  assert.equal(detail.structuredContent.lowHz, 400);
  assert.equal(detail.structuredContent.highHz, 480);
  assert.equal(detail.structuredContent.endMs, 1750);
  console.log("MCP tool discovery and PNG spectrogram passed.");
  const wholeAudio = await call("preview_audio", { audioPath });
  assert.deepEqual(Buffer.from(wholeAudio.content.find(block => block.type === "audio").data, "base64"), wave);
  const clip = await call("preview_audio", { audioPath, startMs: 3500, endMs: 4500 });
  const sound = clip.content.find(block => block.type === "audio");
  assert.equal(sound.mimeType, "audio/wav");
  const wav = Buffer.from(sound.data, "base64");
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.readUInt32LE(4), wav.length - 8);
  assert.equal(wav.readUInt32LE(40), 48000);
  assert.equal(clip.structuredContent.endMs, 4000);
  await writeFile(join(temp, "audio-preview.wav"), wav);
  await assert.rejects(run("preview_audio", { audioPath, startMs: 100 }), /both startMs and endMs/);
  await assert.rejects(run("preview_audio", { audioPath, startMs: 4000, endMs: 5000 }), /no audio samples/);
  console.log("Original audio and bounded WAV preview passed.");

  if (process.argv.includes("--audio-only")) process.exitCode = 0;
  else {
    const fresh = await run("create_chart", { title: "MCP 测试 & chart", artist: "Fixture", audioPath, bpm: 120 });
    assert.equal(fresh.metadata.title, "MCP 测试 & chart");
    assert.equal(fresh.audioPath, audioPath);
    assert.equal(fresh.timing[0].bpm, 120);
    const tap = { face: "front", type: "NORMAL", pos: 2.5, width: 1, time_ms: 0 };
    await assert.rejects(run("replace_range", { from: 1, to: 2, notes: [{ ...tap, type: "HOLD" }] }));
    await assert.rejects(run("replace_range", { fromMs: 0, toMs: 2000, notes: [tap, { ...tap, time_ms: 2000 }] }));
    assert.equal((await run("list_notes")).total, 0);
    const patch = await run("replace_range", { from: 1, to: 2, notes: [
      tap, { ...tap, type: "HOLD", time_ms: 1000, duration_ms: 1000 },
    ] });
    assert.equal(patch.added, 2);
    const context = await run("get_context", { from: 1, to: 2, surroundingBars: 1 });
    assert.equal(context.statistics.notes, 2);
    assert.equal(context.statistics.types.hold, 1);
    assert.equal(context.statistics.crossingHolds, 0);
    assert.equal(context.statistics.averageNps, 1);
    assert.equal(context.bars[0].notes, 2);
    assert.equal(context.next.notes, 0);
    assert.equal((await run("get_context", { fromMs: 1500, toMs: 2500 })).statistics.crossingHolds, 1);
    assert.ok((await run("history", { action: "undo" })).changed);
    assert.equal((await run("list_notes")).total, 0);
    const edited = await run("set_chart", { metadata: { charter: "MCP" } });
    assert.equal(edited.metadata.artist, "Fixture");
    assert.equal(edited.metadata.charter, "MCP");
    assert.equal((await run("audio_info")).durationMs, 4000);

    const loc = await run("locate", { points: [{ at: { bar: 1, fraction: "3/8" } }, { timeMs: 1500 }] });
    assert.deepEqual(loc.points, [
      { at: { bar: 1, fraction: 0.375 }, timeMs: 750 },
      { at: { bar: 1, fraction: 0.75 }, timeMs: 1500 },
    ]);
    const timing = await run("edit_timing", { edit: { op: "upsert", offsetMs: 2000, bpm: 150, meter: 3 } });
    assert.equal(timing.timing[1].bar, 2);
    const mixed = await run("locate", { points: [{ at: { bar: 2, fraction: "1/2" } }] });
    assert.equal(mixed.points[0].timeMs, 2600);
    await run("edit_timing", { edit: { op: "upsert", offsetMs: 1999.5, bpm: 120, meter: 4 } });
    await run("edit_timing", { edit: { op: "delete", offsetMs: 2000 } });

    const { ids } = await run("add_notes", { notes: [
      { at: { bar: 1 }, position: 1 },
      { at: { bar: 1, fraction: "3/8" }, face: "left", type: "hold", until: { bar: 1, fraction: "3/4" }, position: 3 },
      { at: { bar: 1, fraction: "1/2" }, position: 3 },
      { at: { bar: 1, fraction: "7/8" }, position: 4 },
    ] });
    assert.equal(ids.length, 4);
    const hold = (await run("list_notes", { from: { bar: 1, fraction: "1/4" }, face: "left" })).notes[0];
    assert.equal(hold.id, ids[1]);
    assert.equal(hold.timeMs, 750);
    assert.equal(hold.endMs, 1500);
    assert.equal(hold.until.fraction, 0.75);
    assert.equal(hold.width, 2);
    const page = await run("list_notes", { limit: 2 });
    assert.equal(page.total, 4);
    assert.equal(page.nextOffset, 2);
    assert.equal(page.notes[0].width, 1);
    await assert.rejects(run("update_notes", { notes: [{ id: ids[0], position: 0 }, { id: "missing", position: 0 }] }), /Unknown note ID/);
    assert.equal((await run("list_notes")).notes[0].position, 1);
    await run("update_notes", { notes: [{ id: ids[1], until: { bar: 2 } }] });
    assert.equal((await run("list_notes", { face: "left" })).notes[0].endMs, 2000);
    assert.equal((await run("history", { action: "undo" })).changed, true);
    assert.equal((await run("list_notes", { face: "left" })).notes[0].endMs, 1500);
    assert.equal((await run("history", { action: "redo" })).changed, true);
    assert.equal((await run("list_notes", { face: "left" })).notes[0].endMs, 2000);
    const extra = await run("add_notes", { notes: [
      { at: { bar: 2, fraction: "1/4" }, type: "chain" },
      { at: { bar: 2, fraction: "1/4" }, face: "right" },
    ] });
    assert.equal((await run("list_notes", { face: "right" })).notes[0].width, 2);
    await run("delete_notes", { ids: extra.ids });
    assert.equal((await run("list_notes")).total, 4);
    await run("save_chart", { path: join(temp, "评估谱面.dyn") });
    console.log("Chart creation, Unicode audio path, Timing, batch edits and undo/redo passed.");

    async function command(name, args) {
      return run("run_command", { command: { name, ...args } });
    }
    await command("width", { ids: [ids[0]], width: 1.5 });
    await command("position", { ids: [ids[0]], position: 1.5 });
    await command("side", { ids: [ids[1]], face: "right", keepVisualWidth: false });
    await command("time", { ids: [ids[2]], at: { bar: 1, fraction: "5/8" } });
    await command("center", { ids: [ids[0]] });
    for (const [expression, position] of [
      ["pos = (1.5 + .5) + 1", 3],
      ["pos = (1.5 + .5) - 1", 1],
      ["pos = 2 * (-1) + 3", 1],
      ["pos = 2 * -1 + 3", 1],
      ["pos = 1==!0", 1],
      ["pos = 1&&-1", 1],
      ["pos = !.1", 0],
      ["pos = 1e-1 / 1e-1", 1],
      ["pos = 1e-10 / 1e-10", 1],
      ["x = 2;\n pos =\t sin (0) + x;", 2],
    ]) {
      await command("expr", { target: [ids[0]], expression });
      const { notes: current } = await run("list_notes");
      assert.equal(current.find(note => note.id === ids[0]).position, position, expression);
    }
    const beforeExpressions = await run("list_notes");
    for (const [expression, error] of [
      ["pos = 0; index = 1", /index is readonly/],
      ["pos = 1 / 0", /division by zero/],
      ["pos = 1 % 0", /modulo by zero/],
      ["pos = 1 / (pos - 3)", /division by zero/],
      ["wid = exp(10000)", /finite number/],
      ["pos = 1e308", /note left edge|note right edge/],
      ["pos = sin(0, 2)", /sin expects 1 argument/],
      ["pos = clamp(3, 0)", /clamp expects 3 argument/],
      ["pos = typo + 1", /typo was not defined/],
      ["pos = 1e-", /expected exponent digits/],
      [" ; ; ", /Expression cannot be empty/],
    ]) {
      await assert.rejects(command("expr", { target: "all", expression }), error, expression);
      assert.deepEqual(await run("list_notes"), beforeExpressions, expression);
    }
    console.log("Expression precedence, numeric syntax, validation and atomic edits passed.");
    await command("snap", { target: [ids[0]], mode: "nearest" });
    let notes = (await run("list_notes")).notes;
    assert.equal(notes.find(note => note.id === ids[0]).position, 2);
    assert.equal(notes.find(note => note.id === ids[0]).width, 1.5);
    assert.equal(notes.find(note => note.id === ids[1]).face, "right");
    assert.equal(notes.find(note => note.id === ids[2]).timeMs, 1250);
    for (const name of ["linear", "cosine", "cubic", "catrom"]) {
      const result = await command(name, { ids: [ids[0], ids[2], ids[3]], division: 2 });
      assert.ok(result.noteCountDelta > 0, name);
    }
    await command("duplicate", { ids: [ids[0]], count: 2 });
    await command("deduplicate", { target: "all" });
    await command("fix", {});
    notes = (await run("list_notes", { limit: 100 })).notes;
    assert.ok(notes.length > 4);
    console.log("Selection commands and all four native curves passed.");

    await assert.rejects(run("open_chart", { path: xmlPath }), /File does not exist/);
    await run("save_chart", { path: projectPath });
    assert.ok((await readFile(projectPath)).length > 16);
    await assert.rejects(run("save_chart", { path: projectPath }), /set overwrite/);
    await run("export_chart", { path: xmlPath, format: "dym" });
    assert.match(await readFile(xmlPath, "utf8"), /<CMap[ >]/);
    await command("randomize", {});
    assert.notDeepEqual((await run("list_notes", { limit: 100 })).notes, notes);
    await command("purge", {});
    assert.equal((await run("list_notes")).total, 0);
    await run("open_chart", { path: projectPath, replaceCurrent: true });
    const reopened = await run("list_notes", { limit: 100 });
    assert.equal(reopened.total, notes.length);
    assert.equal((await run("get_chart")).metadata.charter, "MCP");
    await run("open_chart", { path: xmlPath, audioPath, replaceCurrent: true });
    assert.equal((await run("list_notes")).total, notes.length);
    console.log("Save completion, overwrite protection, whole-chart commands, DYN reopen and XML reimport passed.");

    await run("create_chart", { title: "Center coordinates", replaceCurrent: true });
    const at = { bar: 4, fraction: "3/8" };
    await run("add_notes", { notes: [{ at, until: at, type: "hold", position: 5.25, width: 6.5 }] });
    const geometryPath = join(temp, "坐标往返.xml");
    await run("export_chart", { path: geometryPath });
    const xml = await readFile(geometryPath, "utf8");
    assert.equal([...xml.matchAll(/<m_position>([^<]+)<\/m_position>/g)].map(m => Number(m[1])).join(","), "2,2");
    assert.equal([...xml.matchAll(/<m_type>([^<]+)<\/m_type>/g)].map(m => m[1]).sort().join(","), "HOLD,SUB");
    await run("open_chart", { path: geometryPath, replaceCurrent: true });
    const geom = (await run("list_notes")).notes[0];
    assert.equal(geom.position, 5.25);
    assert.equal(geom.width, 6.5);
    assert.equal(geom.timeMs, geom.endMs);
    console.log("Center-to-XML-left-edge conversion and zero-duration Hold round trip passed.");

    await run("create_chart", { title: "osu! reference", audioPath, replaceCurrent: true });
    await run("add_notes", { notes: [{ at: { bar: 1, fraction: "1/4" }, face: "left", position: -1, width: 0.05 }] });
    await assert.rejects(run("update_notes", { notes: [{ id: "missing", position: 6.01 }] }), /6/);
    await assert.rejects(run("add_notes", { notes: [{ at: { bar: 1 }, width: 10.01 }] }), /10/);
    const osuPath = join(temp, "参考.osu");
    await writeFile(osuPath, [
      "osu file format v14", "", "[General]", "Mode: 3", "", "[TimingPoints]",
      "100,500,4,2,0,70,1,0", "500,-50,4,2,0,70,0,0", "2100,400,3,2,0,70,1,0",
      "", "[HitObjects]", "64,192,600,1,0,0:0:0:0:", "448,192,2500,128,0,2900:0:0:0:0:",
    ].join("\n"));
    const imported = await run("import_osu", { path: osuPath });
    assert.deepEqual(imported.timing, [
      { offsetMs: 100, bpm: 120, meter: 4, bar: 1 },
      { offsetMs: 2100, bpm: 150, meter: 3, bar: 2 },
    ]);
    assert.equal(imported.importedNotes, 0);
    assert.equal(imported.audioPath, audioPath);
    const afterTiming = await run("list_notes");
    assert.equal(afterTiming.total, 1);
    assert.equal(afterTiming.notes[0].timeMs, 500);
    assert.equal(afterTiming.notes[0].position, -1);
    assert.equal(afterTiming.notes[0].width, 0.05);

    const withObjects = await run("import_osu", { path: osuPath, importHitObjects: true, replaceTiming: false });
    assert.equal(withObjects.importedNotes, 2);
    assert.deepEqual(withObjects.timing, imported.timing);
    const front = (await run("list_notes", { face: "front" })).notes;
    assert.deepEqual(front.map(({ type, position, timeMs }) => ({ type, position, timeMs })), [
      { type: "tap", position: 0.625, timeMs: 600 },
      { type: "hold", position: 4.375, timeMs: 2500 },
    ]);
    assert.equal(front[1].endMs, 2900);
    const inheritedOnly = join(temp, "仅继承点.osu");
    await writeFile(inheritedOnly, "osu file format v14\n\n[TimingPoints]\n500,-50,4,2,0,70,0,0\n");
    await assert.rejects(run("import_osu", { path: inheritedOnly }), /uninherited Timing/);
    assert.deepEqual((await run("get_chart")).timing, imported.timing);
    console.log("osu! Timing replacement, merging, inherited points and osu!mania object conversion passed.");

    await run("create_chart", { title: "Preview & Timing", audioPath, bpm: 120, offsetMs: 100, replaceCurrent: true });
    await run("edit_timing", { edit: { op: "upsert", offsetMs: 2100, bpm: 150, meter: 3 } });
    const range = { from: { bar: 2 }, to: { bar: 2, fraction: "1/2" } };
    const byBar = await call("preview_audio", range);
    const byTime = await call("preview_audio", { audioPath, startMs: 2100, endMs: 2700 });
    assert.deepEqual(byBar, byTime);
    if (hasRenderer) {
      const empty = await call("preview_chart", range);
      await run("add_notes", { notes: [
        { at: { bar: 1, fraction: "3/4" }, until: { bar: 3 }, face: "left", type: "hold", position: 2.5 },
        { at: { bar: 2, fraction: "1/4" }, face: "right", type: "tap", position: 2.5 },
        { at: { bar: 2, fraction: "1/2" }, type: "chain", position: 2.5 },
      ] });
      const current = await run("list_notes");
      const chartImage = await call("preview_chart", range);
      const timeImage = await call("preview_chart", { startMs: 2100, endMs: 2700 });
      assert.deepEqual(chartImage, timeImage);
      assert.deepEqual(await run("list_notes"), current);
      const preview = chartImage.content.find(block => block.type === "image");
      assert.equal(preview.mimeType, "image/png");
      const png = Buffer.from(preview.data, "base64");
      const rendered = await loadImage(png);
      assert.equal(rendered.height, chartImage.structuredContent.heightPx);
      assert.ok(rendered.width < 1200 && rendered.height < 500);
      assert.notEqual(empty.content.find(block => block.type === "image").data, preview.data);
      const imageCanvas = createCanvas(rendered.width, rendered.height).getContext("2d");
      imageCanvas.drawImage(rendered, 0, 0);
      const pixels = imageCanvas.getImageData(0, 0, rendered.width, rendered.height).data;
      let cyan = 0, red = 0, yellow = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        const [r, g, b] = [pixels[i], pixels[i + 1], pixels[i + 2]];
        if (r < 100 && g > 200 && b > 200) cyan++;
        if (r > 200 && g < 100 && b < 100) red++;
        if (r > 150 && g > 150 && b < 160) yellow++;
      }
      assert.ok(cyan > 0 && yellow > 0 && red === 0, `Unexpected rendered colors ${{cyan, red, yellow}}`);
      await writeFile(join(temp, "chart-preview.png"), png);
      console.log("DynaChartView PNG preview, Timing alignment, crossing Hold and exclusive end passed.");
    }
  }
  await http?.terminateSession();
} finally {
  try {
    await client.close();
  } finally {
    child?.kill();
  }
  console.log(`Smoke test files: ${temp}`);
}
