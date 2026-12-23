import { describe, expect, it } from "bun:test";
import { toWebVtt } from "llm-connect";
import { parseDemo } from "../model/demo";
import * as tour from "./tour";

const { subtitleCues, timeline } = tour;

function demo(input: unknown) {
  const res = parseDemo(input);
  if (!res.ok) throw new Error(res.error);
  return res.demo;
}

describe("subtitleCues", () => {
  it("times each step's text from the camera's arrival to the cut", () => {
    const d = demo({
      intro: { title: "Hi" },
      steps: [
        { image: "a", title: "Open settings", body: "Everything lives here." },
        { image: "a" },
        { image: "a", body: "Save." },
      ],
    });
    const shots = timeline(d).shots;
    const cues = subtitleCues(d);
    expect(cues.map((c) => c.text)).toEqual(["Open settings\nEverything lives here.", "Save."]);
    const first = shots[1];
    expect(cues[0]?.start).toBeCloseTo((first?.start ?? 0) + 0.8);
    expect(cues[0]?.end).toBeCloseTo((first?.start ?? 0) + (first?.duration ?? 0));
    expect(toWebVtt({ segments: cues })).toStartWith("WEBVTT\n\n00:00:03.400 --> ");
  });
});

describe("languages written without spaces", () => {
  const text = "設定ページを開いて、請求書の一覧から先月の請求書をダウンロードします。";

  it("gives a long sentence the time it takes to read", () => {
    const steps = [{ image: "a", body: text }];
    const shot = timeline(demo({ steps })).shots[0];
    expect(shot?.duration).toBeGreaterThan(5);
  });

  it("wraps it instead of running off the picture", () => {
    const ctx = { measureText: (s: string) => ({ width: [...s].length }) as TextMetrics };
    const lines = tour.wrap(ctx, text, 12);
    expect(Math.max(...lines.map((l) => [...l].length))).toBeLessThanOrEqual(12);
    expect(lines.join("")).toBe(text);
    expect(tour.wrap(ctx, "Open https://example.com/a/very/long/path now", 12)[0]).toBe(
      "Open https:/",
    );
    expect(tour.wrap(ctx, "Open the page", 9)).toEqual(["Open the", "page"]);
    // A long Latin word inside a Japanese sentence.
    const mixed = `設定${"a".repeat(90)}を開く`;
    const cut = tour.wrap(ctx, mixed, 12);
    expect(Math.max(...cut.map((l) => [...l].length))).toBeLessThanOrEqual(12);
    expect(cut.join("")).toBe(mixed);
  });
});
