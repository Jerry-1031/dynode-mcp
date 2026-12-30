// Load before editor, audio and preview capture their settings at module initialization.
import "./env.js";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { extname } from "node:path";
import * as z from "zod/v4";
import { audioInfo, audioPreview, spectrogram } from "./audio.js";
import { Editor, localFile, outputFile } from "./editor.js";
import { generationOptions, jobRequest, selection, validateSelection } from "./dynaria.js";
import { chartContext } from "./context.js";
import { locateRange, locatedRange, renderChartPreview } from "./preview.js";
const version = "0.1.0";
const path = z.string().min(1).max(4096).describe("Absolute path on the same machine as DyNode.");
const face = z.enum(["front", "left", "right"]);
const noteType = z.enum(["tap", "chain", "hold"]);
const sideType = z.enum(["PAD", "MIXER", "MULTI"]);
const fraction = z.union([
    z.string().regex(/^\d{1,4}\/[1-9]\d{0,3}$/).describe('Fraction of a measure, e.g. "3/8".'),
    z.number().min(0).lt(1).describe("Decimal fraction of a measure."),
]);
const beat = z.strictObject({
    bar: z.number().int().min(1).max(100_000).describe("1-based measure number."),
    fraction: fraction.optional().describe('Progress within that measure. In 4/4, "1/4" is beat 2. Omit for the downbeat.'),
});
const bpm = z.number().min(1).max(3000);
const meter = z.number().int().min(1).max(64).default(4).describe("Beats per measure.");
const offsetMs = z.number().min(-36_000_000).max(36_000_000);
const division = z.number().int().min(1).max(192).describe("Beat subdivisions per beat for the native grid.");
const metadata = z.strictObject({
    title: z.string().trim().min(1).max(256),
    artist: z.string().max(256).default(""),
    charter: z.string().max(256).default(""),
    difficulty: z.number().int().min(0).max(5).default(0).describe("DyNode difficulty index in C/N/H/M/G/T order."),
    sideType: z.tuple([sideType, sideType]).default(["PAD", "PAD"]).describe("Regions of the left and right faces."),
});
const position = z.number().min(-1).max(6).describe("Note center. Prefer 0.5–4.5 within the nominal 0–5 lane. Use 0.1 increments for new layouts.");
const width = z.number().min(0.05).max(10).describe("Full width in DyNode units. Prefer 0.50–6.00 in steps of 0.05. Use twice the front width on a side for the same visual and playable width.");
const id = z.string().min(1).max(128).describe("Note ID returned by add_notes or list_notes. Valid for the current open chart.");
const ids = z.array(id).min(1).max(512);
const all = z.literal("all");
const idsOrAll = z.union([ids, all]);
const note = z.strictObject({
    at: beat,
    face: face.default("front"),
    type: noteType.default("tap"),
    position: position.default(2.5),
    width: width.optional().describe("Full width in DyNode units, 0.05–10.00. Defaults to 1.00 on front and 2.00 on left/right, the same visual and playable width."),
    until: beat.optional().describe("Required for a Hold. Musical position of the tail, at or after the head."),
});
const edit = z.strictObject({
    id,
    at: beat.optional(),
    face: face.optional(),
    position: position.optional(),
    width: width.optional(),
    until: beat.optional().describe("New tail position for a Hold. Moving only at preserves the duration in audio time."),
});
const curve = (name) => z.strictObject({
    name: z.literal(name), ids, type: noteType.optional(), division: division.optional(),
    every: z.number().int().min(1).max(192).default(1).describe("Place a sample at every Nth subdivision."),
});
const command = z.discriminatedUnion("name", [
    z.strictObject({ name: z.literal("width"), ids, width }),
    z.strictObject({ name: z.literal("position"), ids, position }),
    z.strictObject({ name: z.literal("side"), ids, face, keepVisualWidth: z.boolean().optional().describe("Set true to rescale width when moving between front and side faces.") }),
    z.strictObject({ name: z.literal("time"), ids, at: beat }),
    z.strictObject({ name: z.literal("center"), ids }),
    z.strictObject({ name: z.literal("duplicate"), ids, count: z.number().int().min(1).max(32).default(1) }),
    z.strictObject({ name: z.literal("snap"), target: idsOrAll, mode: z.enum(["pre", "post", "nearest"]).default("pre") }),
    z.strictObject({ name: z.literal("deduplicate"), target: idsOrAll }),
    z.strictObject({ name: z.literal("expr"), target: idsOrAll, expression: z.string().trim().min(1).max(1024) }),
    curve("linear"), curve("cosine"), curve("cubic"), curve("catrom"),
    z.strictObject({ name: z.literal("fix") }),
    z.strictObject({ name: z.literal("randomize") }),
    z.strictObject({ name: z.literal("purge") }),
]);
function bar(value) {
    if (!value)
        return undefined;
    let fraction = value.fraction ?? 0;
    if (typeof fraction === "string") {
        const [numerator, denominator] = fraction.split("/").map(Number);
        fraction = numerator / denominator;
    }
    if (fraction >= 1)
        throw new Error("A fraction must be less than 1. Use the next bar for its downbeat.");
    return value.bar + fraction;
}
const previewRange = {
    from: beat.optional().describe("Inclusive start position as a 1-based bar and optional fraction."),
    to: beat.optional().describe("Exclusive end position as a 1-based bar and optional fraction."),
    startMs: z.number().min(0).max(36_000_000).optional().describe("Inclusive start time in the audio."),
    endMs: z.number().positive().max(36_000_000).optional().describe("Exclusive end time in the audio."),
};
function readPreviewRange(range) {
    const { startMs, endMs } = range;
    const from = bar(range.from), to = bar(range.to);
    if (from !== undefined || to !== undefined) {
        if (startMs !== undefined || endMs !== undefined)
            throw new Error("Choose either from/to or startMs/endMs.");
        if (from === undefined || to === undefined || to <= from)
            throw new Error("Provide both from and to, with to later than from.");
        return { from, to };
    }
    if (startMs === undefined && endMs === undefined)
        return undefined;
    if (startMs === undefined || endMs === undefined || endMs <= startMs) {
        throw new Error("Provide both startMs and endMs, with endMs later than startMs.");
    }
    return { startMs, endMs };
}
function unique(values) {
    if (new Set(values).size !== values.length)
        throw new Error("Each note ID may appear only once in a batch.");
    return values;
}
function notePatch(value) {
    const { at, face: side, until, ...properties } = value;
    return { ...properties, at: bar(at), side: side && face.options.indexOf(side), until: bar(until) };
}
function commandRequest(value) {
    const result = { name: value.name, values: [] };
    if ("ids" in value)
        result.ids = unique(value.ids);
    if ("target" in value && value.target !== "all")
        result.ids = unique(value.target);
    switch (value.name) {
        case "width": return { ...result, values: [String(value.width)] };
        case "position": return { ...result, values: [String(value.position)] };
        case "time": return { ...result, at: bar(value.at) };
        case "side": {
            const values = [String(face.options.indexOf(value.face))];
            if (value.keepVisualWidth !== undefined)
                values.push(String(value.keepVisualWidth));
            return { ...result, values };
        }
        case "duplicate": return { ...result, values: [String(value.count)] };
        case "snap": return { ...result, values: [value.mode] };
        case "expr": return { ...result, values: [value.expression] };
        case "linear":
        case "cosine":
        case "cubic":
        case "catrom": {
            const values = [String(-value.every)];
            if (value.division !== undefined)
                values.push(String(value.division));
            if (value.type)
                values.push(value.type);
            return { ...result, values };
        }
        default: return result;
    }
}
function json(data) {
    return { structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }] };
}
function createServer() {
    const editor = new Editor();
    const server = new McpServer({ name: "dynode-mcp-server", version }, {
        instructions: [
            "To work in a user's running editor, ask them to run .mcp start there. Use dynode_list_sessions then dynode_attach with the intended ID. Verify the returned chart before editing. Never guess between windows.",
            "Otherwise use an independent editor: create from audio with dynode_create_chart or open a local .dyn, .xml, or .dy with dynode_open_chart.",
            "Use dynode_dynaria_generate for asynchronous local AI replacement of a range. Poll dynode_dynaria_status until terminal before editing, detaching or saving. Use dynode_replace_range for an explicit note list. Each successful replacement takes one undo.",
            "Use dynode_get_chart for BPM, meter, region types and audio. If BPM is unknown, verify Timing before writing. The default 120 BPM is a starting value.",
            "Use dynode_get_context for local density, chords, crossing Holds and nearby sections. For analysis, check dynode_dynaria_cache_info, then dynode_dynaria_prepare_audio or dynode_dynaria_estimate_timing, poll dynode_dynaria_status, and inspect cached stems and MIDI. Beat phase is not the first measure. Never apply guessed Timing automatically.",
            "With matching osu! reference audio and a .osu file, use dynode_import_osu to load Timing into the active chart.",
            "Write notes with dynode_add_notes. Use a one-based bar and fraction of that measure, e.g. {bar:12,fraction:'3/8'}.",
            "Note position is the center and width is the native full width. For the same visual and playable width, a side face takes twice the front value. A new note defaults to 1.00 on front and 2.00 on either side. DyNode handles conversion to XML's left edge.",
            "Specify both at and until for a Hold. The editor manages its internal tail.",
            "On side faces, choose Tap or Hold for PAD, Chain for MIXER, and any supported note type for MULTI.",
            "Read note IDs with dynode_list_notes before updating or running selection commands. Re-read after opening another chart.",
            "Use dynode_spectrogram for audio cues and dynode_locate to convert them to an at value for note writing. Review notes and explicitly save .dyn for later editing or export XML for play.",
            "Use dynode_preview_chart to view the active chart as a DynaChartView PNG. Select a range with from/to bars or startMs/endMs.",
            "Use dynode_preview_audio to return audio the model can listen to. Without a range it returns the source file. With a range it uses FFmpeg to return a WAV excerpt.",
        ].join(" "),
    });
    server.server.onclose = () => { void editor.close(); };
    const readOnly = { readOnlyHint: true, idempotentHint: true, openWorldHint: false };
    const modifies = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };
    const creates = { ...modifies, destructiveHint: false };
    const outputSchema = z.record(z.string(), z.unknown());
    function tool(name, title, description, inputSchema, annotations, handler) {
        const callback = async (args, ctx) => json(await handler(args, ctx.mcpReq.signal));
        server.registerTool(`dynode_${name}`, { title, description, inputSchema, annotations, outputSchema }, callback);
    }
    tool("list_sessions", "List shared DyNode windows", "List live .mcp start invitations for this Windows user without launching an editor. Match the ID shown by .mcp status. An attached ID absent from the list may be disconnected.", z.strictObject({}), readOnly, () => editor.sessions());
    tool("attach", "Attach to a shared chart", "Claim one window explicitly shared by its user. Returns sessionId and chart. All chart tools target that project until dynode_detach. Opening or creating a different project is blocked.", z.strictObject({
        sessionId: z.string().regex(/^[A-Z0-9]{20}$/),
    }), creates, ({ sessionId }, signal) => editor.attach(sessionId, signal));
    tool("detach", "Disconnect from a shared chart", "Revoke the current attachment and return to independent mode. Leaves the user's window open. Cancels unfinished generation submitted through this attachment.", z.strictObject({}), modifies, () => editor.detach());
    tool("dynaria_generate", "Generate a chart range", "Replace a half-open range using Dynaria in the active chart. Use from/to bars OR fromMs/toMs. Example: {from:17,to:25,options:{difficulty:14.5,model:'giga',enable_midi:true}}. Returns immediately with jobId. Poll status every few seconds. Successful edits are undoable and not explicitly saved.", z.strictObject({
        ...selection,
        confirmTiming: z.boolean().default(false).describe("Only with explicit confirmation for truncated or non-4/4 measures using equivalent four-beat BPM."),
        options: generationOptions.prefault({}),
    }), modifies, (args, signal) => {
        validateSelection(args);
        return editor.request("dynaria_submit", args, signal);
    });
    tool("get_context", "Summarize the chart and nearby bars", "Read metadata and Timing, head counts by face/type, average NPS, peak heads in a rolling second, chords (within 1 ms), crossing Holds and up to 128 per-bar summaries. Use [from,to) numeric bars or [fromMs,toMs) in ms. Omit the range for the entire chart. No Python required.", z.strictObject({
        ...selection, surroundingBars: z.number().int().min(0).max(32).default(4),
    }), readOnly, async ({ surroundingBars, ...range }, signal) => {
        if (Object.values(range).some(value => value !== undefined))
            validateSelection(range);
        return chartContext(await editor.request("context", { ...range, surroundingBars }, signal));
    });
    tool("dynaria_environment", "Check the Dynaria environment", "Check the editor's Python, PyTorch, device, model files and cache write access. May start the local worker. Does not load chart models.", z.strictObject({}), creates, (_, signal) => editor.request("dynaria_query", { kind: "environment" }, signal));
    tool("dynaria_cache_info", "Inspect the song cache", "Check the active audio's four stems, MERT and optional MIDI cache without recomputing them. If featuresReady is false, call dynode_dynaria_prepare_audio.", z.strictObject({}), readOnly, (_, signal) => editor.request("dynaria_query", { kind: "cache" }, signal));
    tool("dynaria_prepare_audio", "Prepare stems, MERT and optional MIDI", "Start a full-song analysis job without changing notes or Timing. Reuses the shared cache. Poll dynode_dynaria_status with jobId and inspect analysis on completion.", z.strictObject({
        enable_midi: z.boolean().default(false).describe("Transcribe other, bass and vocals via Basic Pitch."),
    }), creates, (options, signal) => editor.request("dynaria_analyze", { kind: "prepare", options }, signal));
    tool("dynaria_estimate_timing", "Estimate tempo and beat phase", "Estimate one global BPM for the current audio (at least 4 seconds). Default also prepares stems and MERT if missing and estimates beat phase. Poll dynode_dynaria_status for analysis. Does not change the chart or identify measure one.", z.strictObject({
        bpmOnly: z.boolean().default(false).describe("Skip source separation, MERT and offset estimation."),
    }), creates, (options, signal) => editor.request("dynaria_analyze", { kind: "timing", options }, signal));
    tool("dynaria_get_midi", "Read transcribed MIDI events", "Page through Basic Pitch events starting in [from,to) numeric bars or [fromMs,toMs). Returns absolute startMs/endMs, pitch and amplitude. Run dynode_dynaria_prepare_audio with enable_midi=true first. Events may extend beyond the range.", z.strictObject({
        ...selection, track: z.enum(["all", "other", "bass", "vocals"]).default("all"),
        offset: z.number().int().min(0).max(10000000).default(0), limit: z.number().int().min(1).max(200).default(50),
    }), readOnly, ({ track, offset, limit, ...range }, signal) => {
        validateSelection(range);
        return editor.request("dynaria_query", { kind: "midi", ...range, options: { track, offset, limit } }, signal);
    });
    server.registerTool("dynode_dynaria_preview_stem", {
        title: "Listen to an isolated stem",
        description: "Return a cached drums, bass, vocals or other stem as a 24 kHz stereo WAV excerpt up to 60 seconds. Supply numeric from/to bars or fromMs/toMs. Run dynode_dynaria_prepare_audio first. Requires FFmpeg.",
        inputSchema: z.strictObject({ ...selection, stem: z.enum(["drums", "bass", "vocals", "other"]) }),
        annotations: readOnly, outputSchema,
    }, async ({ stem, ...range }, ctx) => {
        validateSelection(range);
        const signal = ctx.mcpReq.signal;
        const source = await editor.request("dynaria_query", { kind: "stem", ...range, options: { stem } }, signal);
        if (typeof source.path !== "string" || !source.range || source.stem !== stem)
            throw new Error("Invalid stem response.");
        const preview = await audioPreview(source.path, source.range, signal);
        const result = json({ stem, startMs: preview.startMs, endMs: preview.endMs,
            mimeType: preview.mimeType, audioBytes: preview.data.length });
        return { ...result, content: [...result.content, { type: "audio", mimeType: preview.mimeType, data: preview.data.toString("base64") }] };
    });
    tool("dynaria_release", "Release idle Dynaria models", "Stop the idle worker and free model memory. Keeps the song cache. Running jobs must finish or be explicitly cancelled first.", z.strictObject({}), modifies, (_, signal) => editor.request("dynaria_release", {}, signal));
    tool("dynaria_status", "Read generation or analysis progress", "Read the current or most recent job by jobId. Status is running, completed, failed or cancelled. On completion inspect analysis for audio jobs or edit, elapsedSeconds, modelHit and cacheHit for generation.", jobRequest, readOnly, (args, signal) => editor.request("dynaria_status", args, signal));
    tool("dynaria_cancel", "Cancel generation or analysis", "Cancel the specified job if running. A job that already completed keeps its edit. Inspect status before undoing.", jobRequest, modifies, (args, signal) => editor.request("dynaria_cancel", args, signal));
    tool("replace_range", "Replace a range in one edit", "Replace all faces in [from,to) bars or [fromMs,toMs) with nonempty dynaria-dynode-v1 notes. time_ms is absolute audio time. Use dynode_locate for exact boundaries. Cross-boundary Holds are protected. Returns added, removed, protectedHolds and skipped counts. No Dynaria installation required.", z.strictObject({
        ...selection,
        notes: z.array(z.strictObject({
            face, type: z.enum(["NORMAL", "CHAIN", "HOLD"]), pos: position, width,
            time_ms: offsetMs, duration_ms: z.number().min(0).max(36_000_000).default(0),
        })).min(1).max(5000),
    }), modifies, (args, signal) => {
        validateSelection(args);
        for (const note of args.notes) {
            if ((note.type === "HOLD") !== (note.duration_ms > 0))
                throw new Error("Only HOLD requires a positive duration_ms. Use zero for NORMAL and CHAIN.");
        }
        return editor.request("replace_range", args, signal);
    });
    tool("create_chart", "Create chart", "Start a blank project with a first Timing point. Defaults to 120 BPM, 4/4, at 0 ms. Set replaceCurrent when deliberately switching from an open chart.", z.strictObject({
        title: metadata.shape.title, audioPath: path.optional(), bpm: bpm.default(120),
        meter, offsetMs: offsetMs.default(0), replaceCurrent: z.boolean().default(false),
        artist: metadata.shape.artist, charter: metadata.shape.charter, difficulty: metadata.shape.difficulty,
        sideType: metadata.shape.sideType,
    }), modifies, async ({ audioPath, replaceCurrent, bpm, meter, offsetMs, ...metadata }, signal) => editor.request("create", { metadata, audioPath: audioPath && await localFile(audioPath), replaceCurrent, timing: { bpm, meter, offset: offsetMs } }, signal));
    tool("open_chart", "Open chart", "Open a DyNode .dyn project or import a Dynamix/Dynamaker .xml or .dy chart as a project. Supply audioPath to attach a particular local audio file.", z.strictObject({
        path, audioPath: path.optional(), replaceCurrent: z.boolean().default(false),
    }), modifies, async (args, signal) => {
        if (![".dyn", ".xml", ".dy"].includes(extname(args.path).toLowerCase()))
            throw new Error("Expected a .dyn, .xml, or .dy chart.");
        return editor.request("open", { ...args, path: await localFile(args.path), audioPath: args.audioPath && await localFile(args.audioPath) }, signal);
    });
    tool("get_chart", "Read chart", "Read chart metadata, attached audio and duration, beat grid division, and ordered Timing points with their 1-based bar numbers.", z.strictObject({}), readOnly, (_, signal) => editor.request("get", {}, signal));
    tool("set_chart", "Update chart settings", "Change supplied metadata fields, attach local audio, or set beat grid subdivisions.", z.strictObject({
        metadata: z.strictObject({
            title: metadata.shape.title.optional(),
            artist: metadata.shape.artist.unwrap().optional(), charter: metadata.shape.charter.unwrap().optional(),
            difficulty: metadata.shape.difficulty.unwrap().optional(), sideType: metadata.shape.sideType.unwrap().optional(),
        }).optional(), audioPath: path.optional(), division: division.optional(),
    }), modifies, async (args, signal) => editor.request("set", {
        ...args, metadata: args.metadata ?? {}, audioPath: args.audioPath && await localFile(args.audioPath),
    }, signal));
    tool("edit_timing", "Edit a Timing point", "Upsert a BPM and meter at an absolute audio offset, or delete a point. Existing notes keep their audio time; their displayed bar positions may change.", z.strictObject({
        edit: z.discriminatedUnion("op", [
            z.strictObject({ op: z.literal("upsert"), offsetMs, bpm, meter }),
            z.strictObject({ op: z.literal("delete"), offsetMs }),
        ]),
    }), modifies, ({ edit }, signal) => editor.request("timing", edit, signal));
    tool("import_osu", "Import osu! Timing and optional hit objects", "Import uninherited Timing points from a local .osu beatmap into the active chart using DyNode's native importer. By default replace Timing and keep existing notes. Set importHitObjects to append converted front-face notes, including osu!mania holds.", z.strictObject({
        path,
        importHitObjects: z.boolean().default(false).describe("Append the beatmap's converted hit objects to the current chart."),
        replaceTiming: z.boolean().default(true).describe("Replace current Timing. False merges Timing, keeping existing points at duplicate offsets."),
    }), modifies, async (args, signal) => {
        if (extname(args.path).toLowerCase() !== ".osu")
            throw new Error("Expected a local .osu beatmap file.");
        return editor.request("import_osu", { ...args, path: await localFile(args.path) }, signal);
    });
    tool("locate", "Convert audio times and bar positions", "Convert audio milliseconds to one-based bar coordinates, or bar coordinates to audio milliseconds, using the active chart's Timing. Use this to turn spectrogram time cues into note positions.", z.strictObject({
        points: z.array(z.union([z.strictObject({ timeMs: offsetMs }), z.strictObject({ at: beat })])).min(1).max(100),
    }), readOnly, ({ points }, signal) => editor.request("locate", {
        points: points.map(point => "at" in point ? { at: bar(point.at) } : point),
    }, signal));
    tool("list_notes", "Read a range of notes", "Read note IDs, center positions and widths sorted by head time. Optional range [from, to) uses bar positions. Each Hold counts once, with its tail position in until. Pass nextOffset as offset for the next page when present.", z.strictObject({
        from: beat.optional(), to: beat.optional(), face: face.optional(),
        offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(100).default(40),
    }), readOnly, (args, signal) => {
        const from = bar(args.from), to = bar(args.to);
        if (from !== undefined && to !== undefined && from >= to)
            throw new Error("The 'to' position must be after 'from'.");
        return editor.request("list", { from, to, side: args.face && face.options.indexOf(args.face), offset: args.offset, limit: args.limit }, signal);
    });
    tool("add_notes", "Write notes", "Place one or more notes by bar and fraction. Example tap: {at:{bar:12,fraction:'3/8'},face:'left',position:2}. Omitted width defaults to 1.00 on front or 2.00 on a side. A Hold also needs until in bar coordinates. Returns note IDs.", z.strictObject({
        notes: z.array(note).min(1).max(512),
    }), creates, ({ notes }, signal) => {
        const prepared = notes.map(({ type, ...value }) => {
            if ((type === "hold") !== (value.until !== undefined))
                throw new Error("Specify until for every Hold and omit it for Tap and Chain notes.");
            const width = value.width ?? (value.face === "front" ? 1 : 2);
            return { ...notePatch({ ...value, width }), type: noteType.options.indexOf(type) };
        });
        return editor.request("notes", { op: "add", notes: prepared }, signal);
    });
    tool("update_notes", "Update notes", "Update existing notes by ID. Supply only fields to change. Changing face alone retains native width. To rescale it, set width explicitly or use the side command with keepVisualWidth:true.", z.strictObject({
        notes: z.array(edit).min(1).max(512),
    }), modifies, ({ notes }, signal) => {
        unique(notes.map(note => note.id));
        return editor.request("notes", { op: "update", notes: notes.map(({ id, ...value }) => ({ id, ...notePatch(value) })) }, signal);
    });
    tool("delete_notes", "Delete notes", "Remove the specified note IDs. A Hold and its tail are removed together.", z.strictObject({ ids }), modifies, ({ ids }, signal) => editor.request("notes", { op: "delete", notes: unique(ids).map(id => ({ id })) }, signal));
    tool("run_command", "Run a DyNode chart command", "Use native width, position, side, time, snap, duplicate, deduplicate, expr, linear, cosine, cubic, catrom, center, randomize, purge or fix. Curves take same-face anchors and sample on the beat grid. Expr uses native variables such as pos, wid, bar and abar. Randomize, purge and fix affect the entire chart.", z.strictObject({ command }), modifies, ({ command }, signal) => editor.request("command", commandRequest(command), signal));
    tool("history", "Undo or redo", "Undo or redo a recorded edit in DyNode's current undo stack.", z.strictObject({ action: z.enum(["undo", "redo"]) }), modifies, ({ action }, signal) => editor.request(action, {}, signal));
    tool("save_chart", "Save DYN project", "Save a native .dyn project and wait for the editor's write completion. Audio and backgrounds are referenced by path.", z.strictObject({
        path, overwrite: z.boolean().default(false),
    }), modifies, async (args, signal) => editor.request("save", { ...args, path: await outputFile(args.path, ".dyn") }, signal));
    tool("export_chart", "Export XML chart", "Export .xml for Dynamix or Dynamaker-modified. DyNode converts note centers to XML left edges. Set fixErrorMs to group close events when exporting for Dynamix.", z.strictObject({
        path, format: z.enum(["dynamix", "dym"]).default("dynamix"), overwrite: z.boolean().default(false),
        fixErrorMs: z.number().min(0).max(100).default(0),
    }), modifies, async (args, signal) => editor.request("export", { ...args, path: await outputFile(args.path, ".xml") }, signal));
    function attachedAudio(active) {
        if (typeof active !== "string" || !active)
            throw new Error("Attach audio to the chart or pass its absolute audioPath.");
        return active;
    }
    async function audioPath(file, signal) {
        return file ?? attachedAudio((await editor.request("get", {}, signal)).audioPath);
    }
    tool("audio_info", "Read audio properties", "Read the sample rate, channel count, duration and audio codec from FFprobe. With no path, use the current chart's attached audio.", z.strictObject({
        audioPath: path.optional(),
    }), readOnly, async (args, signal) => audioInfo(await audioPath(args.audioPath, signal), signal));
    server.registerTool("dynode_preview_chart", {
        title: "Preview chart as an image",
        description: "Render the active chart, including unsaved edits, as a DynaChartView PNG. Use from/to (bars and optional fractions) or startMs/endMs to select a range up to 32 exported bars. Omit the range to preview up to the first eight exported bars. Requires DynaChartView on PATH or DYNACHARTVIEW_EXECUTABLE.",
        inputSchema: z.strictObject(previewRange),
        annotations: readOnly,
        outputSchema,
    }, async (args, ctx) => {
        const { png, data } = await renderChartPreview(editor, readPreviewRange(args), ctx.mcpReq.signal);
        const result = json(data);
        return { ...result, content: [...result.content, { type: "image", mimeType: "image/png", data: png.toString("base64") }] };
    });
    server.registerTool("dynode_preview_audio", {
        title: "Preview audio for listening",
        description: "Return MCP audio content for an audio-capable client and model. With no range, return the original audio file up to 24 MiB. Select from/to bars or startMs/endMs for a 24 kHz stereo WAV excerpt up to 60 seconds using FFmpeg. Omit audioPath to use the active chart's audio.",
        inputSchema: z.strictObject({ audioPath: path.optional(), ...previewRange }),
        annotations: readOnly,
        outputSchema,
    }, async (args, ctx) => {
        const signal = ctx.mcpReq.signal;
        const { audioPath: file, ...rangeArgs } = args;
        const range = readPreviewRange(rangeArgs);
        let selected = range && "startMs" in range ? range : undefined;
        let source = file;
        if (range && "from" in range) {
            const locate = locateRange(range);
            if (source) {
                selected = locatedRange(await editor.request(locate.action, locate.args, signal));
            }
            else {
                const [located, chart] = await editor.requestSequence([locate, { action: "get", args: {} }], signal);
                selected = locatedRange(located);
                source = attachedAudio(chart.audioPath);
            }
        }
        const preview = await audioPreview(await audioPath(source, signal), selected, signal);
        const data = {
            startMs: preview.startMs,
            endMs: preview.endMs,
            mimeType: preview.mimeType,
            audioBytes: preview.data.length,
            convertedToWav: selected !== undefined,
        };
        const result = json(data);
        return { ...result, content: [...result.content, { type: "audio", mimeType: preview.mimeType, data: preview.data.toString("base64") }] };
    });
    server.registerTool("dynode_spectrogram", {
        title: "View audio spectrogram",
        description: "Render a local audio excerpt and frequency band as a PNG spectrogram. For a close look at 1:00–1:03 below 700 Hz, use startMs:60000, endMs:63000, lowHz:30, highHz:700. The axes show absolute audio seconds and logarithmic frequency. Use transients for attacks or frequency to separate nearby frequencies.",
        inputSchema: z.strictObject({
            audioPath: path.optional(), startMs: z.number().min(0).max(36_000_000).default(0),
            endMs: z.number().positive().max(36_000_000).optional(),
            lowHz: z.number().int().min(10).max(11999).default(30),
            highHz: z.number().int().min(20).max(12000).default(12000),
            resolution: z.enum(["transients", "balanced", "frequency"]).default("balanced"),
        }),
        annotations: readOnly, outputSchema,
    }, async (args, ctx) => {
        const signal = ctx.mcpReq.signal;
        const end = args.endMs ?? args.startMs + 15_000;
        if (end <= args.startMs || end - args.startMs > 60_000)
            throw new Error("Choose a positive interval at most 60 seconds long.");
        const { audioPath: file, ...range } = args;
        const { png, data } = await spectrogram(await audioPath(file, signal), { ...range, endMs: end }, signal);
        const result = json(data);
        return { ...result, content: [...result.content, { type: "image", mimeType: "image/png", data: png.toString("base64") }] };
    });
    return server;
}
if (process.argv.includes("--http")) {
    const { serveHttp } = await import("./http.js");
    serveHttp(createServer);
}
else {
    serveStdio(createServer);
}
