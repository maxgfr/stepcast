import { useSignal } from "@preact/signals";
import { useEffect, useRef } from "preact/hooks";
import { getBlob } from "../model/store";
import { BUBBLE_CORNERS, type BubbleCorner } from "../render/bubble";
import type { VideoText } from "../render/tour";
import { encodeBundle } from "../share/bundle";
import {
  download,
  embedSnippet,
  exportGif,
  exportHtml,
  exportJson,
  exportVideo,
  exportVtt,
  fileName,
  gistLink,
  playLink,
  type VideoOptions,
} from "../share/export";
import { forgetGithubToken, loadGithubToken, publishGist, saveGithubToken } from "../share/gist";
import { bundleForLink, LINK_LIMIT, packDemo } from "../share/pack";
import { flushSave, getAssetBlob, project } from "./state";
import { Button, copyText, errorText, Field, Icon, Modal, toast } from "./ui";

function kb(n: number): string {
  return n > 1_000_000
    ? `${(n / 1_000_000).toFixed(1)} MB`
    : `${Math.max(1, Math.round(n / 1000))} KB`;
}

function CopyRow({ value, label }: { value: string; label: string }) {
  return (
    <div class="copy-row">
      <input
        class="input mono"
        readOnly
        value={value}
        aria-label={label}
        onFocus={(e) => e.currentTarget.select()}
      />
      <Button
        icon="copy"
        onClick={() =>
          void copyText(value).then((ok) =>
            toast(
              ok ? "Copied." : "Copy failed: select and copy by hand.",
              ok ? "success" : "error",
            ),
          )
        }
      >
        Copy
      </Button>
    </div>
  );
}

export function SharePanel({ onClose }: { onClose: () => void }) {
  const link = useSignal<{ url: string; size: number; fits: boolean } | null>(null);
  const gist = useSignal("");
  const token = useSignal("");
  /** Whether a token is saved on this device (or kept for this page), so it can be forgotten. */
  const saved = useSignal(false);
  const busy = useSignal<string | null>(null);
  const ratio = useSignal(0);
  const videoText = useSignal<VideoText>("tooltips");
  const bubble = useSignal(true);
  const corner = useSignal<BubbleCorner>("bottom-right");
  const abort = useRef<AbortController | null>(null);
  /** A token typed before the saved one was read must stay. */
  const typed = useRef(false);
  const p = project.value;

  useEffect(() => {
    void loadGithubToken().then((t) => {
      if (!typed.current) token.value = t;
      saved.value = !!t;
    });
  }, []);

  if (!p) return null;
  const demo = p.demo;
  const empty = demo.steps.length === 0;
  const camera = p.camera ?? null;

  /** What the MP4 and GIF show besides the demo: the text mode, and the camera bubble. */
  const videoOptions = async (): Promise<VideoOptions> => {
    const blob = camera && bubble.value ? await getBlob(p.id, camera.key) : null;
    return {
      text: videoText.value,
      camera: blob && camera ? { blob, offset: camera.offset, corner: corner.value } : null,
    };
  };

  /** The screenshots, until Cancel: packing stops at the next one. */
  const pictures = (signal: AbortSignal) => async (key: string) => {
    signal.throwIfAborted();
    return getAssetBlob(key);
  };

  const save = (signal: AbortSignal, blob: Blob, ext: string) => {
    signal.throwIfAborted();
    download(blob, fileName(demo.title, ext));
  };

  const task = async (label: string, fn: (signal: AbortSignal) => Promise<void>) => {
    const ctrl = new AbortController();
    abort.current = ctrl;
    busy.value = label;
    ratio.value = 0;
    try {
      await flushSave();
      ctrl.signal.throwIfAborted();
      await fn(ctrl.signal);
    } catch (err) {
      toast(errorText(err), "error", 7000);
    } finally {
      busy.value = null;
    }
  };

  const makeLink = () =>
    task("Packing the demo into a link…", async (signal) => {
      const res = await bundleForLink(demo, pictures(signal));
      signal.throwIfAborted();
      link.value = {
        url: playLink(res.bundle),
        size: res.bundle.length,
        fits: res.fits,
      };
    });

  const makeGist = () =>
    task("Publishing to a secret Gist…", async (signal) => {
      if (!token.value.trim()) throw new Error("Paste a GitHub token with the gist scope first.");
      const kept = await saveGithubToken(token.value.trim());
      saved.value = true;
      if (!kept) {
        toast(
          "This browser could not store the token (storage full or blocked): it is kept for this page only.",
          "error",
          7000,
        );
      }
      const packed = await packDemo(demo, pictures(signal));
      const bundle = await encodeBundle(packed.demo, packed.blobs);
      const id = await publishGist(token.value.trim(), bundle, demo.title, signal);
      gist.value = gistLink(id);
    });

  const best = gist.value || (link.value?.fits ? link.value.url : "");

  return (
    <Modal
      title="Share & export"
      onClose={() => (busy.value ? abort.current?.abort() : onClose())}
      wide
    >
      {empty ? (
        <p class="muted">Add at least one step before sharing.</p>
      ) : (
        <div class="share">
          <section>
            <h3>
              <Icon name="link" size={16} /> Share link
            </h3>
            <p class="muted">
              The whole demo is packed into the link itself: no server, no account. Blurred areas
              are painted into the pictures first, so the link never holds what you hid.
            </p>
            {link.value ? (
              <>
                <CopyRow value={link.value.url} label="Share link" />
                <p class={link.value.fits ? "muted" : "error"}>
                  {kb(link.value.size)}.{" "}
                  {link.value.fits
                    ? link.value.size > 60_000
                      ? "Works pasted into a browser; some chat apps cut long links. A Gist link is short."
                      : "Short enough for anywhere."
                    : `Too big for a link (over ${kb(LINK_LIMIT)}). Use a Gist link or an HTML export.`}
                </p>
                {link.value.fits && (
                  <a
                    class="btn btn-ghost btn-sm"
                    href={link.value.url}
                    target="_blank"
                    rel="noopener"
                  >
                    <Icon name="play" size={14} /> Open
                  </a>
                )}
              </>
            ) : (
              <Button
                variant="primary"
                icon="link"
                onClick={() => void makeLink()}
                disabled={!!busy.value}
              >
                Create link
              </Button>
            )}
          </section>

          <section>
            <h3>
              <Icon name="github" size={16} /> Short link through a Gist
            </h3>
            <p class="muted">
              Stores the demo in a secret Gist on your GitHub account and gives a short link. Needs
              a token with the <code>gist</code> scope (
              <a
                href="https://github.com/settings/tokens/new?scopes=gist&description=stepcast"
                target="_blank"
                rel="noopener noreferrer"
              >
                create one
              </a>
              ), kept encrypted on this device.
            </p>
            {gist.value ? (
              <CopyRow value={gist.value} label="Gist link" />
            ) : (
              <div class="copy-row">
                <input
                  class="input mono"
                  type="password"
                  placeholder="ghp_… or github_pat_…"
                  autoComplete="off"
                  value={token.value}
                  onInput={(e) => {
                    typed.current = true;
                    token.value = e.currentTarget.value;
                  }}
                  aria-label="GitHub token"
                />
                <Button onClick={() => void makeGist()} disabled={!!busy.value}>
                  Publish
                </Button>
              </div>
            )}
            {saved.value && (
              <Button
                variant="ghost"
                size="sm"
                disabled={!!busy.value}
                onClick={() =>
                  void forgetGithubToken().then(
                    () => {
                      token.value = "";
                      saved.value = false;
                      toast("The GitHub token is gone from this device.", "success");
                    },
                    (err) =>
                      toast(
                        `The GitHub token may still be on this device: ${errorText(err)} You can also revoke it on GitHub.`,
                        "error",
                        10_000,
                      ),
                  )
                }
              >
                Forget the token
              </Button>
            )}
          </section>

          <section>
            <h3>
              <Icon name="file" size={16} /> Embed
            </h3>
            {best ? (
              <Field label="Paste this into your site, docs or Notion">
                <CopyRow value={embedSnippet(best, demo.title)} label="Embed code" />
              </Field>
            ) : (
              <p class="muted">Create a link or a Gist link first; the embed points at it.</p>
            )}
          </section>

          <section>
            <h3>
              <Icon name="download" size={16} /> Export
            </h3>
            <div class="export-grid">
              <Button
                icon="file"
                disabled={!!busy.value}
                onClick={() =>
                  void task("Building the HTML file…", async (signal) =>
                    save(signal, await exportHtml(demo, pictures(signal)), "html"),
                  )
                }
              >
                HTML player
              </Button>
              <Button
                icon="video"
                disabled={!!busy.value}
                onClick={() =>
                  void task("Rendering the video…", async (signal) => {
                    const blob = await exportVideo(
                      demo,
                      pictures(signal),
                      (r) => (ratio.value = r),
                      signal,
                      await videoOptions(),
                    );
                    save(signal, blob, blob.type === "video/mp4" ? "mp4" : "webm");
                  })
                }
              >
                MP4 video
              </Button>
              <Button
                icon="image"
                disabled={!!busy.value}
                onClick={() =>
                  void task("Rendering the GIF…", async (signal) =>
                    save(
                      signal,
                      await exportGif(
                        demo,
                        pictures(signal),
                        (r) => (ratio.value = r),
                        signal,
                        await videoOptions(),
                      ),
                      "gif",
                    ),
                  )
                }
              >
                GIF
              </Button>
              <Button
                icon="copy"
                disabled={!!busy.value}
                onClick={() =>
                  void task("Writing the JSON…", async (signal) =>
                    save(signal, await exportJson(demo, pictures(signal)), "json"),
                  )
                }
              >
                Project JSON
              </Button>
              <Button
                icon="file"
                disabled={!!busy.value}
                onClick={() => download(exportVtt(demo), fileName(demo.title, "vtt"))}
              >
                Subtitles (.vtt)
              </Button>
            </div>
            <div class="row video-text">
              <span class="small muted">Text in the MP4 and GIF</span>
              <fieldset class="segmented" aria-label="Text in the MP4 and GIF">
                {(
                  [
                    ["tooltips", "Tooltips"],
                    ["subtitles", "Subtitles"],
                  ] as const
                ).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={videoText.value === value}
                    class={videoText.value === value ? "is-on" : ""}
                    onClick={() => (videoText.value = value)}
                  >
                    {label}
                  </button>
                ))}
              </fieldset>
            </div>
            {camera && (
              <div class="row video-text">
                <label class="check">
                  <input
                    type="checkbox"
                    checked={bubble.value}
                    onChange={(e) => (bubble.value = e.currentTarget.checked)}
                  />
                  Camera bubble
                </label>
                <select
                  class="input corner-select"
                  aria-label="Bubble corner"
                  value={corner.value}
                  disabled={!bubble.value}
                  onChange={(e) => (corner.value = e.currentTarget.value as BubbleCorner)}
                >
                  {BUBBLE_CORNERS.map((c) => (
                    <option key={c} value={c}>
                      {c.replace("-", " ").replace(/^./, (x) => x.toUpperCase())}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <p class="muted small">
              The HTML file plays offline, from disk or any host. The JSON keeps everything editable
              (open it from the home page) and follows the{" "}
              <a href="./schema.json" target="_blank" rel="noopener">
                documented schema
              </a>
              , so an AI agent can write or edit demos too. It also holds the original screenshots,
              with what the blurs and replacements cover: keep it for yourself.
            </p>
          </section>

          {busy.value && (
            <div class="busy">
              <div class="spinner" aria-hidden="true" />
              <span>{busy.value}</span>
              {ratio.value > 0 && <progress max={1} value={ratio.value} />}
              <Button size="sm" onClick={() => abort.current?.abort()}>
                Cancel
              </Button>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
