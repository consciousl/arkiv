/**
 * jsdom + Node 22 环境下运行 pdf.js 的最小 polyfill 集合（仅用于前端探针）。
 * - DOMMatrix：jsdom 未提供，pdf.js canvas 模块在导入时构造 SCALE_MATRIX
 * - Promise.try / Map.prototype.getOrInsertComputed / Uint8Array.prototype.toHex：Node 22 缺失，pdf.js fake worker 依赖
 */
export function installPdfjsNodePolyfills(window) {
  if (typeof Promise.try !== 'function') {
    Promise.try = (fn, ...args) => new Promise((resolve) => resolve(fn(...args)));
  }
  if (typeof Uint8Array.prototype.toHex !== 'function') {
    Uint8Array.prototype.toHex = function toHex() {
      return Buffer.from(this).toString('hex');
    };
  }
  if (typeof Map.prototype.getOrInsertComputed !== 'function') {
    Map.prototype.getOrInsertComputed = function getOrInsertComputed(key, callbackFn) {
      if (this.has(key)) return this.get(key);
      const value = callbackFn(key);
      this.set(key, value);
      return value;
    };
  }
  if (typeof globalThis.DOMMatrix !== 'function') {
    globalThis.DOMMatrix = class DOMMatrix {
      constructor(init) {
        this.a = init?.a ?? 1;
        this.b = init?.b ?? 0;
        this.c = init?.c ?? 0;
        this.d = init?.d ?? 1;
        this.e = init?.e ?? 0;
        this.f = init?.f ?? 0;
        this.is2D = true;
      }
      multiply(other) {
        return new DOMMatrix({
          a: this.a * other.a + this.c * other.b,
          b: this.b * other.a + this.d * other.b,
          c: this.a * other.c + this.c * other.d,
          d: this.b * other.c + this.d * other.d,
          e: this.a * other.e + this.c * other.f + this.e,
          f: this.b * other.e + this.d * other.f + this.f,
        });
      }
      translate(tx = 0, ty = 0) {
        return new DOMMatrix({
          ...this,
          e: this.a * tx + this.c * ty + this.e,
          f: this.b * tx + this.d * ty + this.f,
        });
      }
      scale(scale = 1, sy = scale) {
        return new DOMMatrix({
          ...this,
          a: this.a * scale,
          b: this.b * scale,
          c: this.c * sy,
          d: this.d * sy,
        });
      }
      inverse() {
        const det = this.a * this.d - this.b * this.c;
        if (!det) return new DOMMatrix();
        return new DOMMatrix({
          a: this.d / det,
          b: -this.b / det,
          c: -this.c / det,
          d: this.a / det,
          e: (this.c * this.f - this.d * this.e) / det,
          f: (this.b * this.e - this.a * this.f) / det,
        });
      }
      transformPoint(point = { x: 0, y: 0 }) {
        return {
          x: this.a * point.x + this.c * point.y + this.e,
          y: this.b * point.x + this.d * point.y + this.f,
        };
      }
      toString() {
        return `matrix(${this.a}, ${this.b}, ${this.c}, ${this.d}, ${this.e}, ${this.f})`;
      }
    };
  }
  if (window) window.DOMMatrix = globalThis.DOMMatrix;
}
