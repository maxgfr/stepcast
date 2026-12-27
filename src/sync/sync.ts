/**
 * The demos on a storage that belongs to the user (GitHub, GitLab, Codeberg, S3, WebDAV or a
 * folder), with localkeep, which encrypts them end to end.
 *
 * It writes as one more tab would: the pages that are open hear of it the same way, and put it
 * together with what is on screen.
 */
import { signal } from "@preact/signals";
import { type Adapter, createKeep, KeepError } from "localkeep";
import { flushSave, notStored, recovered, showSynced } from "../app/state";
import { type Held, readProjects, replaceProjects } from "../model/store";
import {
  type DemoRecord,
  dateOf,
  hasFilm,
  idOf,
  isKnown,
  isReadable,
  keyOf,
  labelOf,
  mergeRecord,
  sameRecord,
  toRecord,
  toStored,
} from "./records";

export { mountPanel } from "localkeep/panel";

/** Demos of this device that cannot be read whole: neither sent, nor taken for deleted. */
export const damaged = signal<ReadonlySet<string>>(new Set());

/** What came and this version cannot show. For one sync: the next may bring what it can. */
const refused = new Set<string>();

/** Kept only here: another storage than the one that deleted them keeps its own copy as it is. */
let elsewhere: ReadonlySet<string> = new Set();

/** Recorded here, and not in the file that replaces everything: nothing else has their recording. */
const filmed = new Set<string>();

/** What the user does here, rather than a sync: a file, a version to put back, a safety copy. */
type ByHand = "export" | "change" | "undo";
let byHand: ByHand | undefined;
const asked = () => (keep.state.syncing ? undefined : byHand);

/** A file may have a demo that is damaged here, and a safety copy is made of what it replaces. */
const mayRepair = () => asked() === "change" || asked() === "undo";

const isLeftAlone = (key: string): boolean =>
  refused.has(key) ||
  filmed.has(key) ||
  (!asked() && elsewhere.has(key)) ||
  (!mayRepair() && damaged.value.has(key));

let settingUp = 0;
/** In place of the storage that deleted a demo during a setup, until it is known. */
const UNNAMED = "?";
/** The storage that syncs. Not known during a setup: the state still names the one before. */
function storage(): string | undefined {
  const { target, keyId } = keep.state;
  if (settingUp > 0 || !target) return undefined;
  return [target.kind, target.name, target.id, keyId].join(" ");
}

export const adapter: Adapter = {
  app: "stepcast",
  schema: 1,
  // `replaceProjects` compares in the transaction that writes. Pictures are compared by their keys,
  // each made for one picture and written once.
  atomic: true,
  owns: (key) => (isLeftAlone(key) ? undefined : isKnown(key)),
  skip: isLeftAlone,
  label: (_key, value) => labelOf(value),
  date: dateOf,
  merge: mergeRecord,

  async read() {
    await settled();
    const records = new Map<string, unknown>();
    const [bad, others] = [new Set<string>(), new Set<string>()];
    const here = storage();
    for (const held of await readProjects()) {
      const key = keyOf(held.project.id);
      const record = toRecord(held);
      const { hereOnly } = held.project;
      if (!isReadable(key, record)) {
        bad.add(key);
        if (mayRepair() && isKnown(key)) records.set(key, record);
      } else if (hereOnly === undefined || asked()) records.set(key, record);
      else if (hereOnly !== here) others.add(key);
    }
    damaged.value = bad;
    elsewhere = others;
    return records;
  },

  async apply({ put, remove, expected, signal, wrote }) {
    // Left where it is, on both sides, and the rest done again without it. A safety copy is of this
    // device, and goes back as it was.
    const unreadable = [...put].filter(([key, value]) => !isReadable(key, value));
    if (unreadable.length > 0 && asked() !== "undo") {
      for (const [key] of unreadable) refused.add(key);
      return false;
    }

    // Typed since they were read.
    await settled();
    const ids = [...put.keys(), ...remove].map(idOf);
    let back = false;
    let redated = false;
    const written = await replaceProjects(ids, (stored) => {
      // Disconnected, or about to be erased, while this waited for its turn.
      if (signal?.aborted) throw new KeepError("stopped");
      const next = new Map<string, Held | undefined>();

      // Deleted on another device but kept here, and now edited there: shared again.
      for (const [id, held] of stored) {
        const { hereOnly, ...project } = held.project;
        if (hereOnly !== undefined && !expected.has(keyOf(id))) next.set(id, { ...held, project });
      }
      back = next.size > 0;
      if (back) return next;

      if (asked())
        for (const key of remove) {
          const held = stored.get(idOf(key));
          if (held && hasFilm(held.project)) filmed.add(key);
        }
      if (remove.some((key) => filmed.has(key))) return undefined;

      for (const id of ids) {
        const held = stored.get(id);
        if (!sameRecord(held && toRecord(held), expected.get(keyOf(id)))) return undefined;
        const value = put.get(keyOf(id)) as DemoRecord | undefined;
        if (value) {
          const { project, images } = toStored(value, held?.project);
          // An older version is put back, or one that was deleted: it is the last word, or an older
          // file would undo it.
          const after = Number(held?.project.updatedAt);
          if (project.updatedAt < after) {
            project.updatedAt = after + 1;
            redated = true;
          } else if (!held && asked() === "undo" && isReadable(keyOf(id), value)) {
            project.updatedAt = Date.now();
            redated = true;
          }
          next.set(id, { project, images });
        }
        // The device that deleted it does not have its recording: this one keeps it.
        else if (held && hasFilm(held.project))
          next.set(id, { ...held, project: { ...held.project, hereOnly: storage() ?? UNNAMED } });
        else next.set(id, undefined);
      }
      return next;
    });
    if (written) {
      showSynced(ids);
      if (redated) wrote?.();
    }
    // Not as it was given: read again, and put together with what it became here.
    return written && !back && !redated;
  },
};

/** What a closing page left behind and what was just typed here are stored, or nothing goes on. */
async function settled(): Promise<void> {
  await recovered;
  await flushSave();
  const title = notStored();
  if (title !== undefined) throw new KeepError("data", title);
}

export const keep = createKeep({ adapter });

keep.subscribe(({ syncing }) => {
  if (!syncing) refused.clear();
});

const idle = () =>
  new Promise<void>((resolve) => {
    if (!keep.state.syncing) return resolve();
    const leave = keep.subscribe(({ syncing }) => {
      if (syncing) return;
      leave();
      resolve();
    });
  });

/** `run`, whose reads and writes are told from those of a sync. */
const doneBy =
  <A extends unknown[], T>(what: ByHand, run: (...args: A) => Promise<T>) =>
  async (...args: A): Promise<T> => {
    await idle();
    byHand = what;
    try {
      return await run(...args);
    } finally {
      byHand = undefined;
      filmed.clear();
      refused.clear();
      // Counted again: some may be repaired.
      if (damaged.value.size > 0) void Promise.resolve(adapter.read()).catch(() => undefined);
    }
  };
keep.exportFile = doneBy("export", keep.exportFile);
keep.importFile = doneBy("change", keep.importFile);
keep.restoreCopy = doneBy("undo", keep.restoreCopy);
keep.restoreAside = doneBy("change", keep.restoreAside);

const duringSetup =
  <A extends unknown[], T>(run: (...args: A) => Promise<T>) =>
  async (...args: A): Promise<T> => {
    settingUp++;
    try {
      return await run(...args);
    } finally {
      settingUp--;
      await nameStorage().catch(() => undefined);
    }
  };

/** Left without a name, a demo kept only here would never get what the storage has of it later. */
async function nameStorage(): Promise<void> {
  const hereOnly = storage();
  if (!hereOnly) return;
  const ids = (await readProjects())
    .filter(({ project }) => project.hereOnly === UNNAMED)
    .map(({ project }) => project.id);
  if (ids.length > 0)
    await replaceProjects(
      ids,
      (stored) =>
        new Map(
          [...stored]
            .filter(([, { project }]) => project.hereOnly === UNNAMED)
            .map(([id, held]) => [id, { ...held, project: { ...held.project, hereOnly } }]),
        ),
    );
}
keep.configure = duringSetup(keep.configure);
keep.finishSetup = duringSetup(keep.finishSetup);
