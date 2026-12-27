import { describe, expect, it } from "bun:test";
import { emptyDemo, newStep, type Step } from "./demo";
import { mergeProjects, replaceSteps } from "./merge";
import type { Project } from "./store";

const step = (id: string, extra: Partial<Step> = {}) => newStep("a", { id, title: id, ...extra });
const base: Project = {
  id: "p",
  demo: { ...emptyDemo("Mine"), steps: [step("one"), step("two"), step("three")] },
  frames: [],
  recording: null,
  createdAt: 1,
  updatedAt: 1,
};
const spot = (x: number) => ({ x, y: 0.1, w: 0.1, h: 0.1, style: "blur" as const });

/** The project with its demo changed, as read back from the browser's storage. */
const edit = (fn: (d: Project["demo"]) => Partial<Project["demo"]>): Project =>
  structuredClone({ ...base, demo: { ...base.demo, ...fn(base.demo) } });
const steps = (fn: (s: Step[]) => Step[]) => edit((d) => ({ steps: fn(d.steps) }));
const change = (id: string, extra: Partial<Step>) =>
  steps((l) => l.map((s) => (s.id === id ? { ...s, ...extra } : s)));

function merge(mine: Project, theirs: Project, from = base) {
  let clash = false;
  const { demo, frames } = mergeProjects(from, mine, theirs, () => {
    clash = true;
  });
  return { demo, frames, clash, ids: demo.steps.map((s) => s.id).join() };
}

describe("two tabs that edited one project", () => {
  it("keep the title of one and the step of the other", () => {
    const a = edit(() => ({ title: "From the first tab" }));
    const b = change("two", { body: "From the second tab" });
    for (const m of [merge(a, b), merge(b, a)]) {
      expect(m.demo.title).toBe("From the first tab");
      expect(m.demo.steps[1]?.body).toBe("From the second tab");
      expect(m.clash).toBe(false);
    }
  });

  it("keep both fields of one step, and every blur drawn on it", () => {
    const from = change("two", { redactions: [spot(0.1)] });
    const on = (extra: Partial<Step>) => ({
      ...from,
      demo: { ...from.demo, steps: from.demo.steps.map((s) => ({ ...s, ...extra })) },
    });
    const m = merge(
      on({ title: "New", redactions: [spot(0.1), spot(0.3)] }),
      on({ body: "Text", redactions: [spot(0.5)] }),
      from,
    );
    expect(m.demo.steps[1]).toMatchObject({ title: "New", body: "Text" });
    // The first was removed in one tab; each tab drew one.
    expect(m.demo.steps[1]?.redactions).toEqual([spot(0.3), spot(0.5)]);
    expect(m.clash).toBe(false);
  });

  it("say so when both changed the same value, and keep mine", () => {
    const m = merge(change("one", { title: "Mine" }), change("one", { title: "Theirs" }));
    expect(m.demo.steps[0]?.title).toBe("Mine");
    expect(m.clash).toBe(true);
    const twice = change("one", { title: "The same" });
    expect(merge(twice, structuredClone(twice)).clash).toBe(false);
  });

  it("keep steps added, moved and removed on either side", () => {
    const added = steps((l) => [l[0] as Step, step("new"), ...l.slice(1)]);
    const moved = steps((l) => l.toReversed());
    const removed = steps((l) => l.slice(0, 2));
    expect(merge(added, moved).ids).toBe("three,two,one,new");
    expect(merge(moved, added).ids).toBe("three,two,one,new");
    expect(merge(added, removed).ids).toBe("one,new,two");
    expect(merge(removed, added).ids).toBe("one,new,two");
  });

  it("do not remove a step the other tab was working on", () => {
    const removed = steps((l) => l.slice(0, 2));
    const worked = change("three", { body: "Just written" });
    expect(merge(removed, worked).ids).toBe("one,two,three");
    expect(merge(worked, removed).ids).toBe("one,two,three");
  });

  it("keep the screenshots both added", () => {
    const frame = (id: string) => ({
      ...{ id, asset: id, time: 0, diff: null, pinned: true, width: 1, height: 1 },
    });
    const m = merge({ ...base, frames: [frame("f1")] }, { ...base, frames: [frame("f2")] });
    expect(m.frames.map((f) => f.id).sort()).toEqual(["f1", "f2"]);
  });

  it("do not take another order of the keys for an edit", () => {
    const { x, ...rest } = spot(0.1);
    const from = change("one", { redactions: [spot(0.1)] });
    const reordered = change("one", { redactions: [{ ...rest, x }] });
    const m = merge(reordered, change("one", { redactions: [spot(0.4)] }), from);
    expect(m.demo.steps[0]?.redactions).toEqual([spot(0.4)]);
  });
});

it("steps made from the demo as it was replace those, not what was added or edited since", () => {
  const before = [step("one"), step("two")];
  const now = [step("one"), step("two", { body: "edited" }), step("three")];
  const ids = (l: Step[]) => l.map((s) => s.id);
  expect(ids(replaceSteps(now, before, [step("made")]))).toEqual(["made", "two", "three"]);
  expect(ids(replaceSteps(before, before, [step("made")]))).toEqual(["made"]);
});
