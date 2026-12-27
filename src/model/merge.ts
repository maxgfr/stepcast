/**
 * Two tabs edited the same project: both versions as one. Each is compared with
 * the version it was made from, so what only one side changed is that side's,
 * down to the field of a step and the box on its picture. Where both changed
 * the same value, `mine` wins and `clash` is called.
 */
import type { Demo, Step } from "./demo";
import type { Project } from "./store";

type Merge<T> = (base: T, mine: T, theirs: T, clash: () => void) => T;

/** A value as text, whatever the order its keys were written in. */
const text = (x: unknown): string =>
  JSON.stringify(x, (_, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v,
  );

export const same = (a: unknown, b: unknown): boolean => a === b || text(a) === text(b);

function value<T>(base: T, mine: T, theirs: T, clash: () => void): T {
  if (same(mine, base)) return theirs;
  if (!same(theirs, base) && !same(theirs, mine)) clash();
  return mine;
}

/** Each field on its own: as one value, or as `how` says. */
function fields<T extends object>(how: { [K in keyof T]?: Merge<T[K]> } = {}): Merge<T> {
  return (base, mine, theirs, clash) => {
    const out = { ...theirs };
    for (const key of Object.keys({ ...theirs, ...mine }) as (keyof T)[])
      out[key] = (how[key] ?? value)(base[key], mine[key], theirs[key], clash);
    return out;
  };
}

/** A card that either side may have added or removed. */
function part<T extends object | null>(base: T, mine: T, theirs: T, clash: () => void): T {
  if (!base || !mine || !theirs) return value(base, mine, theirs, clash);
  return fields<T & object>()(base, mine, theirs, clash);
}

/** One taken out on a side is out, unless the other side changed it since. */
function list<T>(key: (x: T) => string, each: Merge<T>): Merge<T[]> {
  return (base, mine, theirs, clash) => {
    const byKey = (l: T[]) => new Map(l.map((x) => [key(x), x]));
    const [b, m, t] = [byKey(base), byKey(mine), byKey(theirs)];
    const order = (l: T[]) => l.map(key).filter((k) => b.has(k) && m.has(k) && t.has(k));
    const moved = !same(order(mine), order(base));
    if (moved && !same(order(theirs), order(base)) && !same(order(theirs), order(mine))) clash();
    const keys = (moved ? mine : theirs).map(key);
    // What the other side added goes after what it was put after.
    let last = -1;
    for (const k of (moved ? theirs : mine).map(key)) {
      if (!keys.includes(k)) keys.splice(last + 1, 0, k);
      last = keys.indexOf(k);
    }
    return keys.flatMap((k) => {
      const [was, here, there] = [b.get(k), m.get(k), t.get(k)];
      if (here && there) {
        // Both got it from elsewhere, a file for example: nothing tells which of the two is newer.
        if (!was && !same(here, there)) clash();
        return [each(was ?? there, here, there, clash)];
      }
      const left = (here ?? there) as T;
      return was && same(was, left) ? [] : [left];
    });
  };
}

/** Boxes have no id: one that changed is another one, so what either side drew is kept. */
const boxes = <T>(): Merge<T[]> => list<T>(text, value);
const id = (x: { id: string }) => x.id;

/** Steps made from the demo as it was `before`: what was added or edited since is left after them. */
export const replaceSteps = (now: Step[], before: Step[], made: Step[]): Step[] => [
  ...made,
  ...now.filter((s) => !before.some((b) => same(b, s))),
];

const demo = fields<Demo>({
  theme: part,
  intro: part,
  outro: part,
  steps: list<Step>(
    id,
    fields<Step>({ redactions: boxes(), highlights: boxes(), textEdits: boxes() }),
  ),
});

export const mergeProjects: Merge<Project> = (base, mine, theirs, clash) => ({
  ...theirs,
  demo: demo(base.demo, mine.demo, theirs.demo, clash),
  frames: list<Project["frames"][number]>(id, value)(
    base.frames,
    mine.frames,
    theirs.frames,
    clash,
  ),
});
