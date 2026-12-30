import assert from "node:assert/strict";
import { test } from "node:test";
import { chartContext } from "../dist/context.js";

function fixture(values = {}) {
  return chartContext({
    chart: { timing: [{ bar: 1, offsetMs: 0, bpm: 120, meter: 4 },
      { bar: 2, offsetMs: 1500, bpm: 120, meter: 3 }] },
    range: { startMs: 1000, endMs: 3000 },
    outerStartMs: 0, outerEndMs: 4500, rows: [], dynaria: { active: false, workerWarm: false },
    ...values,
  });
}

test("head counts, protected holds, chord groups and rolling peaks respect exact boundaries", () => {
  const result = fixture({ rows: [
    [0, 1000, 1, 2], [100, 1250, 1, 2], [1000, 1000, 0, 0],
    [1000.5, 1000.5, 2, 1], [1001, 1001, 0, 0], [1001.5, 1001.5, 0, 0],
    [1500, 3000, 1, 2], [2000, 3150, 2, 2], [3000, 3000, 0, 0],
  ] });
  assert.equal(result.previous.notes, 2);
  assert.equal(result.next.notes, 1);
  assert.deepEqual(result.statistics, {
    startMs: 1000, endMs: 3000, durationMs: 2000, notes: 6,
    averageNps: 3, peakNotesIn1s: 5, faces: { front: 3, left: 1, right: 2 },
    types: { tap: 3, chain: 1, hold: 2 }, chordGroups: 1, tripleOrLargerGroups: 1,
    maxChord: 3, crossingHolds: 2,
  });
  assert.deepEqual(result.bars, [
    { bar: 1, startMs: 1000, endMs: 1500, notes: 4, nps: 8 },
    { bar: 2, startMs: 1500, endMs: 3000, notes: 2, nps: 1.333 },
  ]);
});

test("no Timing, empty ranges and truncated per-bar reports remain bounded", () => {
  const empty = fixture({ range: { startMs: 0, endMs: 0 }, chart: { timing: [] } });
  assert.equal(empty.statistics.averageNps, 0);
  assert.equal(empty.bars.length, 0);
  const long = fixture({ range: { startMs: 0, endMs: 500000 }, rows: [[499999, 499999, 0, 0]] });
  assert.equal(long.bars.length, 128);
  assert.equal(long.barsTruncated, true);
  assert.equal(long.statistics.notes, 1);
});
