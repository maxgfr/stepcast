import { describe, expect, it } from "bun:test";
import before from "../../e2e/fixtures/storage-before-sync.json";
import type { Held, Project } from "../model/store";
import {
  type DemoRecord,
  hasFilm,
  isReadable,
  keyOf,
  labelOf,
  mergeRecord,
  sameRecord,
  toRecord,
  toStored,
} from "./records";

const [TOUR, INVOICE] = before.projects as unknown as [Project, Project];
const picture = (project: Project): string => project.frames[0]?.asset ?? "";

/** The project as the version before stored it, with `change` made to it. */
function held(project: Project, change: (p: Project) => void = () => {}): Held {
  const copy = structuredClone(project);
  change(copy);
  const blob = new Blob(["pixels"], { type: "image/png" });
  return { project: copy, images: new Map([[picture(project), blob]]) };
}
const record = (project: Project, change?: (p: Project) => void) =>
  toRecord(held(project, change)) as DemoRecord;
const key = keyOf(INVOICE.id);
const step = (p: Project, i: number) => p.demo.steps[i] as Project["demo"]["steps"][number];

describe("a demo as devices share it", () => {
  it("has its pictures, and none of the files that stay on the device", () => {
    const shared = record(TOUR, (p) => {
      p.camera = { key: "camera", offset: 1 };
      p.hereOnly = "github me/data";
    });
    expect(Object.keys(shared.project).sort()).toEqual([
      "createdAt",
      "demo",
      "frames",
      "id",
      "updatedAt",
    ]);
    expect(Object.keys(shared.images)).toEqual([picture(TOUR)]);
    expect(isReadable(keyOf(TOUR.id), shared)).toBe(true);
  });

  it("goes back in place next to the recording and the camera of this device", () => {
    const here = held(TOUR, (p) => {
      p.camera = { key: "camera", offset: 1 };
    }).project;
    expect(toStored(record(TOUR), here).project).toEqual(here);
    const { recording, camera } = toStored(record(TOUR), undefined).project;
    expect([recording, camera]).toEqual([null, undefined]);
    expect([hasFilm(here), hasFilm(INVOICE)]).toEqual([true, false]);
  });

  it("is read when an older version made it", () => {
    const old = record(INVOICE, (p) => {
      const demo = p.demo as unknown as Record<string, unknown>;
      delete demo.language;
      demo.theme = { accent: "#6d5efc" };
      demo.narration = null;
      Object.assign(step(p, 0), { voice: { start: 0, end: 2 } });
      Object.assign(p, { narration: { key: "narration", offset: 0, duration: 2 } });
    });
    expect(isReadable(key, old)).toBe(true);
    expect(old.project).not.toHaveProperty("narration");
    // Nothing is made up, nor taken out.
    expect(old.project.demo).not.toHaveProperty("language");
    expect(old.project.demo.steps[0]).toHaveProperty("voice");
  });

  it("is left alone when it is damaged, rather than completed", () => {
    const damages: ((p: Project) => void)[] = [
      (p) => Reflect.deleteProperty(p.demo, "title"),
      (p) => Reflect.deleteProperty(p.demo, "steps"),
      (p) => Reflect.deleteProperty(step(p, 0), "redactions"),
      (p) => Reflect.deleteProperty(p, "updatedAt"),
      (p) => {
        step(p, 1).id = step(p, 0).id;
      },
      (p) => {
        step(p, 1).id = "";
      },
      (p) => {
        p.frames.push(...structuredClone(p.frames));
      },
      (p) => {
        step(p, 1).image = "missing";
      },
      (p) => {
        p.id = "another";
      },
      (p) => Object.assign(p, { frames: null }),
      (p) => Object.assign(p, { demo: null }),
    ];
    for (const damage of damages)
      expect(isReadable(key, record(INVOICE, damage)), damage.toString()).toBe(false);
    for (const value of [
      undefined,
      null,
      1,
      {},
      { project: null },
      { ...record(INVOICE), more: 1 },
    ])
      expect(isReadable(key, value)).toBe(false);
    expect(labelOf(record(INVOICE))).toBe("Send an invoice");
    expect(labelOf({ project: null })).toBeUndefined();
  });

  it("is the same whatever the order of its fields, and not with another picture", () => {
    const { images, project } = record(INVOICE);
    const { id, ...rest } = project;
    expect(sameRecord({ images, project: { ...rest, id } }, { project, images })).toBe(true);
    expect(sameRecord({ project, images: {} }, { project, images })).toBe(false);
    expect(sameRecord(undefined, { project, images })).toBe(false);
    expect(sameRecord(undefined, undefined)).toBe(true);
  });
});

describe("a demo edited on two devices", () => {
  const base = record(INVOICE);
  const at = INVOICE.updatedAt;

  it("has the edits of both, and the pictures both added", () => {
    const mine = record(INVOICE, (p) => {
      step(p, 0).title = "Mine";
      p.updatedAt = at + 10;
    });
    const theirs = record(INVOICE, (p) => {
      step(p, 1).body = "Theirs";
      p.frames.push({
        ...structuredClone(p.frames[0] as never as object),
        id: "f2",
        asset: "a2",
      } as never);
      p.demo.steps.push({ ...structuredClone(step(p, 1)), id: "s3", image: "a2" });
      p.updatedAt = at + 20;
    });
    theirs.images.a2 = new Blob(["more"], { type: "image/webp" });
    const merged = mergeRecord(key, base, mine, theirs);
    expect(merged?.project.demo.steps.map((s) => [s.title, s.body])).toEqual([
      ["Mine", "They live here"],
      ["Send it", "Theirs"],
      ["Send it", "Theirs"],
    ]);
    expect(Object.keys(merged?.images ?? {}).sort()).toEqual([picture(INVOICE), "a2"].sort());
    expect(merged?.project.updatedAt).toBe(at + 21);
    expect(sameRecord(mergeRecord(key, base, theirs, mine), merged)).toBe(true);
  });

  it("is not merged when both changed the same thing", () => {
    const titled = (title: string) =>
      record(INVOICE, (p) => {
        p.demo.title = title;
      });
    expect(mergeRecord(key, base, titled("One"), titled("Two"))).toBeUndefined();
  });

  it("is not merged when a step that both got from a file was changed on one of them since", () => {
    const from = record(INVOICE, (p) => {
      p.demo.steps.pop();
    });
    const edited = record(INVOICE, (p) => {
      step(p, 1).title = "Edited since";
    });
    expect(mergeRecord(key, from, record(INVOICE), edited)).toBeUndefined();
    expect(mergeRecord(key, from, edited, record(INVOICE))).toBeUndefined();
    const other = record(INVOICE, (p) => {
      p.demo.title = "Titled";
    });
    expect(mergeRecord(key, from, record(INVOICE), other)?.project.demo.steps).toHaveLength(2);
  });

  it("is not merged when both changed the same box, which has no name to tell it by", () => {
    const at = { x: 0.1, y: 0.1, w: 0.2, h: 0.1 };
    const text = { ...at, text: "Acme", color: "#000", bg: "#fff" };
    const boxed = (textEdits: object[], redactions: object[] = []) =>
      record(INVOICE, (p) => {
        Object.assign(step(p, 0), { textEdits, redactions });
      });
    const [renamed, moved] = [
      { ...text, text: "Globex" },
      { ...text, x: 0.5 },
    ];
    const blur = { ...at, style: "blur" };
    const merge = (from: DemoRecord, mine: DemoRecord, theirs: DemoRecord) => {
      const merged = mergeRecord(key, from, mine, theirs);
      return merged && step(merged.project as Project, 0);
    };
    expect(merge(boxed([text]), boxed([renamed]), boxed([moved]))).toBeUndefined();
    // Compatible: the same change, a change on one side, two boxes, one more on each side.
    expect(merge(boxed([text]), boxed([moved]), boxed([moved], [blur]))?.textEdits).toEqual([
      moved,
    ] as never);
    expect(merge(boxed([text]), boxed([renamed]), boxed([text], [blur]))?.textEdits).toEqual([
      renamed,
    ] as never);
    const second = { ...text, y: 0.9 };
    expect(
      merge(
        boxed([text, second]),
        boxed([renamed, second]),
        boxed([text, { ...second, text: "Two" }]),
      )?.textEdits,
    ).toHaveLength(2);
    expect(merge(boxed([]), boxed([renamed]), boxed([moved]))?.textEdits).toHaveLength(2);
  });

  it("gets back the pictures this device lost, and keeps its edits", () => {
    const lost = record(INVOICE, (p) => {
      p.demo.title = "Later";
    });
    lost.images = {};
    const { project, images } = mergeRecord(key, undefined, lost, base) as DemoRecord;
    expect([project.demo.title, Object.keys(images)]).toEqual(["Later", [picture(INVOICE)]]);
    const broken = record(INVOICE, (p) => Object.assign(p, { frames: null }));
    expect(mergeRecord(key, undefined, broken, base)).toBeUndefined();
  });

  it("is never made of two that have nothing in common", () => {
    const mine = record(INVOICE, (p) => {
      step(p, 0).title = "Mine";
    });
    expect(mergeRecord(key, undefined, mine, base)).toBeUndefined();
    const other = record(INVOICE, (p) => {
      p.createdAt++;
      p.demo.description = "Another demo";
    });
    expect(mergeRecord(key, base, mine, other)).toBeUndefined();
  });

  it("with the same content is the last one stored", () => {
    const later = record(INVOICE, (p) => {
      p.updatedAt = at + 5;
    });
    expect(mergeRecord(key, undefined, later, base)).toBe(later);
    expect(mergeRecord(key, undefined, base, later)).toBe(later);
  });
});
