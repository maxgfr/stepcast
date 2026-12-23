import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { framesFromVideo } from "./import";
import type { CapturedFrame } from "./recorder";

const MINUTE = 60;
/** The video being read: its screen changes at these seconds, and each screenshot weighs this much. */
let duration = 0;
let changes: number[] = [];
let weight = 1000;

class FakeVideo extends EventTarget {
  videoWidth = 128;
  videoHeight = 8;
  readyState = 4;
  private time = 0;
  get duration() {
    return duration;
  }
  get currentTime() {
    return this.time;
  }
  set currentTime(t: number) {
    this.time = t;
    queueMicrotask(() => this.dispatchEvent(new Event("seeked")));
  }
  set src(_: string) {
    queueMicrotask(() => this.dispatchEvent(new Event("loadeddata")));
  }
  removeAttribute() {}
  load() {}
}

class FakeCanvas {
  width = 0;
  height = 0;
  private seen = 0;
  getContext() {
    return {
      drawImage: (v: FakeVideo) => {
        this.seen = v.currentTime;
      },
      // Another shade after each change.
      getImageData: (_x: number, _y: number, w: number, h: number) => ({
        data: new Uint8ClampedArray(w * h * 4).fill(
          changes.filter((c) => c <= this.seen).length * 60,
        ),
      }),
    };
  }
  toBlob(done: (b: Blob) => void) {
    done({ size: weight } as Blob);
  }
}

async function read() {
  const frames: CapturedFrame[] = [];
  let progress = 0;
  const end = await framesFromVideo(
    new Blob(["video"]),
    (f) => frames.push(f),
    (r) => {
      progress = r;
    },
  );
  return { end, progress, last: Math.max(...frames.map((f) => f.time)) };
}

describe("a video longer than 20 minutes", () => {
  const before = globalThis.document;
  beforeAll(() => {
    globalThis.document = {
      createElement: (name: string) => (name === "video" ? new FakeVideo() : new FakeCanvas()),
    } as unknown as Document;
  });
  afterAll(() => {
    globalThis.document = before;
  });

  it("is read to its end", async () => {
    duration = 25 * MINUTE;
    changes = [5 * MINUTE, 24 * MINUTE];
    const { end, progress, last } = await read();
    expect(last).toBeGreaterThanOrEqual(24 * MINUTE);
    expect(progress).toBe(1);
    expect(end).toEqual({ duration, readTo: null });
  });

  it("stops when its screenshots fill the memory, and says where", async () => {
    duration = 25 * MINUTE;
    changes = [5 * MINUTE, 22 * MINUTE, 24 * MINUTE];
    weight = 150_000_000;
    const { end, progress, last } = await read();
    expect(last).toBeLessThan(23 * MINUTE);
    expect(end.readTo).toBeGreaterThan(22 * MINUTE);
    expect(end.readTo).toBeLessThan(23 * MINUTE);
    expect(progress).toBeLessThan(1);
  });
});
