/**
 * Zero-dependency ISO/IEC 18004 Byte-mode QR Code encoder (Versions 1-6, EC Level L)
 * rendered as compact Unicode half-block characters for terminal / Markdown output.
 */

interface QrVersionSpec {
  version: number;
  totalCodewords: number;
  ecPerBlock: number;
  numBlocks: number;
  alignmentCenters: readonly number[];
}

const VERSION_SPECS: readonly QrVersionSpec[] = [
  { version: 1, totalCodewords: 26, ecPerBlock: 7, numBlocks: 1, alignmentCenters: [] },
  { version: 2, totalCodewords: 44, ecPerBlock: 10, numBlocks: 1, alignmentCenters: [6, 18] },
  { version: 3, totalCodewords: 70, ecPerBlock: 15, numBlocks: 1, alignmentCenters: [6, 22] },
  { version: 4, totalCodewords: 100, ecPerBlock: 20, numBlocks: 1, alignmentCenters: [6, 26] },
  { version: 5, totalCodewords: 134, ecPerBlock: 26, numBlocks: 1, alignmentCenters: [6, 30] },
  { version: 6, totalCodewords: 172, ecPerBlock: 18, numBlocks: 2, alignmentCenters: [6, 34] },
];

function gfMultiply(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}

function rsGeneratorPoly(degree: number): Uint8Array {
  const result = new Uint8Array(degree);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      result[j] = gfMultiply(result[j]!, root);
      if (j + 1 < degree) result[j]! ^= result[j + 1]!;
    }
    root = gfMultiply(root, 0x02);
  }
  return result;
}

function rsComputeRemainder(data: Uint8Array, ecLen: number): Uint8Array {
  const divisor = rsGeneratorPoly(ecLen);
  const result = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i]! ^ result[0]!;
    for (let j = 0; j < ecLen - 1; j++) {
      result[j] = result[j + 1]! ^ gfMultiply(divisor[j]!, factor);
    }
    result[ecLen - 1] = gfMultiply(divisor[ecLen - 1]!, factor);
  }
  return result;
}

function encodeDataCodewords(bytes: Uint8Array, dataCodewordsCount: number): Uint8Array {
  const bits: number[] = [];
  const pushBits = (value: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  pushBits(0b0100, 4);
  pushBits(bytes.length, 8);
  for (let i = 0; i < bytes.length; i++) pushBits(bytes[i]!, 8);
  const maxBits = dataCodewordsCount * 8;
  const terminatorLen = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < terminatorLen; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (bits.length < maxBits) {
    pushBits(padBytes[padIdx % 2]!, 8);
    padIdx += 1;
  }
  const out = new Uint8Array(dataCodewordsCount);
  for (let i = 0; i < dataCodewordsCount; i++) {
    let val = 0;
    for (let b = 0; b < 8; b++) val = (val << 1) | (bits[i * 8 + b] ?? 0);
    out[i] = val;
  }
  return out;
}

function buildFinalCodewords(data: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const dataPerBlock = data.length / spec.numBlocks;
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  for (let i = 0; i < spec.numBlocks; i++) {
    const slice = data.subarray(i * dataPerBlock, (i + 1) * dataPerBlock);
    dataBlocks.push(slice);
    ecBlocks.push(rsComputeRemainder(slice, spec.ecPerBlock));
  }
  const result = new Uint8Array(spec.totalCodewords);
  let pos = 0;
  for (let i = 0; i < dataPerBlock; i++) {
    for (const block of dataBlocks) result[pos++] = block[i]!;
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const block of ecBlocks) result[pos++] = block[i]!;
  }
  return result;
}

function buildFormatBits(mask: number): number {
  const data = (0b01 << 3) | (mask & 0b111);
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

function applyFormatBits(modules: boolean[][], size: number, mask: number): void {
  const bits = buildFormatBits(mask);
  for (let i = 0; i <= 5; i++) modules[8]![i] = ((bits >>> (14 - i)) & 1) === 1;
  modules[8]![7] = ((bits >>> 8) & 1) === 1;
  modules[8]![8] = ((bits >>> 7) & 1) === 1;
  modules[7]![8] = ((bits >>> 6) & 1) === 1;
  for (let i = 0; i <= 5; i++) modules[5 - i]![8] = ((bits >>> (5 - i)) & 1) === 1;
  for (let i = 0; i <= 7; i++) modules[8]![size - 1 - i] = ((bits >>> i) & 1) === 1;
  for (let i = 0; i <= 6; i++) modules[size - 7 + i]![8] = ((bits >>> (14 - i)) & 1) === 1;
  modules[size - 8]![8] = true;
}

export function encodeQrMatrix(text: string): boolean[][] {
  const bytes = new TextEncoder().encode(text);
  const spec = VERSION_SPECS.find((s) => {
    const dataCodewords = s.totalCodewords - s.ecPerBlock * s.numBlocks;
    return bytes.length + 2 <= dataCodewords;
  });
  if (!spec) {
    throw new Error(`QR payload too long (${bytes.length} bytes)`);
  }
  const size = spec.version * 4 + 17;
  const modules: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const isFunc: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false));

  const setFunc = (r: number, c: number, val: boolean) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    modules[r]![c] = val;
    isFunc[r]![c] = true;
  };

  const drawFinder = (r0: number, c0: number) => {
    for (let dy = -1; dy <= 7; dy++) {
      for (let dx = -1; dx <= 7; dx++) {
        const dist = Math.max(Math.abs(dx - 3), Math.abs(dy - 3));
        setFunc(r0 + dy, c0 + dx, dist !== 2 && dist !== 4);
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  for (const r of spec.alignmentCenters) {
    for (const c of spec.alignmentCenters) {
      if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) {
        continue;
      }
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          setFunc(r + dy, c + dx, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }
  }

  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      isFunc[8]![i] = true;
      isFunc[i]![8] = true;
    }
  }
  for (let i = size - 8; i < size; i++) {
    isFunc[8]![i] = true;
    isFunc[i]![8] = true;
  }
  setFunc(size - 8, 8, true);

  const dataCodewordsCount = spec.totalCodewords - spec.ecPerBlock * spec.numBlocks;
  const data = encodeDataCodewords(bytes, dataCodewordsCount);
  const codewords = buildFinalCodewords(data, spec);

  let bitIdx = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (!isFunc[r]![c]) {
          let bit = false;
          if (bitIdx < codewords.length * 8) {
            bit = ((codewords[bitIdx >>> 3]! >>> (7 - (bitIdx & 7))) & 1) === 1;
          }
          modules[r]![c] = bit;
          bitIdx += 1;
        }
      }
    }
    upward = !upward;
  }

  // Mask 0: (r + c) % 2 === 0
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (!isFunc[r]![c] && (r + c) % 2 === 0) {
        modules[r]![c] = !modules[r]![c];
      }
    }
  }
  applyFormatBits(modules, size, 0);
  return modules;
}

/**
 * Renders a QR matrix into compact Unicode half-block lines suitable for terminals & Markdown.
 */
export function renderQrUnicode(text: string, quietZone = 1): string {
  const matrix = encodeQrMatrix(text);
  const size = matrix.length;
  const total = size + quietZone * 2;
  const get = (r: number, c: number): boolean => {
    const mr = r - quietZone;
    const mc = c - quietZone;
    if (mr < 0 || mc < 0 || mr >= size || mc >= size) return false;
    return matrix[mr]![mc]!;
  };

  const lines: string[] = [];
  for (let r = 0; r < total; r += 2) {
    let line = '';
    for (let c = 0; c < total; c++) {
      const top = get(r, c);
      const bottom = r + 1 < total ? get(r + 1, c) : false;
      if (top && bottom) line += '█';
      else if (top) line += '▀';
      else if (bottom) line += '▄';
      else line += ' ';
    }
    lines.push(line);
  }
  return lines.join('\n');
}
