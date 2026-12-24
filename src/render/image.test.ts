import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { REDACTION_STYLES } from "../model/demo";
import { type Canvas2D, drawBaked } from "./image";

/** A canvas as in Safari: it paints pixels, and knows no `filter`. */
class Surface {
  width = 0;
  height = 0;
  readonly px = new Map<string, string>();
  private readonly ctx = new Ctx(this);
  getContext() {
    return this.ctx;
  }
  at(x: number, y: number) {
    return this.px.get(`${Math.floor(x)},${Math.floor(y)}`) ?? "";
  }
}
class Ctx {
  fillStyle = "";
  constructor(readonly canvas: Surface) {}
  save() {}
  restore() {}
  beginPath() {}
  rect() {}
  clip() {}
  fillText() {}
  measureText() {
    return { width: 10 };
  }
  private paint(
    x: number,
    y: number,
    w: number,
    h: number,
    color: (i: number, j: number) => string,
  ) {
    for (let j = Math.floor(y); j < y + h; j++)
      for (let i = Math.floor(x); i < x + w; i++) this.canvas.px.set(`${i},${j}`, color(i, j));
  }
  clearRect(x: number, y: number, w: number, h: number) {
    this.paint(x, y, w, h, () => "");
  }
  fillRect(x: number, y: number, w: number, h: number) {
    // A see-through color leaves what is under it.
    if (this.fillStyle !== "transparent") this.paint(x, y, w, h, () => this.fillStyle);
  }
  drawImage(img: Surface, ...a: number[]) {
    const [sx, sy, sw, sh, dx, dy, dw, dh] = (
      a.length === 8
        ? a
        : [0, 0, img.width, img.height, a[0], a[1], a[2] ?? img.width, a[3] ?? img.height]
    ) as [number, number, number, number, number, number, number, number];
    this.paint(dx, dy, dw, dh, (i, j) =>
      img.at(sx + ((i + 0.5 - dx) / dw) * sw, sy + ((j + 0.5 - dy) / dh) * sh),
    );
  }
}

const W = 100;
const H = 80;
const box = { x: 0.2, y: 0.25, w: 0.4, h: 0.5 };

/** How many of the pixels under the box still show the screenshot's own ones, or are `like`. */
function shown(
  edits: Partial<Parameters<typeof drawBaked>[4]>,
  like = (color: string, x: number, y: number) => color === `${x}/${y}`,
): number {
  const img = new Surface();
  img.width = W;
  img.height = H;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) img.px.set(`${x},${y}`, `${x}/${y}`);
  const out = new Surface();
  out.width = W;
  out.height = H;
  const ctx = out.getContext() as unknown as Canvas2D;
  drawBaked(ctx, img as unknown as HTMLCanvasElement, W, H, {
    redactions: [],
    textEdits: [],
    ...edits,
  });
  let n = 0;
  for (let y = 20; y < 60; y++) for (let x = 20; x < 60; x++) if (like(out.at(x, y), x, y)) n++;
  return n;
}

describe("what is hidden is not in the picture, in a browser without canvas filters", () => {
  const before = globalThis.document;
  beforeAll(() => {
    globalThis.document = { createElement: () => new Surface() } as unknown as Document;
  });
  afterAll(() => {
    globalThis.document = before;
  });

  it("shows every pixel when nothing hides it", () => {
    expect(shown({})).toBe(1600);
  });

  for (const style of REDACTION_STYLES) {
    it(style, () => {
      // Pixels made larger: one in a block of 100 may keep its place.
      expect(shown({ redactions: [{ ...box, style }] })).toBeLessThanOrEqual(16);
    });
  }

  it("a solid block, whatever is drawn over a part of it", () => {
    const solid = { ...box, style: "solid" } as const;
    for (const style of ["blur", "pixelate"] as const) {
      const over = { x: 0.3, y: 0.25, w: 0.2, h: 0.5, style };
      expect(shown({ redactions: [solid, over] }, (c) => c !== "#1d1b26")).toBe(0);
    }
  });

  it("a replaced text, even on a see-through background", () => {
    const edit = { ...box, text: "Acme", color: "#111111" };
    expect(shown({ textEdits: [{ ...edit, bg: "#ffffff" }] })).toBe(0);
    expect(shown({ textEdits: [{ ...edit, bg: "transparent" }] })).toBe(0);
  });
});
