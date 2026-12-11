import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import { errorCode, localFile } from "./editor.js";
import { renderSpectrum } from "./spectrum.js";
const execute = promisify(execFile);
const ffmpeg = process.env.DYNODE_FFMPEG || "ffmpeg";
const ffprobe = process.env.DYNODE_FFPROBE || "ffprobe";
async function run(program, args, signal) {
    try {
        return (await execute(program, args, {
            encoding: "buffer", windowsHide: true, maxBuffer: 8 * 1024 * 1024,
            timeout: 30_000, signal,
        })).stdout;
    }
    catch (error) {
        if (signal?.aborted)
            signal.throwIfAborted();
        if (errorCode(error) === "ENOENT") {
            const name = program === ffprobe ? "ffprobe" : "ffmpeg";
            throw new Error(`Install ${name} or set DYNODE_${name.toUpperCase()} to its executable path.`);
        }
        const details = error.stderr?.toString().trim().slice(-1000);
        throw new Error(details ? `Audio analysis failed: ${details}` : "Audio analysis failed or timed out. Try a shorter excerpt.");
    }
}
export async function audioInfo(file, signal) {
    const path = await localFile(file);
    const output = await run(ffprobe, [
        "-v", "error", "-protocol_whitelist", "file", "-select_streams", "a:0",
        "-show_entries", "stream=sample_rate,channels,duration,codec_name:format=duration",
        "-of", "json", "-i", path,
    ], signal);
    const data = JSON.parse(output.toString());
    const stream = data.streams?.[0];
    if (!stream)
        throw new Error("The file has no audio stream.");
    const duration = Number(stream.duration ?? data.format?.duration);
    return {
        path, durationMs: Number.isFinite(duration) && duration > 0 ? duration * 1000 : null,
        sampleRateHz: Number(stream.sample_rate), channels: Number(stream.channels), codec: stream.codec_name,
    };
}
export async function audioPreview(file, range, signal) {
    const path = await localFile(file);
    if (!range) {
        const mimeTypeByExtension = {
            ".aac": "audio/aac", ".flac": "audio/flac", ".m4a": "audio/mp4",
            ".mp3": "audio/mpeg", ".ogg": "audio/ogg", ".opus": "audio/ogg",
            ".wav": "audio/wav",
        };
        const mimeType = mimeTypeByExtension[extname(path).toLowerCase()];
        if (!mimeType)
            throw new Error("For full-track playback, use WAV, MP3, AAC, M4A, OGG, Opus, or FLAC audio.");
        const fileInfo = await stat(path);
        if (fileInfo.size > 24 * 1024 * 1024)
            throw new Error("The full audio file exceeds 24 MiB. Request a shorter range to return a WAV excerpt.");
        const data = await readFile(path, { signal });
        if (!data.length)
            throw new Error("The source audio file is empty.");
        return { data, mimeType, startMs: 0, endMs: null };
    }
    const startMs = Math.max(0, range.startMs);
    const durationMs = range.endMs - startMs;
    if (durationMs <= 0 || durationMs > 60_000)
        throw new Error("Choose a positive audio interval at most 60 seconds long.");
    const sampleRate = 24_000;
    const channels = 2;
    const blockAlign = channels * 2;
    const byteRate = sampleRate * blockAlign;
    const pcm = await run(ffmpeg, [
        "-hide_banner", "-v", "error", "-nostdin", "-protocol_whitelist", "file",
        "-ss", (startMs / 1000).toFixed(9), "-i", path, "-t", (durationMs / 1000).toFixed(9),
        "-map", "0:a:0", "-vn", "-ac", String(channels), "-ar", String(sampleRate), "-c:a", "pcm_s16le", "-f", "s16le", "pipe:1",
    ], signal);
    if (!pcm.length)
        throw new Error("The selected interval contains no audio samples.");
    // A WAV sent through a pipe needs explicit chunk sizes for clients to decode it.
    const header = Buffer.alloc(44);
    header.write("RIFF", 0);
    header.writeUInt32LE(pcm.length + 36, 4);
    header.write("WAVEfmt ", 8);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(channels, 22);
    header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(byteRate, 28);
    header.writeUInt16LE(blockAlign, 32);
    header.writeUInt16LE(16, 34);
    header.write("data", 36);
    header.writeUInt32LE(pcm.length, 40);
    return { data: Buffer.concat([header, pcm]), mimeType: "audio/wav", startMs, endMs: startMs + pcm.length * 1000 / byteRate };
}
export const spectrumResolution = { transients: 1024, balanced: 2048, frequency: 8192 };
export async function spectrogram(file, { startMs, endMs, lowHz, highHz, resolution, }, signal) {
    const info = await audioInfo(file, signal);
    const duration = (info.durationMs === null ? endMs : Math.min(endMs, info.durationMs)) - startMs;
    if (duration < 100)
        throw new Error("Choose at least 100 ms of audio within the file.");
    const limit = Math.min(highHz, Math.floor(info.sampleRateHz / 2), 12000);
    if (limit <= lowHz)
        throw new Error(`Choose lowHz below ${limit} Hz, the maximum available frequency for this plot.`);
    const rate = 24000;
    const size = spectrumResolution[resolution];
    const windowMs = size * 1000 / rate;
    // Decode surrounding samples so cropping a sustained sound does not create an artificial onset.
    const decodeStart = Math.max(0, startMs - windowMs / 2);
    const decodeDuration = startMs + duration + windowMs / 2 - decodeStart;
    const raw = await run(ffmpeg, [
        "-hide_banner", "-v", "error", "-nostdin", "-protocol_whitelist", "file",
        "-ss", String(decodeStart / 1000), "-i", info.path, "-t", String(decodeDuration / 1000),
        "-map", "0:a:0", "-ac", "1", "-ar", String(rate), "-f", "f32le", "pipe:1",
    ], signal);
    const samples = new Float32Array(Math.floor(raw.length / 4));
    const firstSample = Math.round((startMs - decodeStart) * rate / 1000);
    const sampleCount = Math.min(samples.length - firstSample, Math.round(duration * rate / 1000));
    if (sampleCount < rate / 10)
        throw new Error("The decoded excerpt contains less than 100 ms of audio.");
    for (let i = 0; i < samples.length; i++)
        samples[i] = raw.readFloatLE(i * 4);
    signal?.throwIfAborted();
    const end = startMs + sampleCount * 1000 / rate;
    const { png, plot } = renderSpectrum(samples, {
        rate, size, firstSample, sampleCount, startMs, endMs: end, lowHz, highHz: limit,
    });
    return {
        png,
        data: {
            ...info, startMs, endMs: end, lowHz, highHz: limit, plot,
            resolution, windowMs, binWidthHz: rate / size,
            xAxis: "Absolute audio seconds", yAxis: "Logarithmic frequency in Hz",
        },
    };
}
