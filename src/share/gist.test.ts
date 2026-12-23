import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as gist from "./gist";

describe("publishing a Gist that was cancelled", () => {
  const before = globalThis.fetch;
  let sent = 0;
  /** GitHub, which answers when `answer` is called. */
  let answer = () => {};
  beforeEach(() => {
    sent = 0;
    globalThis.fetch = ((_url: string, init?: RequestInit) => {
      sent++;
      return new Promise<Response>((resolve, reject) => {
        answer = () => resolve(Response.json({ id: "0123456789abcdef0123" }, { status: 201 }));
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    }) as unknown as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = before;
  });
  const publish = (signal: AbortSignal) => {
    const link = gist.publishGist("ghp_test", "bundle", "Mine", signal);
    link.catch(() => {});
    return link;
  };

  it("sends nothing once cancelled", async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    const link = publish(ctrl.signal);
    answer();
    expect(sent).toBe(0);
    await expect(link).rejects.toThrow();
  });

  it("stops the upload, and says GitHub may have it already", async () => {
    const ctrl = new AbortController();
    const link = publish(ctrl.signal);
    ctrl.abort();
    answer();
    await expect(link).rejects.toThrow("GitHub may already have the Gist");
  });

  it("gives the id otherwise", async () => {
    const link = publish(new AbortController().signal);
    answer();
    expect(await link).toBe("0123456789abcdef0123");
  });
});
