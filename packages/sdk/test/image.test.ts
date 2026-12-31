import { afterAll, describe, expect, test } from "bun:test";
import { IMAGE_LIMIT, imageBase64 } from "../src/client.ts";

// A canvas whose JPEG size follows its area and quality, like a real encoder.
const sizes: [number, number, number][] = [];
let density = 1;
const canvas = {
  width: 0,
  height: 0,
  getContext: () => ({ fillRect() {}, drawImage() {} }),
  toBlob(done: (blob: Blob) => void, type: string, quality: number) {
    sizes.push([this.width, this.height, quality]);
    done(new Blob([new Uint8Array(Math.round(this.width * this.height * quality * density))], { type }));
  },
};
const saved = { document: globalThis.document, createImageBitmap: globalThis.createImageBitmap };
let closed = 0;
Object.assign(globalThis, {
  document: { createElement: () => canvas },
  createImageBitmap: async () => ({ width: 4000, height: 2000, close: () => closed++ }),
});
afterAll(() => {
  Object.assign(globalThis, saved);
});

describe("imageBase64", () => {
  test("passes a small image file through unchanged", async () => {
    const bytes = Uint8Array.from({ length: 100_000 }, (_, i) => i % 251);
    expect(await imageBase64(new Blob([bytes], { type: "image/png" }))).toBe(Buffer.from(bytes).toString("base64"));
    expect(sizes).toEqual([]);
  });
  test("re-encodes a large file, smaller until it fits, and releases it", async () => {
    density = 1;
    const result = await imageBase64(new Blob([new Uint8Array(600_000)], { type: "image/jpeg" }));
    expect(result.length).toBeLessThanOrEqual(IMAGE_LIMIT);
    expect(sizes[0]).toEqual([2560, 1280, 0.9]);
    expect(sizes.at(-1)![0]).toBeLessThan(2560);
    expect(closed).toBe(1);
  });
  test("gives up on an encoder that never fits", async () => {
    density = 1000;
    await expect(imageBase64({ width: 100, height: 100 } as HTMLCanvasElement)).rejects.toThrow("small enough");
  });
});
