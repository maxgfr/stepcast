/**
 * Projects in IndexedDB. A project's JSON (the demo, the captured frames) is
 * small and rewritten on every edit; its images and the recording are Blobs,
 * written once under `<projectId>:<key>` and never copied again.
 */
import { sync } from "../sync/switch";
import type { Box, Demo } from "./demo";
import { same } from "./merge";

export interface Frame {
  id: string;
  /** Blob key of the full-resolution screenshot. */
  asset: string;
  /** Seconds into the recording. */
  time: number;
  /** Region that changed since the previous frame, normalized. */
  diff: Box | null;
  /** Taken by hand (Snap step) rather than detected. */
  pinned: boolean;
  width: number;
  height: number;
}

/** A file recorded next to the screen: its blob key, and where it starts on the recording's clock. */
export interface SideFile {
  key: string;
  /** Seconds into the screen recording at which the file starts. */
  offset: number;
}

export interface Project {
  id: string;
  /** The demo; `step.image` is a blob key, `demo.images` stays empty here. */
  demo: Demo;
  frames: Frame[];
  /** Blob key of the recording, when there is one. */
  recording: string | null;
  /** The camera, recorded next to the screen (projects made before it have none). */
  camera?: SideFile | null;
  createdAt: number;
  updatedAt: number;
  /**
   * Deleted on another device, and kept on this one for the recording that only it has: the storage
   * that said so. Not shared any more, until it is edited.
   */
  hereOnly?: string;
}

/** A project with the pictures it uses, by blob key. */
export interface Held {
  project: Project;
  images: Map<string, Blob>;
}

const DB_NAME = "stepcast";
const DB_VERSION = 1;
let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("projects"))
        db.createObjectStore("projects", { keyPath: "id" });
      if (!db.objectStoreNames.contains("blobs")) db.createObjectStore("blobs");
    };
    req.onsuccess = () => {
      // The browser may close it on its own, on a phone short of memory for example.
      req.result.onclose = () => {
        dbPromise = null;
      };
      resolve(req.result);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error ?? new Error("IndexedDB is not available"));
    };
  });
  // A browser that refuses access throws here: ask again next time.
  dbPromise.catch(() => {
    dbPromise = null;
  });
  return dbPromise;
}

/** The request's result once its transaction is over: only then is a write known to have held. */
function done<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const tx = req.transaction as IDBTransaction;
    tx.oncomplete = () => resolve(req.result);
    tx.onabort = () => reject(tx.error ?? req.error);
  });
}

async function store(
  name: "projects" | "blobs",
  mode: IDBTransactionMode,
): Promise<IDBObjectStore> {
  const db = await openDb();
  return db.transaction(name, mode).objectStore(name);
}

const request = <T>(req: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

/** The transaction's answer once it is over. When `work` fails, nothing of it is written. */
async function transact<T>(
  mode: IDBTransactionMode,
  work: (projects: IDBObjectStore, blobs: IDBObjectStore) => Promise<T>,
): Promise<T> {
  const tx = (await openDb()).transaction(["projects", "blobs"], mode);
  const over = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
  // The failure of `work` says more, when it is the cause.
  over.catch(() => undefined);
  try {
    const answer = await work(tx.objectStore("projects"), tx.objectStore("blobs"));
    await over;
    return answer;
  } catch (err) {
    try {
      tx.abort();
    } catch {}
    throw err;
  }
}

const blobsOf = (id: string) => IDBKeyRange.bound(`${id}:`, `${id}:\uffff`);

/** The blob keys of the pictures a project uses. It may be damaged. */
export function imageKeys(project: unknown): string[] {
  const { frames, demo } = (project ?? {}) as { frames?: unknown; demo?: { steps?: unknown } };
  const list = (x: unknown): Record<string, unknown>[] =>
    Array.isArray(x) ? x.filter((e) => typeof e === "object" && e !== null) : [];
  const keys = [...list(frames).map((f) => f.asset), ...list(demo?.steps).map((s) => s.image)];
  return [...new Set(keys.filter((k): k is string => typeof k === "string"))];
}

/** A picture that is not there is left out. */
async function holding(project: Project, blobs: IDBObjectStore): Promise<Held> {
  const keys = imageKeys(project);
  const found = await Promise.all(keys.map((k) => request(blobs.get(`${project.id}:${k}`))));
  const images = new Map<string, Blob>();
  for (const [i, k] of keys.entries()) if (found[i] !== undefined) images.set(k, found[i] as Blob);
  return { project, images };
}

/** Every project as it is stored, with its pictures. */
export const readProjects = (): Promise<Held[]> =>
  transact("readonly", async (projects, blobs) => {
    const all = (await request(projects.getAll())) as Project[];
    return Promise.all(all.map((p) => holding(p, blobs)));
  });

/**
 * Rewrites, or deletes (`undefined`), some projects from what is stored now, in one go. False when
 * `change` gives nothing up: nothing is written. The dates are those given.
 */
export const replaceProjects = (
  ids: string[],
  change: (stored: Map<string, Held>) => Map<string, Held | undefined> | undefined,
): Promise<boolean> =>
  transact("readwrite", async (projects, blobs) => {
    const stored = new Map<string, Held>();
    for (const id of ids) {
      const project = (await request(projects.get(id))) as Project | undefined;
      if (project) stored.set(id, await holding(project, blobs));
    }
    const next = change(stored);
    for (const [id, held] of next ?? []) {
      if (!held) {
        projects.delete(id);
        blobs.delete(blobsOf(id));
        continue;
      }
      projects.put(held.project);
      const here = stored.get(id)?.images;
      for (const [key, blob] of held.images) if (!here?.has(key)) blobs.put(blob, `${id}:${key}`);
    }
    return next !== undefined;
  });

export async function listProjects(): Promise<Project[]> {
  const all = (await done((await store("projects", "readonly")).getAll())) as Project[];
  return all.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function getProject(id: string): Promise<Project | null> {
  return (
    ((await done((await store("projects", "readonly")).get(id))) as Project | undefined) ?? null
  );
}

export async function saveProject(project: Project): Promise<void> {
  await done((await store("projects", "readwrite")).put({ ...project, updatedAt: Date.now() }));
  sync.changed();
}

/**
 * Rewrites a project from what is stored now, in one go: no other tab writes in between. Null when
 * it is gone, deleted in another tab: it stays deleted. An edit that was undone is none.
 */
export async function updateProject(
  id: string,
  change: (held: Project) => Project,
): Promise<Project | null> {
  const projects = await store("projects", "readwrite");
  let stored: Project | null = null;
  let written = false;
  const held = projects.get(id);
  held.onsuccess = () => {
    if (!held.result) return;
    stored = held.result as Project;
    const next = change(stored);
    if (same(next, stored)) return;
    const { hereOnly: _, ...edited } = next;
    stored = { ...edited, updatedAt: Date.now() };
    projects.put(stored);
    written = true;
  };
  await done(held);
  if (written) sync.changed();
  return stored;
}

export async function putBlob(projectId: string, key: string, blob: Blob): Promise<void> {
  await done((await store("blobs", "readwrite")).put(blob, `${projectId}:${key}`));
}

export async function getBlob(projectId: string, key: string): Promise<Blob | null> {
  return (
    ((await done((await store("blobs", "readonly")).get(`${projectId}:${key}`))) as
      | Blob
      | undefined) ?? null
  );
}

export async function deleteProject(id: string): Promise<void> {
  // In one go: a sync may bring the project back in between, with its pictures.
  await transact("readwrite", async (projects, blobs) => {
    projects.delete(id);
    blobs.delete(blobsOf(id));
  });
  sync.changed();
}
