/**
 * Projects in IndexedDB. A project's JSON (the demo, the captured frames) is
 * small and rewritten on every edit; its images and the recording are Blobs,
 * written once under `<projectId>:<key>` and never copied again.
 */
import type { Box, Demo } from "./demo";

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
}

/**
 * Rewrites a project from what is stored now, in one go: no other tab writes in between. Null when
 * it is gone, deleted in another tab: it stays deleted.
 */
export async function updateProject(
  id: string,
  change: (held: Project) => Project,
): Promise<Project | null> {
  const projects = await store("projects", "readwrite");
  let stored: Project | null = null;
  const held = projects.get(id);
  held.onsuccess = () => {
    if (!held.result) return;
    stored = { ...change(held.result as Project), updatedAt: Date.now() };
    projects.put(stored);
  };
  await done(held);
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
  await done((await store("projects", "readwrite")).delete(id));
  await done((await store("blobs", "readwrite")).delete(IDBKeyRange.bound(`${id}:`, `${id}:￿`)));
}
