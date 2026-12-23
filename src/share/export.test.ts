import { describe, expect, it } from "bun:test";
import { emptyDemo, newStep } from "../model/demo";
import { exportJson } from "./export";

describe("exportJson", () => {
  it("does not make a file without one of its screenshots", async () => {
    const demo = { ...emptyDemo("Mine"), steps: [newStep("a", { title: "Open settings" })] };
    await expect(exportJson(demo, async () => null)).rejects.toThrow("Open settings");
  });
});
