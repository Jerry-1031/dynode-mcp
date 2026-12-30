// The editor captures Timing and notes in a single frame. No raw note arrays
// are returned to the model. Hold tails are already paired by the editor.
type Row = [head: number, tail: number, side: number, type: number];
type Timing = { bar: number; bpm: number; meter: number; offsetMs: number };
type Snapshot = {
  chart: { timing: Timing[] };
  dynaria: { active: boolean; workerWarm: boolean; lastCacheCheck?: Record<string, unknown> };
  range: { startMs: number; endMs: number };
  outerStartMs: number; outerEndMs: number;
  rows: Row[];
};

function round(value: number) { return Math.round(value * 1000) / 1000; }

function summarize(rows: Row[], startMs: number, endMs: number) {
  const faces = [0, 0, 0], types = [0, 0, 0];
  const heads: number[] = [];
  let crossingHolds = 0, peak = 0, left = 0;
  let chords = 0, triples = 0, maxChord = 0, simultaneous = 0, anchor = -Infinity;
  for (const [head, tail, face, type] of rows) {
    if (head >= endMs) break;
    if (type === 2 && tail > startMs && (head < startMs || tail > endMs)) crossingHolds++;
    if (head < startMs) continue;
    heads.push(head);
    faces[face]++;
    types[type]++;
    while (heads[left] <= head - 1000) left++;
    peak = Math.max(peak, heads.length - left);
    // Compare to the first head in the group, avoiding chained near-matches.
    if (head - anchor > 1) {
      anchor = head;
      simultaneous = 0;
    }
    simultaneous++;
    if (simultaneous === 2) chords++;
    if (simultaneous === 3) triples++;
    maxChord = Math.max(maxChord, simultaneous);
  }
  const count = heads.length;
  const durationMs = endMs - startMs;
  return {
    startMs, endMs, durationMs, notes: count,
    averageNps: durationMs > 0 ? round(count * 1000 / durationMs) : 0,
    peakNotesIn1s: peak,
    faces: { front: faces[0], left: faces[1], right: faces[2] },
    types: { tap: types[0], chain: types[1], hold: types[2] },
    chordGroups: chords, tripleOrLargerGroups: triples, maxChord, crossingHolds,
  };
}

function perBar(rows: Row[], timing: Timing[], start: number, end: number) {
  const bars = [];
  let cursor = 0;
  for (let i = 0; i < timing.length; i++) {
    const point = timing[i];
    const stop = Math.min(end, timing[i + 1]?.offsetMs ?? end);
    const duration = point.meter * 60000 / point.bpm;
    if (!Number.isFinite(duration) || duration <= 0 || stop <= start) continue;
    const first = Math.max(0, Math.floor((start - point.offsetMs) / duration));
    for (let j = first; ; j++) {
      const a = Math.max(start, point.offsetMs + j * duration);
      if (a >= stop - 1e-6) break;
      const b = Math.min(stop, point.offsetMs + (j + 1) * duration);
      if (b <= a + 1e-6) continue;
      if (bars.length === 128) return { bars, barsTruncated: true };
      // Prefer exact range endpoints. Snap only computed grid boundaries.
      while (cursor < rows.length && rows[cursor][0] < a - (a === start ? 0 : 1e-6)) cursor++;
      const before = cursor;
      while (cursor < rows.length && rows[cursor][0] < b - (b === end ? 0 : 1e-6)) cursor++;
      const notes = cursor - before;
      bars.push({ bar: point.bar + j, startMs: round(a), endMs: round(b), notes, nps: round(notes * 1000 / (b - a)) });
    }
  }
  return { bars, barsTruncated: false };
}

export function chartContext(data: Record<string, unknown>) {
  const { chart, rows, range, outerStartMs, outerEndMs, dynaria } = data as Snapshot;
  const { startMs, endMs } = range;
  rows.sort((a, b) => a[0] - b[0]);
  return {
    chart, dynaria,
    statistics: summarize(rows, startMs, endMs),
    previous: outerStartMs < startMs ? summarize(rows, outerStartMs, startMs) : null,
    next: outerEndMs > endMs ? summarize(rows, endMs, outerEndMs) : null,
    ...perBar(rows, chart.timing, startMs, endMs),
  };
}
