/**
 * A demo as devices share it: one record each, the project with the pictures it uses, so that it
 * never comes without them.
 *
 * The recording and the camera stay on the device that made them: a minute of video is more than
 * most storages take.
 */
import { z } from "zod";
import { boxSchema, demoSchema } from "../model/demo";
import { mergeProjects, same } from "../model/merge";
import { type Held, imageKeys, type Project } from "../model/store";

/** `narration`: recorded by an older version, which kept the voice. */
const LOCAL = ["recording", "camera", "narration", "hereOnly"] as const;

export type SharedProject = Omit<Project, "recording" | "camera" | "hereOnly">;
export interface DemoRecord {
  project: SharedProject;
  /** By blob key. A key is made for one picture, and never used for another. */
  images: Record<string, Blob>;
}

const PREFIX = "project/";
export const keyOf = (id: unknown): string => PREFIX + String(id);
export const idOf = (key: string): string => key.slice(PREFIX.length);
export const isKnown = (key: string): boolean =>
  key.startsWith(PREFIX) && key.length > PREFIX.length;

/** What is stored, as it is shared. What makes no sense stays so: `isReadable` says it. */
export function toRecord({ project, images }: Held): unknown {
  const shared: Record<string, unknown> = { ...project };
  for (const field of LOCAL) delete shared[field];
  return {
    project: shared,
    images: Object.fromEntries([...images].sort(([a], [b]) => (a < b ? -1 : 1))),
  };
}

/** What came, with the files that are only on this device. */
export function toStored({ project, images }: DemoRecord, here: Project | undefined): Held {
  const stored: Record<string, unknown> = { ...project, recording: null };
  for (const field of LOCAL) {
    const mine = (here as Record<string, unknown> | undefined)?.[field];
    if (field !== "hereOnly" && mine !== undefined) stored[field] = mine;
  }
  return { project: stored as unknown as Project, images: new Map(Object.entries(images)) };
}

/** The other devices do not have these files. */
export const hasFilm = (project: Project): boolean => !!(project.recording || project.camera);

const id = z.string().min(1);
const projectSchema = z.object({
  id,
  demo: demoSchema,
  frames: z.array(
    z.object({
      id,
      asset: id,
      time: z.number(),
      diff: boxSchema.nullable(),
      pinned: z.boolean(),
      width: z.number(),
      height: z.number(),
    }),
  ),
  createdAt: z.number(),
  updatedAt: z.number(),
});

/** Demos made by an older version have none of these two. */
const LATER = ["language", "frame"];

/** Whether the schema had to make something up. */
function lacks(read: unknown, given: unknown): boolean {
  if (typeof read !== "object" || read === null) return false;
  return Object.entries(read).some(([key, value]) => {
    const there = (given as Record<string, unknown>)[key];
    return there === undefined ? !LATER.includes(key) : lacks(value, there);
  });
}

const distinct = (list: { id: string }[]) =>
  new Set(list.map((x) => x.id)).size === list.length && list.every((x) => x.id !== "");

/**
 * Whether it is a demo with all of its pictures, that this version can show. Fields it does not know
 * are fine: every edit keeps them.
 */
export function isReadable(key: string, value: unknown): value is DemoRecord {
  if (typeof value !== "object" || value === null) return false;
  const { project, images, ...unknown } = value as Record<string, unknown>;
  const read = projectSchema.safeParse(project);
  return (
    read.success &&
    Object.keys(unknown).length === 0 &&
    !lacks(read.data, project) &&
    read.data.id === idOf(key) &&
    distinct(read.data.frames) &&
    distinct(read.data.demo.steps) &&
    typeof images === "object" &&
    images !== null &&
    imageKeys(project).every((k) => (images as Record<string, unknown>)[k] instanceof Blob)
  );
}

export function labelOf(value: unknown): string | undefined {
  const demo = (value as Partial<DemoRecord> | null)?.project?.demo as unknown;
  const title = (demo as { title?: unknown } | undefined)?.title;
  return typeof title === "string" ? title || "Untitled demo" : undefined;
}

export const dateOf = (key: string, value: unknown): number =>
  isReadable(key, value)
    ? value.project.updatedAt
    : // Written by a later version: the more recent of the two. It is then left alone here.
      Number.MAX_SAFE_INTEGER / 2;

const undated = ({ updatedAt: _, ...rest }: SharedProject) => rest;

/** Pictures are compared by their keys: what is under one never changes. */
export function sameRecord(a: unknown, b: unknown): boolean {
  if (!a || !b) return !a && !b;
  const [mine, theirs] = [a as DemoRecord, b as DemoRecord];
  const pictures = (r: DemoRecord) =>
    Object.entries(r.images).map(([key, blob]) => [key, blob?.size, blob?.type]);
  return same(mine.project, theirs.project) && same(pictures(mine).sort(), pictures(theirs).sort());
}

const LAYERS = ["redactions", "highlights", "textEdits"] as const;

/**
 * A box has no name: one that both sides changed would be there twice, once as each made it.
 * Whether it is the same one cannot be told for sure: then it is not decided here.
 */
function sameBoxChanged(base: DemoRecord, mine: DemoRecord, theirs: DemoRecord): boolean {
  const has = (list: unknown[], box: unknown) => list.some((other) => same(other, box));
  const stepOf = (record: DemoRecord, id: string) =>
    record.project.demo.steps.find((s) => s.id === id);
  return base.project.demo.steps.some((step) => {
    const [here, there] = [stepOf(mine, step.id), stepOf(theirs, step.id)];
    if (!here || !there) return false;
    return LAYERS.some((layer) => {
      const only = (list: unknown[], other: unknown[]) =>
        list.some((box) => !has(step[layer], box) && !has(other, box));
      const [m, t] = [here[layer], there[layer]];
      return (
        only(m, t) && only(t, m) && step[layer].some((box: unknown) => !has(m, box) && !has(t, box))
      );
    });
  });
}

/** A demo that lost pictures here, with those of its other version. `undefined` when some lack still. */
function repaired(key: string, mine: unknown, theirs: DemoRecord): DemoRecord | undefined {
  const { project, images } = mine as DemoRecord;
  const whole = { project, images: { ...images } };
  for (const k of imageKeys(project)) {
    const blob = images[k] ?? theirs.images[k];
    if (blob) whole.images[k] = blob;
  }
  return isReadable(key, whole) ? whole : undefined;
}

/**
 * One demo edited on two devices: the edits of both, as between two tabs. `undefined` when they
 * changed the same thing, or have no version in common: the last one shows, and the other is set
 * aside whole.
 */
export function mergeRecord(
  key: string,
  base: unknown,
  mine: unknown,
  theirs: unknown,
): DemoRecord | undefined {
  if (!isReadable(key, theirs)) return undefined;
  if (!isReadable(key, mine)) return repaired(key, mine, theirs);
  const as = (one: DemoRecord) => one.project as Project;
  if (same(undated(mine.project), undated(theirs.project)))
    return mine.project.updatedAt > theirs.project.updatedAt ? mine : theirs;
  if (!isReadable(key, base) || mine.project.createdAt !== theirs.project.createdAt)
    return undefined;

  let clash = false;
  const project = mergeProjects(as(base), as(mine), as(theirs), () => {
    clash = true;
  });
  if (clash || sameBoxChanged(base, mine, theirs)) return undefined;
  // Later than both, and the same whichever device works it out.
  project.updatedAt = Math.max(mine.project.updatedAt, theirs.project.updatedAt) + 1;
  const images: Record<string, Blob> = {};
  for (const k of imageKeys(project).sort()) {
    const blob = theirs.images[k] ?? mine.images[k];
    if (blob) images[k] = blob;
  }
  const merged = { project, images };
  return isReadable(key, merged) ? merged : undefined;
}
