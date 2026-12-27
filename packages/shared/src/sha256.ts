/**
 * 流式增量 SHA-256（T-6.1 / §2 文件标识 / §5.2 步骤 1）
 *
 * 浏览器 Web Crypto 的 `crypto.subtle.digest` 只支持一次性输入，无法对 2GB 文件
 * 做增量摘要；本实现按 FIPS 180-4 分块喂入 64 字节块，配合 `Blob.slice` 逐片读取，
 * 单次常驻内存仅一个读取块（默认 4MB），不将整个文件读入主线程或 Worker。
 * 输出与 `node:crypto` 的 `createHash('sha256')` 完全一致。
 */

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const INITIAL_STATE = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

export interface Sha256Hasher {
  /** 追加任意长度字节；可反复调用，单次仅处理当前块 */
  update(data: Uint8Array): void;
  /** 输出小写十六进制摘要（可多次调用，不破坏状态） */
  digestHex(): string;
}

const HEX = '0123456789abcdef';

function toHexWords(words: Uint32Array): string {
  let out = '';
  for (let i = 0; i < 8; i += 1) {
    const word = words[i];
    for (let shift = 28; shift >= 0; shift -= 4) {
      out += HEX[(word >>> shift) & 0x0f];
    }
  }
  return out;
}

export function createSha256(): Sha256Hasher {
  const state = new Uint32Array(INITIAL_STATE);
  const block = new Uint8Array(64);
  const w = new Uint32Array(64);
  let bufferLength = 0;
  let totalLow = 0;
  let totalHigh = 0;

  function compress(chunk: Uint8Array, offset: number): void {
    for (let i = 0; i < 16; i += 1) {
      const j = offset + i * 4;
      w[i] = (chunk[j] << 24) | (chunk[j + 1] << 16) | (chunk[j + 2] << 8) | chunk[j + 3];
    }
    for (let i = 16; i < 64; i += 1) {
      const x = w[i - 15];
      const y = w[i - 2];
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let [a, b, c, d, e, f, g, h] = state;
    for (let i = 0; i < 64; i += 1) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + s1 + ch + K[i] + w[i]) >>> 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }

    state[0] = (state[0] + a) >>> 0;
    state[1] = (state[1] + b) >>> 0;
    state[2] = (state[2] + c) >>> 0;
    state[3] = (state[3] + d) >>> 0;
    state[4] = (state[4] + e) >>> 0;
    state[5] = (state[5] + f) >>> 0;
    state[6] = (state[6] + g) >>> 0;
    state[7] = (state[7] + h) >>> 0;
  }

  return {
    update(data: Uint8Array): void {
      const length = data.length;
      if (length === 0) return;
      const nextLow = (totalLow + length) >>> 0;
      totalHigh = (totalHigh + (totalLow + length >= 0x100000000 ? 1 : 0)) >>> 0;
      totalLow = nextLow;

      let offset = 0;
      if (bufferLength > 0) {
        const need = 64 - bufferLength;
        const take = Math.min(need, length);
        block.set(data.subarray(0, take), bufferLength);
        bufferLength += take;
        offset = take;
        if (bufferLength === 64) {
          compress(block, 0);
          bufferLength = 0;
        }
      }
      while (offset + 64 <= length) {
        compress(data, offset);
        offset += 64;
      }
      if (offset < length) {
        block.set(data.subarray(offset), 0);
        bufferLength = length - offset;
      }
    },
    digestHex(): string {
      const saved = new Uint32Array(state);
      const padded = new Uint8Array(64);
      padded.set(block.subarray(0, bufferLength), 0);
      padded[bufferLength] = 0x80;
      if (bufferLength >= 56) {
        compress(padded, 0);
        padded.fill(0);
      }
      const bitLow = (totalLow << 3) >>> 0;
      const bitHigh = ((totalHigh << 3) | (totalLow >>> 29)) >>> 0;
      padded[56] = (bitHigh >>> 24) & 0xff;
      padded[57] = (bitHigh >>> 16) & 0xff;
      padded[58] = (bitHigh >>> 8) & 0xff;
      padded[59] = bitHigh & 0xff;
      padded[60] = (bitLow >>> 24) & 0xff;
      padded[61] = (bitLow >>> 16) & 0xff;
      padded[62] = (bitLow >>> 8) & 0xff;
      padded[63] = bitLow & 0xff;
      compress(padded, 0);
      const digest = toHexWords(state);
      state.set(saved);
      return digest;
    },
  };
}
