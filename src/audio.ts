import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { errorCode, localFile } from "./editor.js";
import { renderSpectrum } from "./spectrum.js";

const execute = promisify(execFile);
const ffmpeg = process.env.DYNODE_FFMPEG || "ffmpeg";
const ffprobe = process.env.DYNODE_FFPROBE || "ffprobe";

async function run(program: string, args: string[], signal?: AbortSignal): Promise<Buffer> {
  try {
    return (await execute(program, args, {
      encoding: "buffer", windowsHide: true, maxBuffer: 8 * 1024 * 1024,
      timeout: 30_000, signal,
    })).stdout;
  } catch (error) {
    if (signal?.aborted) signal.throwIfAborted();
    if (errorCode(error) === "ENOENT") {
      throw new Error("Install FFmpeg (including ffprobe) or set DYNODE_FFMPEG and DYNODE_FFPROBE to their executable paths.");
    }
    const details = (error as { stderr?: Buffer }).stderr?.toString().trim().slice(-1000);
    throw new Error(details ? `Audio analysis failed: ${details}` : "Audio analysis failed or timed out. Try a shorter excerpt.");
  }
}

export async function audioInfo(file: string, signal?: AbortSignal) {
  const path = await localFile(file);
  const output = await run(ffprobe, [
    "-v", "error", "-protocol_whitelist", "file", "-select_streams", "a:0",
    "-show_entries", "stream=sample_rate,channels,duration,codec_name:format=duration",
    "-of", "json", "-i", path,
  ], signal);
  const data = JSON.parse(output.toString());
  const stream = data.streams?.[0];
  if (!stream) throw new Error("The file has no audio stream.");
  const duration = Number(stream.duration ?? data.format?.duration);
  return {
    path, durationMs: Number.isFinite(duration) && duration > 0 ? duration * 1000 : null,
    sampleRateHz: Number(stream.sample_rate), channels: Number(stream.channels), codec: stream.codec_name as string,
  };
}

export const spectrumResolution = { transients: 1024, balanced: 2048, frequency: 8192 } as const;

export async function spectrogram(file: string, {
  startMs, endMs, lowHz, highHz, resolution,
}: {
  startMs: number; endMs: number; lowHz: number; highHz: number; resolution: keyof typeof spectrumResolution;
}, signal?: AbortSignal) {
  const info = await audioInfo(file, signal);
  const duration = (info.durationMs === null ? endMs : Math.min(endMs, info.durationMs)) - startMs;
  if (duration < 100) throw new Error("Choose at least 100 ms of audio within the file.");
  const limit = Math.min(highHz, Math.floor(info.sampleRateHz / 2), 12000);
  if (limit <= lowHz) throw new Error(`Choose lowHz below ${limit} Hz, the maximum available frequency for this plot.`);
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
  if (sampleCount < rate / 10) throw new Error("The decoded excerpt contains less than 100 ms of audio.");
  for (let i = 0; i < samples.length; i++) samples[i] = raw.readFloatLE(i * 4);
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
