/** What a person hid must not leave the browser, and what they stopped must not be sent. */
import { readFile } from "node:fs/promises";
import { expect, type Page, test } from "@playwright/test";

const W = 800;
const H = 600;
const CELL = 4;
/** Each protection on its own box; the first two touch the picture's corners. */
const HIDDEN = {
  "a blur in the corner": { x: 0, y: 0, w: 0.25, h: 0.25, style: "blur" },
  "a blur along the edge": { x: 0.75, y: 0.4, w: 0.25, h: 0.25, style: "blur" },
  "a pixelated box": { x: 0.75, y: 0, w: 0.25, h: 0.25, style: "pixelate" },
  "a solid block": { x: 0, y: 0.75, w: 0.25, h: 0.25, style: "solid" },
  "a replaced text": { x: 0.4, y: 0.4, w: 0.25, h: 0.25, text: "Acme" },
};
const boxes = Object.entries(HIDDEN);

/** Opens a demo whose screenshot is black and white noise: any trace of it can be measured. */
async function openNoise(page: Page): Promise<void> {
  await page.goto("./");
  const png = await page.evaluate(
    ([w, h, cell]) => {
      const c = document.createElement("canvas");
      c.width = w;
      c.height = h;
      const ctx = c.getContext("2d") as CanvasRenderingContext2D;
      let seed = 7;
      for (let y = 0; y < h; y += cell)
        for (let x = 0; x < w; x += cell) {
          seed = (seed * 48271) % 2147483647;
          ctx.fillStyle = seed % 2 ? "#ffffff" : "#000000";
          ctx.fillRect(x, y, cell, cell);
        }
      return c.toDataURL("image/png");
    },
    [W, H, CELL] as const,
  );
  const all = Object.values(HIDDEN);
  const demo = {
    title: "Secrets",
    steps: [
      {
        image: "a",
        title: "One",
        redactions: all.filter((b) => "style" in b),
        textEdits: all.filter((b) => "text" in b),
      },
    ],
    images: { a: png },
  };
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Open a stepcast file" }).click();
  await (await chooser).setFiles({
    name: "demo.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(demo)),
  });
  await expect(page.getByLabel("Demo title")).toHaveValue("Secrets");
}

/**
 * How much of the noise the player's picture still shows in each box, 0 to 255: the mean of the
 * pixels that were white less the mean of those that were black, in the worst 12-pixel strip.
 */
async function traces(player: Page): Promise<Record<string, number>> {
  await expect(player.locator("img.sc-img").first()).toBeVisible();
  return player.evaluate(
    async ([w, h, cell, areas]) => {
      const img = document.querySelector("img.sc-img") as HTMLImageElement;
      await img.decode();
      if (img.naturalWidth !== w) throw new Error(`exported at ${img.naturalWidth} pixels`);
      const c = document.createElement("canvas");
      c.width = w;
      c.height = h;
      const ctx = c.getContext("2d") as CanvasRenderingContext2D;
      ctx.drawImage(img, 0, 0);
      const { data } = ctx.getImageData(0, 0, w, h);
      const white: boolean[] = [];
      let seed = 7;
      for (let i = 0; i < (w * h) / cell ** 2; i++) {
        seed = (seed * 48271) % 2147483647;
        white.push(seed % 2 === 1);
      }
      const trace = (x0: number, y0: number, x1: number, y1: number) => {
        const sum = [0, 0];
        const n = [0, 0];
        for (let y = y0; y < y1; y++)
          for (let x = x0; x < x1; x++) {
            const on = white[Math.floor(y / cell) * (w / cell) + Math.floor(x / cell)] ? 1 : 0;
            sum[on] = (sum[on] as number) + (data[(y * w + x) * 4] as number);
            n[on] = (n[on] as number) + 1;
          }
        return (sum[1] as number) / (n[1] as number) - (sum[0] as number) / (n[0] as number);
      };
      const worst = (b: { x: number; y: number; w: number; h: number }) => {
        const [x, y, x1, y1] = [b.x * w, b.y * h, (b.x + b.w) * w, (b.y + b.h) * h].map(Math.round);
        const [l, t, r, d] = [x, y, x1, y1] as [number, number, number, number];
        const s = 12;
        return Math.max(
          trace(l, t, r, d),
          trace(l, t, l + s, d),
          trace(r - s, t, r, d),
          trace(l, t, r, t + s),
          trace(l, d - s, r, d),
        );
      };
      const out: Record<string, number> = {};
      for (const [name, b] of areas) out[name] = Math.round(worst(b));
      out["the rest"] = Math.round(trace(w * 0.3, h * 0.75, w * 0.7, h));
      return out;
    },
    [W, H, CELL, boxes] as const,
  );
}

/** Safari before 18 has no canvas filter; before 16.4, no OffscreenCanvas either. */
for (const missing of [[], ["filter"], ["filter", "OffscreenCanvas"]]) {
  test(`what is hidden is not in the exported pixels, ${missing.length ? `without ${missing.join(" and ")}` : "with canvas filters"}`, async ({
    page,
    context,
  }) => {
    await page.addInitScript((names) => {
      for (const name of names) {
        Reflect.deleteProperty(CanvasRenderingContext2D.prototype, name);
        Reflect.deleteProperty(window, name);
      }
    }, missing);
    await openNoise(page);
    await page.getByRole("button", { name: "Share", exact: true }).click();
    await page.getByRole("button", { name: "Create link" }).click();
    const byLink = await context.newPage();
    await byLink.goto(await page.getByLabel("Share link").inputValue());

    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "HTML player" }).click();
    const file = await context.newPage();
    await file.setContent(await readFile(await (await download).path(), "utf8"));

    for (const player of [byLink, file]) {
      const seen = await traces(player);
      expect(seen["the rest"]).toBeGreaterThan(150);
      for (const [name] of boxes) expect.soft(seen[name], name).toBeLessThan(30);
    }
  });
}

test("a Gist cancelled while the demo is being packed is not published", async ({ page }) => {
  let sent = 0;
  await page.route("https://api.github.com/gists", (r) => {
    sent++;
    return r.fulfill({ status: 201, json: { id: "0123456789abcdef0123" } });
  });
  await openNoise(page);
  await page.getByRole("button", { name: "Share", exact: true }).click();
  await page.getByLabel("GitHub token").fill("ghp_test");
  // The picture takes its time to encode.
  await page.evaluate(() => {
    const encode = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function (...args) {
      (window as unknown as { finish: () => void }).finish = () => encode.apply(this, args);
    };
  });
  await page.getByRole("button", { name: "Publish" }).click();
  await page.waitForFunction(() => "finish" in window);
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.evaluate(() => (window as unknown as { finish: () => void }).finish());
  await expect(page.getByText("Cancelled.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Publish" })).toBeEnabled();
  await expect(page.getByLabel("Gist link")).toHaveCount(0);
  expect(sent).toBe(0);
});

test("a camera allowed while the recording is paused waits for it", async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as { allow: () => void; cameras: MediaRecorder[] };
    w.cameras = [];
    const ask = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    const allowed = new Promise<void>((resolve) => {
      w.allow = resolve;
    });
    navigator.mediaDevices.getUserMedia = async (c) => {
      await allowed;
      const stream = await ask(c);
      const start = MediaRecorder.prototype.start;
      MediaRecorder.prototype.start = function (ms) {
        if (this.stream === stream) w.cameras.push(this);
        start.call(this, ms);
      };
      return stream;
    };
  });
  await page.goto("./#/record");
  await page.getByLabel(/Record my camera too/).check();
  await page.getByRole("button", { name: "Start recording" }).click();
  await page.getByRole("button", { name: "Pause" }).click();
  await page.evaluate(() => (window as unknown as { allow: () => void }).allow());
  const state = () =>
    page.evaluate(
      () => (window as unknown as { cameras: MediaRecorder[] }).cameras.map((r) => r.state)[0],
    );
  await expect(page.getByLabel("Camera preview")).toBeVisible();
  expect(await state()).toBe("paused");
  await page.getByRole("button", { name: "Resume" }).click();
  expect(await state()).toBe("recording");
});
