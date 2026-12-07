import { createCanvas } from "@napi-rs/canvas";
import FFT from "fft.js";
const plot = { left: 72, top: 24, width: 960, height: 400 };
const palette = [[12, 12, 26], [69, 40, 112], [37, 103, 144], [36, 157, 134], [126, 201, 78], [253, 231, 37]];
const frequencyTicks = [30, 50, 100, 200, 500, 1000, 2000, 5000, 10000];
const floorDb = -80;
function color(db) {
    const index = Math.min(1, Math.max(0, (db - floorDb) / -floorDb)) * (palette.length - 1);
    const lower = Math.min(palette.length - 2, Math.floor(index));
    const fraction = index - lower;
    return palette[lower].map((value, channel) => Math.round(value + (palette[lower + 1][channel] - value) * fraction));
}
export function renderSpectrum(samples, { rate, size, firstSample, sampleCount, startMs, endMs, lowHz, highHz }) {
    const { left, top, width, height } = plot;
    const canvas = createCanvas(1120, 476);
    const ctx = canvas.getContext("2d");
    const pixels = ctx.createImageData(width, height);
    const fft = new FFT(size);
    const window = Float64Array.from({ length: size }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / size));
    const frame = new Float64Array(size);
    const spectrum = new Float64Array(2 * size);
    const binWidth = rate / size;
    const logRange = Math.log(highHz / lowHz);
    const bins = Float64Array.from({ length: height + 1 }, (_, y) => highHz * Math.exp(-logRange * y / height) / binWidth);
    const amplitudes = new Float64Array(size / 2 + 1);
    const colors = Array.from({ length: 81 }, (_, i) => color(floorDb + i));
    for (let x = 0; x < width; x++) {
        const center = firstSample + Math.round((x + 0.5) / width * sampleCount);
        for (let i = 0; i < size; i++)
            frame[i] = (samples[center - size / 2 + i] ?? 0) * window[i];
        fft.realTransform(spectrum, frame);
        for (let i = 0; i < amplitudes.length; i++) {
            // One-sided magnitude with Hann coherent-gain compensation.
            amplitudes[i] = Math.hypot(spectrum[i * 2], spectrum[i * 2 + 1]) * 4 / size;
        }
        for (let y = 0; y < height; y++) {
            const mid = (bins[y] + bins[y + 1]) / 2;
            const bin = Math.floor(mid);
            const weight = mid - bin;
            let amplitude = amplitudes[bin] * (1 - weight) + amplitudes[bin + 1] * weight;
            for (let peak = Math.ceil(bins[y + 1]); peak <= Math.floor(bins[y]); peak++) {
                amplitude = Math.max(amplitude, amplitudes[peak]);
            }
            const db = 20 * Math.log10(Math.max(0.0001, amplitude));
            const [r, g, b] = colors[Math.min(80, Math.max(0, Math.round(db - floorDb)))];
            const offset = 4 * (y * width + x);
            pixels.data[offset] = r;
            pixels.data[offset + 1] = g;
            pixels.data[offset + 2] = b;
            pixels.data[offset + 3] = 255;
        }
    }
    ctx.fillStyle = "#101523";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.putImageData(pixels, left, top);
    ctx.strokeStyle = "#69728a";
    ctx.strokeRect(left, top, width, height);
    ctx.font = "13px sans-serif";
    ctx.fillStyle = "#e4e9f3";
    ctx.textAlign = "right";
    ctx.fillText("Hz", left - 8, top - 8);
    const ticks = frequencyTicks.filter(hz => hz > lowHz * Math.exp(logRange / 19) && hz < highHz * Math.exp(-logRange / 19));
    const labeled = ticks.length < 2
        ? Array.from({ length: 5 }, (_, i) => lowHz * Math.exp(logRange * i / 4))
        : [lowHz, ...ticks, highHz];
    for (const hz of labeled) {
        const y = top + height * Math.log(highHz / hz) / logRange;
        ctx.fillText(String(Number(hz.toFixed(1))), left - 8, y + 4);
        ctx.fillRect(left - 4, y, 4, 1);
    }
    ctx.textAlign = "center";
    for (let i = 0; i <= 8; i++) {
        const x = left + width * i / 8;
        const seconds = (startMs + (endMs - startMs) * i / 8) / 1000;
        ctx.fillText(seconds.toFixed(3), x, top + height + 18);
        ctx.fillRect(x, top + height, 1, 5);
    }
    ctx.fillText("Audio time (s)", left + width / 2, top + height + 41);
    const scaleX = left + width + 18;
    for (let y = 0; y < height; y++) {
        const [r, g, b] = color(floorDb * y / height);
        ctx.fillStyle = `rgb(${r},${g},${b})`;
        ctx.fillRect(scaleX, top + y, 12, 1);
    }
    ctx.fillStyle = "#e4e9f3";
    ctx.textAlign = "left";
    ctx.fillText("dBFS", scaleX, top - 8);
    for (let i = 0; i <= 4; i++)
        ctx.fillText(String(-20 * i), scaleX + 18, top + height * i / 4 + 4);
    return { png: canvas.toBuffer("image/png"), plot };
}
