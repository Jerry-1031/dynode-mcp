import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { XMLBuilder, XMLParser } from "fast-xml-parser";
import { errorCode, type Editor } from "./editor.js";

const execute = promisify(execFile);
const bundledRenderer = fileURLToPath(new URL("../vendor/DynaChartView/windows-x64-static/DynaChartView.exe", import.meta.url));
const renderer = process.env.DYNACHARTVIEW_EXECUTABLE
  || (process.platform === "win32" && existsSync(bundledRenderer) ? bundledRenderer : "DynaChartView");
const parser = new XMLParser({ parseTagValue: false, isArray: name => name === "CMapNoteAsset" });
const builder = new XMLBuilder({ format: true });

type Asset = { m_id: string; m_type: string; m_time: string; m_subId: string };
type Face = { m_notes?: { CMapNoteAsset: Asset[] } };
type Chart = { m_barPerMin: string; m_timeOffset: string; m_notes?: Face; m_notesLeft?: Face; m_notesRight?: Face };
export type TimeRange = { startMs: number; endMs: number };
export type BarRange = { from: number; to: number };

export function locateRange({ from, to }: BarRange) {
  return { action: "locate", args: { points: [{ at: from }, { at: to }] } };
}

export function locatedRange(data: Record<string, unknown>): TimeRange {
  const [start, end] = data.points as { timeMs: number }[];
  return { startMs: start.timeMs, endMs: end.timeMs };
}

function clipNotes(assets: Asset[], start: number, end: number) {
  const tails = new Map(assets.filter(note => note.m_type === "SUB").map(note => [note.m_id, note]));
  const clipped: Asset[] = [];
  // Snap only floating-point roundoff at the boundary, in exported bar units.
  const relative = (value: string) => {
    const time = Number(value);
    if (Math.abs(time - start) < 1e-8) return 0;
    if (Math.abs(time - end) < 1e-8) return end - start;
    return time - start;
  };
  const span = end - start;
  for (const note of assets) {
    if (note.m_type === "SUB") continue;
    const head = relative(note.m_time);
    const tail = note.m_type === "HOLD" ? tails.get(note.m_subId) : undefined;
    const finish = tail ? relative(tail.m_time) : head;
    if (head >= span || finish < 0 || (head < 0 && finish === 0)) continue;
    clipped.push({ ...note, m_time: Math.max(0, head).toFixed(10) });
    if (tail) clipped.push({ ...tail, m_time: Math.min(finish, span).toFixed(10) });
  }
  return clipped;
}

function barAtTime(timeMs: number, timing: { offsetMs: number; bpm: number }[]) {
  if (!timing.length) throw new Error("The active chart has no Timing points.");
  const points = [...timing].sort((a, b) => a.offsetMs - b.offsetMs);
  let bars = 0;
  for (let index = 0; index < points.length; index++) {
    const current = points[index];
    const next = points[index + 1];
    const segmentEnd = next ? Math.min(timeMs, next.offsetMs) : timeMs;
    if (segmentEnd > current.offsetMs) bars += (segmentEnd - current.offsetMs) * current.bpm / 240_000;
    if (!next || timeMs <= next.offsetMs) break;
  }
  return bars;
}

export async function renderChartPreview(editor: Editor, range: TimeRange | BarRange | undefined, signal: AbortSignal) {
  const temp = await mkdtemp(join(tmpdir(), "dynode-chart-preview-"));
  try {
    const xmlPath = join(temp, "preview.xml");
    const requests = [
      { action: "export", args: { path: xmlPath, format: "dym", overwrite: false, fixErrorMs: 0 } },
      { action: "get", args: {} },
    ];
    const sequence = range && "from" in range ? [...requests, locateRange(range)] : requests;
    const replies = await editor.requestSequence(sequence, signal);
    const chartInfo = replies[1];
    const selected = range && "startMs" in range
      ? range
      : range && "from" in range
        ? locatedRange(replies[2])
        : undefined;
    const document = parser.parse(await readFile(xmlPath, "utf8")) as { CMap?: Chart };
    const chart = document.CMap;
    const barPerMin = Number(chart?.m_barPerMin);
    const offsetBars = Number(chart?.m_timeOffset);
    if (!chart || !(barPerMin > 0) || !Number.isFinite(offsetBars)) {
      throw new Error("The exported chart has invalid Timing.");
    }

    const faces = [chart.m_notes, chart.m_notesLeft, chart.m_notesRight];
    const noteLists = faces.flatMap(face => face?.m_notes?.CMapNoteAsset ? [face.m_notes] : []);
    const timing = chartInfo.timing as { offsetMs: number; bpm: number }[];
    const start = selected ? barAtTime(selected.startMs, timing) : 0;
    const fullEnd = Math.max(1, ...noteLists.flatMap(list => list.CMapNoteAsset.map(note => Number(note.m_time)))) + 1;
    const end = selected ? barAtTime(selected.endMs, timing) : Math.min(fullEnd, 8);
    const span = end - start;
    if (!(span > 0) || span > 32 + 1e-8) {
      throw new Error("Choose a positive chart interval up to 32 base-BPM bars after conversion to audio time.");
    }
    let hasPositiveTime = false;
    for (const list of noteLists) {
      const clipped = clipNotes(list.CMapNoteAsset, start, end);
      hasPositiveTime ||= clipped.some(note => Number(note.m_time) > 0);
      list.CMapNoteAsset = clipped;
    }
    const startMs = selected?.startMs ?? timing[0].offsetMs;
    const endMs = selected?.endMs ?? startMs + span * 60_000 / barPerMin;
    // DynaChartView reads this as seconds, while DyNode's XML stores its offset in bars.
    chart.m_timeOffset = (-startMs / 1000).toFixed(9);
    await writeFile(xmlPath, builder.build(document));

    // DynaChartView v1.3.1 uses 100 bars when every note is at time zero or the chart is empty.
    // Leave room for a Hold tail exactly on an integer boundary, then crop the one page.
    const pageLimit = hasPositiveTime ? Math.floor(span + 1e-8) + 1 : 100;
    const pixelsPerBar = Math.min(hasPositiveTime ? 360 : 64, 2400 / span);
    const speed = pixelsPerBar / 720;
    try {
      await execute(renderer, ["preview.xml", "preview.png", "--scale", "0.25", "--speed", String(speed),
        "--page-limit", String(pageLimit), "--bar-span", "1"], {
        cwd: temp, windowsHide: true, maxBuffer: 2 * 1024 * 1024, timeout: 30_000, signal,
      });
    } catch (error) {
      signal.throwIfAborted();
      if (errorCode(error) === "ENOENT") {
        throw new Error("DynaChartView was not found. Add it to PATH or set DYNACHARTVIEW_EXECUTABLE to its absolute executable path.");
      }
      const details = (error as { stderr?: string }).stderr?.trim().slice(-1000);
      throw new Error(details ? "DynaChartView failed: " + details : "DynaChartView could not render the chart. Check its runtime dependencies.");
    }
    const image = await loadImage(await readFile(join(temp, "preview.png")));
    const pageMargin = 30; // round(149 × (−0.4 − (−1.2)) × 0.25) pixels in DynaChartView
    const height = Math.min(image.height, Math.max(1, Math.round(pixelsPerBar * span)) + 2 * pageMargin);
    const canvas = createCanvas(image.width, height);
    canvas.getContext("2d").drawImage(image, 0, image.height - height, image.width, height, 0, 0, image.width, height);
    return {
      png: canvas.toBuffer("image/png"),
      data: { startMs, endMs, widthPx: image.width, heightPx: height, rangeLimited: !selected && end < fullEnd },
    };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
