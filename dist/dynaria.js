import * as z from "zod/v4";
const barPosition = z.number().min(1).max(100_000);
const time = z.number().min(-36_000_000).max(36_000_000);
export const selection = {
    from: barPosition.optional().describe("Inclusive one-based bar position. 17.5 is halfway through bar 17."),
    to: barPosition.optional().describe("Exclusive bar position. Use 25 for the end of bar 24."),
    fromMs: time.optional().describe("Inclusive absolute audio time in ms."),
    toMs: time.optional().describe("Exclusive absolute audio time in ms."),
};
export function validateSelection({ from, to, fromMs, toMs }) {
    if (from !== undefined || to !== undefined) {
        if (from !== undefined && to !== undefined && from < to && fromMs === undefined && toMs === undefined)
            return;
    }
    else if (fromMs !== undefined && toMs !== undefined && fromMs < toMs)
        return;
    throw new Error("Provide exactly one increasing range: from/to in bars or fromMs/toMs in audio milliseconds.");
}
// Mirror dynaria_worker.generation_options. The editor owns audio, Timing,
// face settings, model locations and interpreter paths.
const bias = z.number().min(-1).max(1).optional();
const label = z.string().trim().min(1).max(128).optional();
export const generationOptions = z.strictObject({
    model: z.enum(["auto", "base", "giga"]).default("auto"),
    difficulty: z.number().min(1).max(20).default(14.5).describe("Target rating, independent of the chart difficulty index. Auto uses GIGA from 13.5."),
    enable_midi: z.boolean().default(false).describe("Extract MIDI from this song with Basic Pitch."),
    density: z.number().min(0).max(60).optional(),
    side_density: z.number().min(0).max(4).optional(),
    max_chord: z.number().int().min(1).max(3).optional(),
    max_fingers: z.number().int().min(1).max(10).optional(),
    temperature: z.number().min(0.01).max(5).optional(),
    chord_bias: bias,
    triple_bias: bias,
    hold_boost: z.number().min(0).max(5).optional(),
    chain_scale: z.number().min(0).max(5).optional(),
    cfg_scale: z.number().min(0).max(10).optional(),
    threshold: z.number().min(0).max(1).optional(),
    enable_critic: z.boolean().optional(),
    auto_fold_extreme_bpm: z.boolean().optional().describe("Dynaria v1.2.1+ defaults to folding equivalent BPM outside 70..280 during inference. The original Timing is preserved. Omit for older versions."),
    enable_chain_relief: z.boolean().optional(),
    crash_only: z.boolean().optional(),
    style: label,
    pattern: label,
});
export const jobRequest = z.strictObject({ jobId: z.string().min(1).max(128) });
