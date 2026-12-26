// Self-contained ISO/IEC 18004 QR Code encoder (Byte mode, ECC Level M, Versions 1-10).
// Produces a square boolean matrix (true = dark module) without any external npm dependency.

export interface QrMatrix {
  version: number;
  size: number;
  modules: boolean[][];
}

// Capacity & EC parameters for Error Correction Level M (Versions 1..10):
// [dataCodewords, ecCodewordsPerBlock, group1Blocks, group1Data, group2Blocks, group2Data]
const VERSION_SPECS: readonly [number, number, number, number, number, number][] = [
  [0, 0, 0, 0, 0, 0], // placeholder for 1-indexing
  [16, 10, 1, 16, 0, 0],   // V1 (max 14 byte payload)
  [28, 16, 1, 28, 0, 0],   // V2 (max 26)
  [44, 26, 1, 44, 0, 0],   // V3 (max 42)
  [64, 18, 2, 32, 0, 0],   // V4 (max 62)
  [86, 24, 2, 43, 0, 0],   // V5 (max 84)
  [108, 16, 4, 27, 0, 0],  // V6 (max 106)
  [124, 18, 4, 31, 0, 0],  // V7 (max 122)
  [154, 22, 2, 38, 2, 39], // V8 (max 152)
  [182, 22, 3, 36, 2, 37], // V9 (max 180)
  [216, 26, 4, 43, 1, 44], // V10 (max 213)
];

const ALIGNMENT_POSITIONS: readonly number[][] = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];

// GF(256) with primitive polynomial 0x11d
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]!;
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j++) {
      next[j] = next[j]! ^ poly[j]!;
      next[j + 1] = next[j + 1]! ^ gfMul(poly[j]!, root);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i]! ^ rem[0]!;
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) {
        rem[j] = rem[j]! ^ gfMul(gen[j + 1]!, factor);
      }
    }
  }
  return rem;
}

function pickVersion(byteLength: number): number {
  for (let v = 1; v < VERSION_SPECS.length; v++) {
    const countBits = v <= 9 ? 8 : 16;
    const totalBits = 4 + countBits + byteLength * 8;
    const dataBytes = VERSION_SPECS[v]![0];
    if (totalBits <= dataBytes * 8) return v;
  }
  throw new Error("QR 内容超出最大长度限制");
}

function encodeDataCodewords(bytes: Uint8Array, version: number): Uint8Array {
  const spec = VERSION_SPECS[version]!;
  const totalData = spec[0];
  const bits: number[] = [];
  const pushBits = (value: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);
  const maxBits = totalData * 8;
  for (let i = 0; i < 4 && bits.length < maxBits; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = new Uint8Array(totalData);
  const byteCount = bits.length / 8;
  for (let i = 0; i < byteCount; i++) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i * 8 + j]!;
    codewords[i] = v;
  }
  const pad = [0xec, 0x11];
  for (let i = byteCount; i < totalData; i++) codewords[i] = pad[(i - byteCount) % 2]!;
  return codewords;
}

function interleaveBlocks(data: Uint8Array, version: number): number[] {
  const [, ecPerBlock, g1Count, g1Data, g2Count, g2Data] = VERSION_SPECS[version]!;
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  for (let i = 0; i < g1Count; i++) {
    const block = data.slice(offset, offset + g1Data);
    offset += g1Data;
    dataBlocks.push(block);
    ecBlocks.push(rsComputeEcc(block, ecPerBlock));
  }
  for (let i = 0; i < g2Count; i++) {
    const block = data.slice(offset, offset + g2Data);
    offset += g2Data;
    dataBlocks.push(block);
    ecBlocks.push(rsComputeEcc(block, ecPerBlock));
  }
  const result: number[] = [];
  const maxData = Math.max(g1Data, g2Data);
  for (let i = 0; i < maxData; i++) {
    for (const block of dataBlocks) if (i < block.length) result.push(block[i]!);
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const block of ecBlocks) result.push(block[i]!);
  }
  return result;
}

function bchFormatBits(mask: number): number {
  // ECC Level M = 00
  const data = (0b00 << 3) | mask;
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= 0b10100110111 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0b101010000010010;
}

function bchVersionBits(version: number): number {
  let rem = version << 12;
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) rem ^= 0b1111100100101 << (i - 12);
  }
  return (version << 12) | rem;
}

function createMatrix(size: number): { modules: boolean[][]; reserved: boolean[][] } {
  return {
    modules: Array.from({ length: size }, () => Array<boolean>(size).fill(false)),
    reserved: Array.from({ length: size }, () => Array<boolean>(size).fill(false)),
  };
}

function drawFinder(m: boolean[][], r: boolean[][], top: number, left: number): void {
  const size = m.length;
  for (let dy = -1; dy <= 7; dy++) {
    for (let dx = -1; dx <= 7; dx++) {
      const y = top + dy;
      const x = left + dx;
      if (y < 0 || y >= size || x < 0 || x >= size) continue;
      const inOuter = dx >= 0 && dx <= 6 && dy >= 0 && dy <= 6;
      const isDark =
        inOuter &&
        (dx === 0 || dx === 6 || dy === 0 || dy === 6 || (dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4));
      m[y]![x] = isDark;
      r[y]![x] = true;
    }
  }
}

function drawAlignment(m: boolean[][], r: boolean[][], cy: number, cx: number): void {
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      const y = cy + dy;
      const x = cx + dx;
      if (r[y]![x]) continue;
      const dist = Math.max(Math.abs(dx), Math.abs(dy));
      m[y]![x] = dist !== 1;
      r[y]![x] = true;
    }
  }
}

function writeFormat(m: boolean[][], r: boolean[][], mask: number): void {
  const size = m.length;
  const bits = bchFormatBits(mask);
  const bit = (i: number) => Boolean((bits >>> i) & 1);
  for (let i = 0; i < 6; i++) { m[i]![8] = bit(i); r[i]![8] = true; }
  m[7]![8] = bit(6); r[7]![8] = true;
  m[8]![8] = bit(7); r[8]![8] = true;
  m[8]![7] = bit(8); r[8]![7] = true;
  for (let i = 9; i < 15; i++) { m[8]![14 - i] = bit(i); r[8]![14 - i] = true; }
  for (let i = 0; i < 8; i++) { m[8]![size - 1 - i] = bit(i); r[8]![size - 1 - i] = true; }
  for (let i = 8; i < 15; i++) { m[size - 15 + i]![8] = bit(i); r[size - 15 + i]![8] = true; }
  m[size - 8]![8] = true; r[size - 8]![8] = true; // dark module
}

function writeVersion(m: boolean[][], r: boolean[][], version: number): void {
  if (version < 7) return;
  const size = m.length;
  const bits = bchVersionBits(version);
  for (let i = 0; i < 18; i++) {
    const dark = Boolean((bits >>> i) & 1);
    const a = size - 11 + (i % 3);
    const b = Math.floor(i / 3);
    m[b]![a] = dark; r[b]![a] = true;
    m[a]![b] = dark; r[a]![b] = true;
  }
}

function maskMatches(mask: number, row: number, col: number): boolean {
  switch (mask) {
    case 0: return (row + col) % 2 === 0;
    case 1: return row % 2 === 0;
    case 2: return col % 3 === 0;
    case 3: return (row + col) % 3 === 0;
    case 4: return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5: return ((row * col) % 2) + ((row * col) % 3) === 0;
    case 6: return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
    default: return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0;
  }
}

function penaltyScore(m: boolean[][]): number {
  const n = m.length;
  let score = 0;
  // Rule 1: runs >= 5
  for (let y = 0; y < n; y++) {
    let run = 1;
    for (let x = 1; x < n; x++) {
      if (m[y]![x] === m[y]![x - 1]) {
        run++;
        if (run === 5) score += 3;
        else if (run > 5) score += 1;
      } else run = 1;
    }
  }
  for (let x = 0; x < n; x++) {
    let run = 1;
    for (let y = 1; y < n; y++) {
      if (m[y]![x] === m[y - 1]![x]) {
        run++;
        if (run === 5) score += 3;
        else if (run > 5) score += 1;
      } else run = 1;
    }
  }
  // Rule 2: 2x2 blocks
  for (let y = 0; y < n - 1; y++) {
    for (let x = 0; x < n - 1; x++) {
      const v = m[y]![x];
      if (v === m[y]![x + 1] && v === m[y + 1]![x] && v === m[y + 1]![x + 1]) score += 3;
    }
  }
  // Rule 4: dark ratio
  let dark = 0;
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (m[y]![x]) dark++;
  const pct = (dark * 100) / (n * n);
  score += Math.floor(Math.abs(pct - 50) / 5) * 10;
  return score;
}

export function encodeQr(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text);
  const version = pickVersion(bytes.length);
  const size = 17 + version * 4;
  const codewords = interleaveBlocks(encodeDataCodewords(bytes, version), version);

  const { modules: base, reserved } = createMatrix(size);
  drawFinder(base, reserved, 0, 0);
  drawFinder(base, reserved, 0, size - 7);
  drawFinder(base, reserved, size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    const dark = i % 2 === 0;
    base[6]![i] = dark; reserved[6]![i] = true;
    base[i]![6] = dark; reserved[i]![6] = true;
  }

  // Alignment patterns
  const align = ALIGNMENT_POSITIONS[version]!;
  for (const cy of align) {
    for (const cx of align) {
      if ((cy === 6 && cx === 6) || (cy === 6 && cx === size - 7) || (cy === size - 7 && cx === 6)) continue;
      drawAlignment(base, reserved, cy, cx);
    }
  }

  writeFormat(base, reserved, 0);
  writeVersion(base, reserved, version);

  // Place data bits in zigzag columns
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  const readBit = () => {
    if (bitIdx >= totalBits) return false;
    const byte = codewords[bitIdx >>> 3]!;
    const val = Boolean((byte >>> (7 - (bitIdx & 7))) & 1);
    bitIdx++;
    return val;
  };
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let i = 0; i < size; i++) {
      const y = upward ? size - 1 - i : i;
      for (let dx = 0; dx < 2; dx++) {
        const x = right - dx;
        if (reserved[y]![x]) continue;
        base[y]![x] = readBit();
      }
    }
    upward = !upward;
  }

  let bestMask = 0;
  let bestScore = Number.POSITIVE_INFINITY;
  let bestModules = base;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = base.map((row, y) =>
      row.map((val, x) => (reserved[y]![x] ? val : maskMatches(mask, y, x) ? !val : val)),
    );
    writeFormat(candidate, reserved, mask);
    const score = penaltyScore(candidate);
    if (score < bestScore) {
      bestScore = score;
      bestMask = mask;
      bestModules = candidate;
    }
  }
  void bestMask;
  return { version, size, modules: bestModules };
}
