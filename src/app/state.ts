/**
 * The open project: one signal for the project, object URLs for its blobs,
 * edits saved to IndexedDB shortly after they happen, and an undo history.
 */
import { batch, computed, signal } from "@preact/signals";
import type { CapturedFrame } from "../capture/recorder";
import type { SideTake } from "../capture/side";
import { type Demo, emptyDemo, newId, newStep, parseDemo, type Step } from "../model/demo";
import { mergeProjects, same } from "../model/merge";
import {
  deleteProject,
  type Frame,
  getBlob,
  getProject,
  imageKeys,
  type Project,
  putBlob,
  replaceProjects,
  type SideFile,
  saveProject,
  updateProject,
} from "../model/store";
import { sync } from "../sync/switch";
import { toast } from "./ui";

export const project = signal<Project | null>(null);
export const selectedStep = signal<string | null>(null);
export const saveError = signal<string | null>(null);

const urls = new Map<string, string>();
export const assetVersion = signal(0);

/** Object URL of one of the open project's blobs ("" until it has loaded). */
export function assetUrl(key: string): string {
  void assetVersion.value;
  return urls.get(key) ?? "";
}

async function loadAssets(p: Project): Promise<void> {
  const keys = new Set([...p.frames.map((f) => f.asset), ...p.demo.steps.map((s) => s.image)]);
  for (const key of keys) {
    if (urls.has(key)) continue;
    const blob = await getBlob(p.id, key);
    if (blob) urls.set(key, URL.createObjectURL(blob));
  }
  assetVersion.value++;
}

function releaseAssets(): void {
  for (const u of urls.values()) URL.revokeObjectURL(u);
  urls.clear();
}

export async function addAsset(projectId: string, blob: Blob, key = newId("a")): Promise<string> {
  await putBlob(projectId, key, blob);
  urls.set(key, URL.createObjectURL(blob));
  assetVersion.value++;
  return key;
}

/** One of the open project's pictures, to export. */
export async function getAssetBlob(key: string): Promise<Blob | null> {
  const p = project.value;
  if (!p) return null;
  const url = urls.get(key);
  const held = await getBlob(p.id, key).catch((err) => {
    if (!url) throw err;
    return null;
  });
  if (held || !url) return held;
  // Deleted in another tab: this one still has the picture it shows.
  return fetch(url).then(
    (r) => r.blob(),
    () => null,
  );
}

function forgetHistory(): void {
  undoStack.length = 0;
  redoStack.length = 0;
  historySize.value = { undo: 0, redo: 0 };
}

/** False when it is not in this browser, "stay" when the open one has edits the user keeps. */
export async function openProject(id: string): Promise<boolean | "stay"> {
  await flushSave();
  const open = project.value;
  if (open?.id === id) return true;
  if (
    open &&
    unsaved &&
    saveError.value &&
    !window.confirm(
      `The last edits to "${open.demo.title}" are not saved: ${saveError.value} Open another demo and lose them?`,
    )
  )
    return "stay";
  await recovered;
  const p = await getProject(id);
  releaseAssets();
  forgetHistory();
  unsaved = false;
  saveError.value = null;
  project.value = known = p;
  selectedStep.value = p?.demo.steps[0]?.id ?? null;
  if (p) await loadAssets(p);
  return p !== null;
}

export function closeProject(): void {
  project.value = null;
  unsaved = false;
  releaseAssets();
}

export async function removeProject(id: string): Promise<void> {
  if (project.value?.id === id) closeProject();
  await deleteProject(id);
  channel?.postMessage(id);
  // It may have made the room the open project was waiting for.
  void flushSave();
}

/**
 * A project is written blob by blob: when one fails (the origin's storage has
 * one quota for all that is on it, and may be full), the ones
 * already written are removed rather than left with no project to find them.
 */
async function discardOnFailure(id: string, make: () => Promise<string>): Promise<string> {
  try {
    return await make();
  } catch (err) {
    await deleteProject(id).catch(() => undefined);
    throw err;
  }
}

export async function createProject(
  title: string,
  frames: CapturedFrame[],
  recording: Blob | null,
  asSteps = false,
  sides: { camera?: SideTake | null } = {},
): Promise<string> {
  const id = newId("p");
  return discardOnFailure(id, async () => {
    const stored: Frame[] = [];
    for (const f of frames) {
      const asset = newId("a");
      await putBlob(id, asset, f.blob);
      stored.push({
        id: newId("f"),
        asset,
        time: f.time,
        diff: f.diff,
        pinned: f.pinned,
        width: f.width,
        height: f.height,
      });
    }
    let rec: string | null = null;
    if (recording) {
      rec = "recording";
      await putBlob(id, rec, recording);
    }
    let camera: SideFile | null = null;
    if (sides.camera) {
      camera = { key: "camera", offset: sides.camera.offset };
      await putBlob(id, camera.key, sides.camera.blob);
    }
    const demo = emptyDemo(title);
    if (asSteps) demo.steps = stored.map((f) => newStep(f.asset, { time: f.time }));
    const now = Date.now();
    await saveProject({
      id,
      demo,
      frames: stored,
      recording: rec,
      camera,
      createdAt: now,
      updatedAt: now,
    });
    return id;
  });
}

/** Adds captured frames to the open project (after a video import, for instance). */
export async function addFrames(frames: CapturedFrame[]): Promise<Frame[]> {
  const id = project.value?.id;
  if (!id) return [];
  const added: Frame[] = [];
  for (const f of frames) {
    const asset = await addAsset(id, f.blob);
    added.push({
      id: newId("f"),
      asset,
      time: f.time,
      diff: f.diff,
      pinned: f.pinned,
      width: f.width,
      height: f.height,
    });
  }
  // As it is now: it may have been edited while the pictures were stored.
  const p = project.value;
  if (p?.id !== id) return [];
  project.value = { ...p, frames: [...p.frames, ...added] };
  scheduleSave();
  return added;
}

// --- Saving ---------------------------------------------------------------

/** The origin's quota, shared by all that is on it, is used up. */
const storageFull = (err: unknown): boolean =>
  err instanceof DOMException && err.name === "QuotaExceededError";

const GONE = "it was deleted in another tab.";
const GONE_ANYWHERE = "it was deleted, in another tab or on another device.";
/** The open demo is not stored any more. The page still shows it. */
export const isGone = (): boolean => saveError.value === GONE || saveError.value === GONE_ANYWHERE;
const gone = () => (sync.isSetUp() ? GONE_ANYWHERE : GONE);

let saveTimer: ReturnType<typeof setTimeout> | undefined;
/** Edits made here that the browser has not stored yet. */
let unsaved = false;
/** The open project as this tab last read or wrote it: what its edits are compared with. */
let known: Project | null = null;
function scheduleSave(): void {
  unsaved = true;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => void flushSave(), 400);
}

let writing: Promise<void> = Promise.resolve();
/** Stores the edits made so far, one write after the other. */
export function flushSave(): Promise<void> {
  clearTimeout(saveTimer);
  writing = writing.then(write);
  return writing;
}

async function write(): Promise<void> {
  const mine = project.value;
  const base = known;
  if (!mine || !base || !unsaved) return;
  let clash = false;
  try {
    // Another tab may have written since: its edits stay, next to these.
    const held = await updateProject(mine.id, (theirs) =>
      mergeProjects(base, mine, theirs, () => {
        clash = true;
      }),
    );
    const now = project.value;
    if (now?.id !== mine.id) return;
    saveError.value = held ? null : gone();
    if (!held) return;
    // An edit made while this one was being written has its own save coming.
    if (now === mine) {
      unsaved = false;
      dropWaiting(mine.id);
    }
    known = held;
    channel?.postMessage(mine.id);
    if (clash)
      toast(
        `This demo was edited in another tab${sync.isSetUp() ? " or on another device" : ""} too: where both changed the same thing, this tab's version is kept.`,
        "info",
        8000,
      );
    if (!same(content(held), content(mine)))
      await show(now === mine ? held : mergeProjects(mine, now, held, () => {}));
  } catch (err) {
    saveError.value = storageFull(err)
      ? "storage for this site is full."
      : err instanceof Error
        ? err.message
        : "Could not save";
  }
}

const content = (p: Project) => [p.demo, p.frames];

/** The open project with another tab's edits in it. */
async function show(p: Project): Promise<void> {
  // Undoing would bring back the whole demo as it was before the other tab's edits.
  forgetHistory();
  project.value = p;
  await loadAssets(p).catch(() => undefined);
}

// --- Other tabs, and closing this one ----------------------------------------

/** Tells the other tabs which project was just written or deleted. */
const channel =
  typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("stepcast-projects");

const WAITING = "stepcast:waiting:";

function dropWaiting(id: string): void {
  try {
    localStorage.removeItem(WAITING + id);
  } catch {}
}

/** Edits left behind, with the version they were made from (absent before it was kept). */
type Left = Project & { base?: Project | null };

/** Closing in the middle of a write loses it: a synchronous copy waits for the next opening. */
function leave(): void {
  const p = project.value;
  if (!p || !unsaved || isGone()) return;
  try {
    const left: Left = { ...p, updatedAt: Date.now(), base: known };
    localStorage.setItem(WAITING + p.id, JSON.stringify(left));
  } catch {}
  void flushSave();
}

/** Stores the edits a closing page left behind, next to what other tabs stored since. */
async function recover(): Promise<void> {
  try {
    const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i) ?? "");
    for (const key of keys.filter((k) => k.startsWith(WAITING))) {
      const left = JSON.parse(localStorage.getItem(key) ?? "null") as Left | null;
      const demo = parseDemo(left?.demo);
      const from = parseDemo(left?.base?.demo);
      if (left && demo.ok) {
        const mine = { ...left, demo: demo.demo };
        const id = key.slice(WAITING.length);
        const held = await updateProject(id, (theirs) => {
          const newer = theirs.updatedAt >= left.updatedAt;
          const base =
            left.base && from.ok ? { ...left.base, demo: from.demo } : newer ? mine : theirs;
          // Where both changed the same thing, the last one stays.
          return newer
            ? mergeProjects(base, theirs, mine, () => {})
            : mergeProjects(base, mine, theirs, () => {});
        });
        if (held) channel?.postMessage(id);
      }
      localStorage.removeItem(key);
    }
  } catch {}
}

/** Resolves once the edits left behind are back: read the projects after it. */
export const recovered: Promise<void> =
  typeof window === "undefined" ? Promise.resolve() : recover();

/** Another tab may have edited the open project: show its version rather than write over it. */
async function catchUp(): Promise<void> {
  const mine = project.value;
  // Deleted elsewhere, and perhaps back since: what was typed meanwhile goes in it.
  if (mine && unsaved && isGone()) void flushSave();
  if (!mine || unsaved) return;
  const p = await getProject(mine.id).catch(() => mine);
  if (project.value !== mine || unsaved) return;
  if (!p) {
    saveError.value = gone();
    return;
  }
  if (p !== mine && isGone()) saveError.value = null;
  known = p;
  if (!same(content(p), content(mine))) await show(p);
}

/** Counts what syncs changed, in this tab or another: the list of demos follows it. */
export const synced = signal(0);

function onSynced(ids: string[]): void {
  synced.value++;
  if (project.value && ids.includes(project.value.id)) void catchUp();
}

/** A sync wrote or deleted these projects. */
export function showSynced(ids: string[]): void {
  channel?.postMessage({ synced: ids });
  onSynced(ids);
}

/** The title of the open demo when the browser could not store its last edits. */
export const notStored = (): string | undefined =>
  unsaved && saveError.value && !isGone() ? project.value?.demo.title : undefined;

/** Stores the open demo again, once deleted elsewhere: as it is on screen, but for its recording. */
export async function keepProject(): Promise<void> {
  const open = project.value;
  if (!open) return;
  const images = new Map<string, Blob>();
  for (const key of imageKeys(open)) {
    const blob = await getAssetBlob(key);
    if (!blob) throw new Error("A picture of this demo is gone.");
    images.set(key, blob);
  }
  const mine = project.value;
  if (mine?.id !== open.id) return;
  // A screenshot was added meanwhile.
  if (imageKeys(mine).some((key) => !images.has(key))) return keepProject();
  const { hereOnly: _, camera: __, ...rest } = mine;
  const again: Project = { ...rest, recording: null, updatedAt: Date.now() };
  // It may have come back by itself.
  const written = await replaceProjects([open.id], (stored) =>
    stored.size > 0 ? undefined : new Map([[open.id, { project: again, images }]]),
  );
  if (!written) return catchUp();
  if (project.value?.id !== open.id) return;
  known = again;
  saveError.value = null;
  if (project.value === mine) {
    unsaved = false;
    dropWaiting(open.id);
  } else scheduleSave();
  project.value = { ...project.value, recording: null, camera: null };
  channel?.postMessage(open.id);
  sync.changed();
}

if (typeof window !== "undefined") {
  channel?.addEventListener("message", (e: MessageEvent<unknown>) => {
    if (e.data === project.value?.id) void catchUp();
    const ids = (e.data as { synced?: unknown } | null)?.synced;
    if (Array.isArray(ids)) onSynced(ids);
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") void flushSave();
    else void catchUp();
  });
  window.addEventListener("pagehide", leave);
  window.addEventListener("beforeunload", (e) => {
    if (unsaved && saveError.value) e.preventDefault();
  });
}

// --- Editing with undo ------------------------------------------------------

const undoStack: Demo[] = [];
const redoStack: Demo[] = [];
export const historySize = signal({ undo: 0, redo: 0 });
let lastPushAt = 0;
let lastPushTag = "";

/**
 * Replaces the demo. Edits with the same `tag` within a second merge into one
 * undo entry, so typing a title or dragging a box is undone in one step.
 */
export function updateDemo(fn: (d: Demo) => Demo, tag = ""): void {
  const p = project.value;
  if (!p) return;
  const now = Date.now();
  if (!tag || tag !== lastPushTag || now - lastPushAt > 1000) {
    undoStack.push(p.demo);
    if (undoStack.length > 100) undoStack.shift();
  }
  lastPushAt = now;
  lastPushTag = tag;
  redoStack.length = 0;
  historySize.value = { undo: undoStack.length, redo: 0 };
  project.value = { ...p, demo: fn(p.demo) };
  scheduleSave();
}

export function updateStep(id: string, fn: (s: Step) => Step, tag = ""): void {
  updateDemo(
    (d) => ({ ...d, steps: d.steps.map((s) => (s.id === id ? fn(s) : s)) }),
    tag ? `${id}:${tag}` : "",
  );
}

export function undo(): void {
  const p = project.value;
  const prev = undoStack.pop();
  if (!p || !prev) return;
  redoStack.push(p.demo);
  lastPushTag = "";
  batch(() => {
    historySize.value = { undo: undoStack.length, redo: redoStack.length };
    project.value = { ...p, demo: prev };
  });
  scheduleSave();
}

export function redo(): void {
  const p = project.value;
  const next = redoStack.pop();
  if (!p || !next) return;
  undoStack.push(p.demo);
  lastPushTag = "";
  batch(() => {
    historySize.value = { undo: undoStack.length, redo: redoStack.length };
    project.value = { ...p, demo: next };
  });
  scheduleSave();
}

export const currentStep = computed<Step | null>(() => {
  const p = project.value;
  if (!p) return null;
  return p.demo.steps.find((s) => s.id === selectedStep.value) ?? p.demo.steps[0] ?? null;
});

/** The open demo with `images` resolved to object URLs, ready for the player. */
export const playableDemo = computed<Demo | null>(() => {
  const p = project.value;
  if (!p) return null;
  void assetVersion.value;
  const images: Record<string, string> = {};
  for (const s of p.demo.steps) images[s.image] = urls.get(s.image) ?? "";
  return { ...p.demo, images };
});

/** A new project from a demo and its images (an imported JSON, HTML export or share link). */
export async function createProjectFromDemo(
  demo: Demo,
  blobs: Record<string, Blob>,
): Promise<string> {
  const id = newId("p");
  return discardOnFailure(id, async () => {
    const frames: Frame[] = [];
    const keyMap = new Map<string, string>();
    for (const [key, blob] of Object.entries(blobs)) {
      // Only screenshots (older files may also carry a recorded voice).
      if (!blob.type.startsWith("image/")) continue;
      const asset = newId("a");
      keyMap.set(key, asset);
      await putBlob(id, asset, blob);
      const step = demo.steps.find((s) => s.image === key);
      frames.push({
        id: newId("f"),
        asset,
        time: step?.time ?? 0,
        diff: null,
        pinned: true,
        width: 0,
        height: 0,
      });
    }
    const steps = demo.steps
      .filter((s) => keyMap.has(s.image))
      .map((s) => ({ ...s, id: newId(), image: keyMap.get(s.image) as string }));
    const now = Date.now();
    await saveProject({
      id,
      demo: { ...demo, steps, images: {} },
      frames,
      recording: null,
      createdAt: now,
      updatedAt: now,
    });
    return id;
  });
}

/** Images of a demo whose `images` are data: or blob: URLs, as blobs. */
export async function blobsFromUrls(images: Record<string, string>): Promise<Record<string, Blob>> {
  const out: Record<string, Blob> = {};
  for (const [k, url] of Object.entries(images)) {
    if (!/^(data:image\/|blob:)/.test(url)) continue;
    out[k] = await (await fetch(url)).blob();
  }
  return out;
}
