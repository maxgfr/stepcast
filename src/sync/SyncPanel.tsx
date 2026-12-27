/**
 * A copy on a storage of the user's own: localkeep's panel, in the colours of the page (`app.css`).
 * Nothing of it is loaded before it is asked for.
 */
import { effect, useSignal } from "@preact/signals";
import { useEffect, useRef } from "preact/hooks";
import { Button } from "../app/ui";
import { sync } from "./switch";

export function SyncPanel() {
  const open = useSignal(sync.isSetUp());
  const failed = useSignal(false);
  /** Demos of this device that cannot be read: no storage nor file gets them. */
  const leftOut = useSignal(0);
  const parent = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open.value) return;
    let active = true;
    let stop = () => {};
    sync.load().then(
      ({ adapter, damaged, keep, mountPanel }) => {
        if (!active || !parent.current) return;
        const unmount = mountPanel(parent.current, keep, { lang: "en", heading: 3 });
        const leave = effect(() => {
          leftOut.value = damaged.value.size;
        });
        // Nothing else reads them while sync is off.
        void Promise.resolve(adapter.read()).catch(() => undefined);
        stop = () => {
          unmount();
          leave();
        };
      },
      () => {
        if (!active) return;
        failed.value = true;
        open.value = false;
      },
    );
    return () => {
      active = false;
      stop();
    };
  }, [open.value]);

  return (
    <section class="storage" aria-labelledby="storage-title">
      <h2 id="storage-title">Your own storage</h2>
      <p class="muted">
        Off unless you set it up. Your demos can also be kept on a storage of your own, and shared
        between your devices: GitHub, GitLab, Codeberg, S3, WebDAV, or a folder of yours, synced by
        Google Drive or iCloud for example. They are encrypted here first, screenshots included.
      </p>
      {!open.value && (
        <Button
          onClick={() => {
            failed.value = false;
            open.value = true;
          }}
        >
          Set up your storage
        </Button>
      )}
      {failed.value && (
        <p class="error" role="alert">
          This part of stepcast could not be loaded. Check the connection, or reload the page.
        </p>
      )}
      {leftOut.value > 0 && (
        <p class="error" role="status">
          {leftOut.value === 1 ? "One demo" : `${leftOut.value} demos`} of this device cannot be
          read whole, and {leftOut.value === 1 ? "is" : "are"} left out of syncs and exports. A
          backup file that has {leftOut.value === 1 ? "it" : "them"} may repair{" "}
          {leftOut.value === 1 ? "it" : "them"}.
        </p>
      )}
      <div ref={parent} />
      {open.value && (
        <p class="muted small">
          Recordings and camera videos are too big for it, and for the files. They stay on the
          device that made them, with their demo: neither deleting it on another device nor
          replacing everything with a file removes it there. A file or a storage holds your
          screenshots as they were taken, what you blurred or replaced included. Your AI key and
          your GitHub token for Gists are not sent.
        </p>
      )}
    </section>
  );
}
