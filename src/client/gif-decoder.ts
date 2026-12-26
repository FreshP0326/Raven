export interface DecodedGifFrame {
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
  delayMs: number;
  startMs: number;
}

export interface DecodedGif {
  width: number;
  height: number;
  totalDurationMs: number;
  frames: DecodedGifFrame[];
}

export interface DecodeGifOptions {
  maxDimension?: number;
  maxFrames?: number;
  maxDecodedBytes?: number;
}

const DEFAULT_MAX_DIMENSION = 4096;
const DEFAULT_MAX_FRAMES = 600;
const DEFAULT_MAX_DECODED_BYTES = 128 * 1024 * 1024; // 128 MiB RGBA budget

function lzwDecode(minCodeSize: number, data: Uint8Array, pixelCount: number): Uint8Array {
  if (minCodeSize < 2 || minCodeSize > 8) {
    throw new Error(`无效的 GIF LZW 码长: ${minCodeSize}`);
  }
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;
  let codeSize = minCodeSize + 1;
  let codeMask = (1 << codeSize) - 1;
  let nextCode = eoiCode + 1;

  const prefix = new Int32Array(4096);
  const suffix = new Uint8Array(4096);
  const stack = new Uint8Array(4096);
  const output = new Uint8Array(pixelCount);

  for (let i = 0; i < clearCode; i += 1) {
    prefix[i] = -1;
    suffix[i] = i;
  }

  let bitPos = 0;
  let outPos = 0;
  let prevCode = -1;
  let firstChar = 0;

  const readCode = (): number => {
    const bytePos = bitPos >> 3;
    if (bytePos >= data.length) return eoiCode;
    const bitOffset = bitPos & 7;
    let raw = data[bytePos];
    if (bytePos + 1 < data.length) raw |= data[bytePos + 1] << 8;
    if (bytePos + 2 < data.length) raw |= data[bytePos + 2] << 16;
    bitPos += codeSize;
    return (raw >> bitOffset) & codeMask;
  };

  while (outPos < pixelCount) {
    const code = readCode();
    if (code === eoiCode) break;
    if (code === clearCode) {
      codeSize = minCodeSize + 1;
      codeMask = (1 << codeSize) - 1;
      nextCode = eoiCode + 1;
      prevCode = -1;
      continue;
    }

    let inCode = code;
    let stackTop = 0;

    if (code > nextCode) {
      // Corrupt LZW stream: out-of-range code
      break;
    }
    if (code === nextCode) {
      if (prevCode === -1) break;
      stack[stackTop++] = firstChar;
      inCode = prevCode;
    }

    while (inCode >= clearCode) {
      if (stackTop >= 4096) break;
      stack[stackTop++] = suffix[inCode];
      inCode = prefix[inCode];
      if (inCode < 0) break;
    }

    firstChar = suffix[inCode >= 0 ? inCode : 0];
    if (stackTop < 4096) stack[stackTop++] = firstChar;

    while (stackTop > 0 && outPos < pixelCount) {
      output[outPos++] = stack[--stackTop];
    }

    if (prevCode !== -1 && nextCode < 4096) {
      prefix[nextCode] = prevCode;
      suffix[nextCode] = firstChar;
      nextCode += 1;
      if (nextCode > codeMask && codeSize < 12) {
        codeSize += 1;
        codeMask = (1 << codeSize) - 1;
      }
    }
    prevCode = code;
  }

  return output;
}

function deinterlaceIndices(indices: Uint8Array, width: number, height: number): Uint8Array {
  const out = new Uint8Array(indices.length);
  const passes = [
    { start: 0, step: 8 },
    { start: 4, step: 8 },
    { start: 2, step: 4 },
    { start: 1, step: 2 },
  ];
  let srcRow = 0;
  for (const pass of passes) {
    for (let y = pass.start; y < height; y += pass.step) {
      out.set(indices.subarray(srcRow * width, (srcRow + 1) * width), y * width);
      srcRow += 1;
    }
  }
  return out;
}

/**
 * Pure TypeScript GIF87a/GIF89a frame decoder with full disposal-method compositing
 * and strict memory/dimension safety bounds.
 */
export function decodeGifFrames(buffer: ArrayBuffer, options: DecodeGifOptions = {}): DecodedGif {
  const maxDimension = options.maxDimension ?? DEFAULT_MAX_DIMENSION;
  const maxFrames = options.maxFrames ?? DEFAULT_MAX_FRAMES;
  const maxDecodedBytes = options.maxDecodedBytes ?? DEFAULT_MAX_DECODED_BYTES;

  const bytes = new Uint8Array(buffer);
  if (bytes.length < 13) throw new Error("无效的 GIF 文件");
  const header = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5]);
  if (header !== "GIF87a" && header !== "GIF89a") {
    throw new Error("文件头不是有效的 GIF");
  }

  const width = bytes[6] | (bytes[7] << 8);
  const height = bytes[8] | (bytes[9] << 8);
  if (width <= 0 || height <= 0 || width > maxDimension || height > maxDimension) {
    throw new Error(`GIF 尺寸超出逐帧解码安全范围 (${width}×${height})`);
  }
  const frameBytes = width * height * 4;
  if (frameBytes > maxDecodedBytes) {
    throw new Error("GIF 单帧内存占用超出解码安全上限");
  }
  const packed = bytes[10];
  const hasGct = (packed & 0x80) !== 0;
  const gctSize = hasGct ? 1 << ((packed & 0x07) + 1) : 0;

  let pos = 13;
  let globalColorTable: Uint8Array | null = null;
  if (hasGct) {
    globalColorTable = bytes.subarray(pos, pos + gctSize * 3);
    pos += gctSize * 3;
  }

  const readSubBlocks = (): Uint8Array => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (pos < bytes.length) {
      const blockSize = bytes[pos++];
      if (blockSize === 0) break;
      const chunk = bytes.subarray(pos, Math.min(bytes.length, pos + blockSize));
      chunks.push(chunk);
      total += chunk.length;
      pos += blockSize;
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    return merged;
  };

  const skipSubBlocks = (): void => {
    while (pos < bytes.length) {
      const blockSize = bytes[pos++];
      if (blockSize === 0) break;
      pos += blockSize;
    }
  };

  const canvasRgba = new Uint8ClampedArray(width * height * 4);
  const frames: DecodedGifFrame[] = [];
  let elapsedMs = 0;

  // Graphic Control Extension state for the next frame
  let disposalMethod = 0;
  let hasTransparency = false;
  let transparentIndex = -1;
  let delayMs = 100;

  while (pos < bytes.length) {
    const sentinel = bytes[pos++];
    if (sentinel === 0x3b) break; // Trailer

    if (sentinel === 0x21) {
      // Extension block
      if (pos >= bytes.length) break;
      const label = bytes[pos++];
      if (label === 0xf9 && pos < bytes.length) {
        const blockSize = bytes[pos++];
        if (blockSize >= 4 && pos + 4 <= bytes.length) {
          const gcePacked = bytes[pos];
          disposalMethod = (gcePacked >> 2) & 0x07;
          hasTransparency = (gcePacked & 0x01) !== 0;
          const rawDelay = bytes[pos + 1] | (bytes[pos + 2] << 8);
          // Per browser GIF spec, 0 or 1 centisecond (<=10ms) defaults to 100ms
          delayMs = rawDelay <= 1 ? 100 : rawDelay * 10;
          transparentIndex = bytes[pos + 3];
        }
        pos += blockSize;
        if (pos < bytes.length && bytes[pos] === 0) pos += 1;
      } else {
        skipSubBlocks();
      }
      continue;
    }

    if (sentinel === 0x2c) {
      // Image Descriptor
      if (pos + 9 > bytes.length) break;
      const left = bytes[pos] | (bytes[pos + 1] << 8);
      const top = bytes[pos + 2] | (bytes[pos + 3] << 8);
      const frameW = bytes[pos + 4] | (bytes[pos + 5] << 8);
      const frameH = bytes[pos + 6] | (bytes[pos + 7] << 8);
      const imgPacked = bytes[pos + 8];
      pos += 9;

      const hasLct = (imgPacked & 0x80) !== 0;
      const interlaced = (imgPacked & 0x40) !== 0;
      const lctSize = hasLct ? 1 << ((imgPacked & 0x07) + 1) : 0;

      let colorTable = globalColorTable;
      if (hasLct) {
        colorTable = bytes.subarray(pos, pos + lctSize * 3);
        pos += lctSize * 3;
      }

      if (frames.length >= maxFrames || (frames.length + 1) * frameBytes > maxDecodedBytes) {
        throw new Error(`GIF 帧数或内存占用超出逐帧解码安全上限（已解析 ${frames.length} 帧）`);
      }

      if (frameW <= 0 || frameH <= 0 || frameW > maxDimension || frameH > maxDimension) {
        throw new Error(`无效的 GIF 帧尺寸 (${frameW}×${frameH})`);
      }

      if (pos >= bytes.length) break;
      const minCodeSize = bytes[pos++];
      const compressed = readSubBlocks();

      const previousSnapshot = disposalMethod === 3 ? new Uint8ClampedArray(canvasRgba) : null;
      let indices = lzwDecode(minCodeSize, compressed, frameW * frameH);
      if (interlaced) {
        indices = deinterlaceIndices(indices, frameW, frameH);
      }

      if (colorTable) {
        for (let y = 0; y < frameH; y += 1) {
          const destY = top + y;
          if (destY < 0 || destY >= height) continue;
          for (let x = 0; x < frameW; x += 1) {
            const destX = left + x;
            if (destX < 0 || destX >= width) continue;
            const colorIdx = indices[y * frameW + x];
            if (hasTransparency && colorIdx === transparentIndex) continue;
            const ctOffset = colorIdx * 3;
            if (ctOffset + 2 >= colorTable.length) continue;
            const px = (destY * width + destX) * 4;
            canvasRgba[px] = colorTable[ctOffset];
            canvasRgba[px + 1] = colorTable[ctOffset + 1];
            canvasRgba[px + 2] = colorTable[ctOffset + 2];
            canvasRgba[px + 3] = 255;
          }
        }
      }

      frames.push({
        width,
        height,
        rgba: new Uint8ClampedArray(canvasRgba),
        delayMs,
        startMs: elapsedMs,
      });
      elapsedMs += delayMs;

      // Apply disposal for next frame
      if (disposalMethod === 2) {
        for (let y = 0; y < frameH; y += 1) {
          const destY = top + y;
          if (destY < 0 || destY >= height) continue;
          for (let x = 0; x < frameW; x += 1) {
            const destX = left + x;
            if (destX < 0 || destX >= width) continue;
            const px = (destY * width + destX) * 4;
            canvasRgba[px] = 0;
            canvasRgba[px + 1] = 0;
            canvasRgba[px + 2] = 0;
            canvasRgba[px + 3] = 0;
          }
        }
      } else if (disposalMethod === 3 && previousSnapshot) {
        canvasRgba.set(previousSnapshot);
      }

      // Reset GCE state for next frame
      disposalMethod = 0;
      hasTransparency = false;
      transparentIndex = -1;
      delayMs = 100;
      continue;
    }

    // Unknown byte, stop safely
    break;
  }

  return {
    width,
    height,
    totalDurationMs: elapsedMs,
    frames,
  };
}
