/**
 * Extracts normalized [0..1] RMS + peak hybrid bar heights from PCM audio channels.
 */
export function extractWaveformPeaks(channels: readonly Float32Array[], barCount: number): number[] {
  const count = Math.max(1, Math.min(2048, Math.trunc(barCount)));
  if (channels.length === 0 || channels[0].length === 0) {
    return new Array<number>(count).fill(0.08);
  }
  const length = channels[0].length;
  const samplesPerBar = length / count;
  const raw = new Float32Array(count);
  let maxVal = 0;

  for (let bar = 0; bar < count; bar += 1) {
    const start = Math.floor(bar * samplesPerBar);
    const end = Math.min(length, Math.max(start + 1, Math.floor((bar + 1) * samplesPerBar)));
    const step = Math.max(1, Math.floor((end - start) / 128));
    let peak = 0;
    let sumSq = 0;
    let samples = 0;

    for (let i = start; i < end; i += step) {
      let mixed = 0;
      for (let ch = 0; ch < channels.length; ch += 1) {
        mixed += channels[ch][i] ?? 0;
      }
      mixed /= channels.length;
      const abs = Math.abs(mixed);
      if (abs > peak) peak = abs;
      sumSq += mixed * mixed;
      samples += 1;
    }

    const rms = samples > 0 ? Math.sqrt(sumSq / samples) : 0;
    // Blend peak and RMS for an expressive, readable waveform
    const value = peak * 0.65 + rms * 0.35;
    raw[bar] = value;
    if (value > maxVal) maxVal = value;
  }

  if (maxVal <= 1e-6) {
    return new Array<number>(count).fill(0.08);
  }

  const normalized: number[] = new Array(count);
  for (let bar = 0; bar < count; bar += 1) {
    // Gentle sqrt curve lifts quiet passages so speech/ambient tails stay visible
    const ratio = raw[bar] / maxVal;
    normalized[bar] = Math.max(0.06, Math.min(1, Math.pow(ratio, 0.82)));
  }
  return normalized;
}

/**
 * Generates a deterministic decorative fallback waveform when an audio codec
 * cannot be decoded by Web Audio API (or exceeds the decode size budget).
 */
export function generateFallbackWaveform(seed: string, barCount: number): number[] {
  const count = Math.max(1, Math.min(2048, Math.trunc(barCount)));
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const bars: number[] = new Array(count);
  for (let i = 0; i < count; i += 1) {
    hash ^= hash << 13;
    hash ^= hash >>> 17;
    hash ^= hash << 5;
    const rand = (hash >>> 0) / 4294967295;
    const envelope = Math.sin((i / Math.max(1, count - 1)) * Math.PI);
    bars[i] = Math.max(0.1, Math.min(0.92, (0.22 + rand * 0.68) * (0.45 + envelope * 0.55)));
  }
  return bars;
}
