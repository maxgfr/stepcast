/** What a person made must not be lost: a full storage, a closed tab, two tabs, a slow answer. */
import { expect, type Page, test } from "@playwright/test";

const outro = { title: "Bye", ctaLabel: "Try it", ctaUrl: "https://example.com/start" };

/** Opens a three-step demo written as JSON. `bare`: the last step has no picture. */
async function openDemo(page: Page, bare = false): Promise<void> {
  await page.goto("./");
  const png = await page.evaluate(() => {
    const c = document.createElement("canvas");
    c.width = 320;
    c.height = 200;
    return c.toDataURL("image/png");
  });
  const hotspot = { x: 0.4, y: 0.4, w: 0.2, h: 0.1 };
  const demo = {
    title: "Mine",
    steps: [
      { image: "a", title: "One", hotspot },
      { image: "a", title: "Two", hotspot },
      { image: bare ? "missing" : "a", title: "Three", hotspot },
    ],
    outro,
    images: { a: png },
  };
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Open a stepcast file" }).click();
  await (await chooser).setFiles({
    name: "demo.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(demo)),
  });
  await expect(title(page)).toHaveValue("Mine");
}

const title = (page: Page) => page.getByLabel("Demo title");

/** The projects in the browser's storage, as text. */
const stored = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<string>((resolve) => {
        const open = indexedDB.open("stepcast");
        open.onsuccess = () => {
          const all = open.result.transaction("projects").objectStore("projects").getAll();
          all.onsuccess = () => {
            open.result.close();
            resolve(JSON.stringify(all.result));
          };
        };
      }),
  );

test("a recording the full storage refuses is kept, and saved once there is room", async ({
  page,
}) => {
  await page.goto("./#/record");
  await page.getByRole("button", { name: "Start recording" }).click();
  await expect(page.getByText(/Recording ·/)).toBeVisible();
  await page.getByRole("button", { name: "Snap step" }).first().click();
  await expect(page.locator(".shot").first()).toBeVisible();
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = () => {
      throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    };
    (window as unknown as { room: () => void }).room = () => {
      IDBObjectStore.prototype.put = put;
    };
  });
  await page.getByRole("button", { name: /Stop/ }).click();
  await expect(page.getByText("Storage for this site is full").first()).toBeVisible();

  const download = page.waitForEvent("download", { timeout: 10_000 });
  await page.getByRole("button", { name: "Download the video" }).click({ timeout: 10_000 });
  expect((await download).suggestedFilename()).toMatch(/\.(webm|mp4)$/);

  await page.evaluate(() => (window as unknown as { room: () => void }).room());
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByText(/How do you want to build the demo/)).toBeVisible();
});

test("a recording whose screenshots were all removed is kept, and gives new ones", async ({
  page,
}) => {
  await page.goto("./#/record");
  await page.getByRole("button", { name: "Start recording" }).click();
  await page.getByRole("button", { name: "Snap step" }).first().click();
  await expect(page.locator(".shot").first()).toBeVisible();
  await page.waitForTimeout(1000);
  await page.getByRole("button", { name: "Pause" }).click();
  await page.waitForTimeout(500);
  const remove = page.getByRole("button", { name: "Remove screenshot" });
  while (await remove.count()) await remove.first().click();
  await page.getByRole("button", { name: /Stop/ }).click();
  await expect(page.getByText("the recording is kept")).toBeVisible();
  await page.getByRole("button", { name: "Pick screenshots" }).click();
  await page.getByRole("button", { name: "Use this frame" }).click();
  await expect(page.locator(".step-item")).toHaveCount(1);
});

test("edits the full storage refuses are not dropped by opening another demo", async ({ page }) => {
  await openDemo(page);
  await title(page).fill("The other one");
  await expect.poll(() => stored(page)).toContain("The other one");
  await openDemo(page);
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function () {
      this.transaction.abort();
      return {} as IDBRequest<IDBValidKey>;
    };
    (window as unknown as { room: () => void }).room = () => {
      IDBObjectStore.prototype.put = put;
    };
  });
  await title(page).fill("Not stored yet");
  await expect(page.getByText(/Not saved:/)).toBeVisible();

  const asked: string[] = [];
  let answer = false;
  page.on("dialog", (d) => {
    asked.push(d.message());
    return answer ? d.accept() : d.dismiss();
  });
  const other = page.getByRole("link", { name: /The other one/ });
  await page.getByRole("button", { name: "All demos" }).click();
  await other.click();
  await expect(title(page)).toHaveValue("Not stored yet");
  await expect(page.getByRole("button", { name: /^Undo/ })).toBeEnabled();
  expect(asked.join()).toContain('"Not stored yet" are not saved');

  // Leaving them is the user's choice.
  answer = true;
  await page.getByRole("button", { name: "All demos" }).click();
  await other.click();
  await expect(title(page)).toHaveValue("The other one");
  expect(asked).toHaveLength(2);

  // With room again, nothing is asked and nothing is lost.
  await title(page).fill("Stored in time");
  await expect(page.getByText(/Not saved:/)).toBeVisible();
  await page.getByRole("button", { name: "All demos" }).click();
  await page.evaluate(() => (window as unknown as { room: () => void }).room());
  await page.getByRole("link", { name: /Mine/ }).click();
  await expect(title(page)).toHaveValue("Mine");
  expect(asked).toHaveLength(2);
  expect(await stored(page)).toContain("Stored in time");
});

test("a video import cancelled while it is stored leaves nothing", async ({ page }) => {
  await page.goto("./");
  const video = await page.evaluate(async () => {
    const c = document.createElement("canvas");
    c.width = 320;
    c.height = 200;
    const ctx = c.getContext("2d") as CanvasRenderingContext2D;
    const rec = new MediaRecorder(c.captureStream(20), { mimeType: "video/webm" });
    const chunks: Blob[] = [];
    rec.ondataavailable = (e) => chunks.push(e.data);
    rec.start();
    for (let i = 0; i < 10; i++) {
      ctx.fillStyle = i < 5 ? "#fff" : "#125";
      ctx.fillRect(0, 0, 320, 200);
      await new Promise((r) => setTimeout(r, 80));
    }
    await new Promise((r) => {
      rec.onstop = r;
      rec.stop();
    });
    return [...new Uint8Array(await new Blob(chunks).arrayBuffer())];
  });
  // Cancelled at the first picture stored.
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args: [unknown, IDBValidKey?]) {
      [...document.querySelectorAll("button")].find((b) => b.textContent === "Cancel")?.click();
      return put.apply(this, args);
    };
  });
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Import a video" }).click();
  await (await chooser).setFiles({
    name: "clip.webm",
    mimeType: "video/webm",
    buffer: Buffer.from(video),
  });
  await expect(page.getByText("Cancelled")).toBeVisible();
  await expect(page.getByRole("heading", { name: /Record your screen/ })).toBeVisible();
  expect(await stored(page)).toBe("[]");
  expect(page.url()).not.toContain("edit");
});

test("an edit made just before the page closes is kept", async ({ page }) => {
  await openDemo(page);
  // The edit and the reload in one go: the database has no time to answer.
  await title(page).evaluate((el: HTMLInputElement) => {
    el.value = "Changed at the last moment";
    el.dispatchEvent(new InputEvent("input", { bubbles: true }));
    location.reload();
  });
  await expect(title(page)).toHaveValue("Changed at the last moment");
});

test("two tabs on one demo show each other's edits instead of undoing them", async ({
  page,
  context,
}) => {
  await openDemo(page);
  const second = await context.newPage();
  await second.goto(page.url());
  await expect(title(second)).toHaveValue("Mine");
  await title(page).fill("From the first tab");
  await expect(title(second)).toHaveValue("From the first tab");
  await second.getByLabel("Title", { exact: true }).fill("From the second tab");
  await expect(page.getByLabel("Title", { exact: true })).toHaveValue("From the second tab");
  await second.reload();
  await expect(title(second)).toHaveValue("From the first tab");
  await expect(second.getByLabel("Title", { exact: true })).toHaveValue("From the second tab");
});

test("a text written in another tab while the AI works is not written over", async ({
  page,
  context,
}) => {
  await openDemo(page);
  const second = await context.newPage();
  await second.goto(page.url());
  await page.getByRole("button", { name: "AI", exact: true }).click();
  await page.getByRole("button", { name: /copy-paste/ }).click();
  await second.getByRole("tab", { name: "Demo" }).click();
  await second.getByLabel("End title").fill("Written meanwhile");
  await expect.poll(() => stored(second)).toContain("Written meanwhile");
  const made = {
    title: "Made",
    description: "",
    intro: { title: "Made", body: "" },
    outro: { title: "Made for the end", body: "", ctaLabel: "" },
    steps: [{ image: 1, title: "Made", body: "", action: "look", placement: "auto" }],
  };
  await page.getByPlaceholder(/"title"/).fill(JSON.stringify(made));
  await page.getByRole("button", { name: "Build the demo" }).click();
  await page.getByRole("tab", { name: "Demo" }).click();
  await expect(page.getByLabel("Intro title")).toHaveValue("Made");
  await expect(page.getByLabel("End title")).toHaveValue("Written meanwhile");
});

test("edits made in two tabs at the same moment are both kept", async ({ page, context }) => {
  await openDemo(page);
  const second = await context.newPage();
  await second.goto(page.url());
  await expect(title(second)).toHaveValue("Mine");
  const step = (p: Page) => p.getByLabel("Title", { exact: true });
  await Promise.all([
    title(page).fill("From the first tab"),
    step(second).fill("From the second tab"),
  ]);
  for (const tab of [page, second]) {
    await expect(title(tab)).toHaveValue("From the first tab");
    await expect(step(tab)).toHaveValue("From the second tab");
  }
  await page.reload();
  await expect(title(page)).toHaveValue("From the first tab");
  await expect(step(page)).toHaveValue("From the second tab");

  // The same field in both: one is kept, and it is said.
  await Promise.all([title(page).fill("One"), title(second).fill("Two")]);
  const said = async () =>
    (await page.getByText("edited in another tab too").count()) +
    (await second.getByText("edited in another tab too").count());
  await expect.poll(said).toBe(1);
  await expect
    .poll(async () => (await title(page).inputValue()) === (await title(second).inputValue()))
    .toBe(true);
});

test("an edit left by a closing tab goes next to what another tab stored since", async ({
  page,
}) => {
  await openDemo(page);
  const url = page.url();
  await page.getByLabel("Text", { exact: true }).fill("Stored by the other tab");
  await expect.poll(() => stored(page)).toContain("Stored by the other tab");
  await page.goto("./#/");
  // What the closing tab wrote: its title, and the version it was made from.
  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve) => {
      const open = indexedDB.open("stepcast");
      open.onsuccess = () => resolve(open.result);
    });
    const held = await new Promise<{ id: string; updatedAt: number; demo: object }>((resolve) => {
      const all = db.transaction("projects").objectStore("projects").getAll();
      all.onsuccess = () => resolve(all.result[0]);
    });
    db.close();
    const steps = (held.demo as { steps: object[] }).steps.map((s) => ({ ...s, body: "" }));
    const base = { ...held, demo: { ...held.demo, steps } };
    const left = { ...base, demo: { ...base.demo, title: "Typed while closing" } };
    localStorage.setItem(
      `stepcast:waiting:${held.id}`,
      JSON.stringify({ ...left, updatedAt: held.updatedAt - 1, base }),
    );
  });
  await page.goto(url);
  await page.reload();
  await expect(title(page)).toHaveValue("Typed while closing");
  await expect(page.getByLabel("Text", { exact: true })).toHaveValue("Stored by the other tab");
});

test("a demo deleted in another tab is not brought back without its pictures", async ({
  page,
  context,
}) => {
  await openDemo(page);
  const home = await context.newPage();
  await home.goto("./");
  home.on("dialog", (d) => void d.accept());
  await home.getByRole("button", { name: /^Delete/ }).click();
  await expect(home.getByText("Demos you make are saved in this browser")).toBeVisible();
  await title(page).fill("Still typing");
  await expect(page.getByText("deleted in another tab")).toBeVisible();
  await home.reload();
  await expect(home.getByText("Demos you make are saved in this browser")).toBeVisible();
});

test("edits to a demo deleted in another tab are not dropped without asking", async ({
  page,
  context,
}) => {
  await openDemo(page);
  await title(page).fill("The other one");
  await expect.poll(() => stored(page)).toContain("The other one");
  await openDemo(page);
  const home = await context.newPage();
  await home.goto("./");
  home.on("dialog", (d) => void d.accept());
  await home.getByRole("button", { name: "Delete Mine" }).click();
  await expect(home.getByRole("button", { name: "Delete Mine" })).toHaveCount(0);
  await title(page).fill("Only here");
  await expect(page.getByText("deleted in another tab")).toBeVisible();

  const asked: string[] = [];
  page.on("dialog", (d) => {
    asked.push(d.message());
    return d.dismiss();
  });
  await page.getByRole("button", { name: "All demos" }).click();
  await page.getByRole("link", { name: /The other one/ }).click();
  await expect(title(page)).toHaveValue("Only here");
  expect(asked.join()).toContain('"Only here" are not saved');
});

test("a demo deleted in another tab can still be taken away whole", async ({ page, context }) => {
  await openDemo(page);
  const home = await context.newPage();
  await home.goto("./");
  home.on("dialog", (d) => void d.accept());
  await home.getByRole("button", { name: /^Delete/ }).click();
  await expect(home.getByText("Demos you make are saved in this browser")).toBeVisible();
  await page.getByRole("button", { name: "Share", exact: true }).click();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Project JSON" }).click();
  const chooser = home.waitForEvent("filechooser");
  await home.getByRole("button", { name: "Open a stepcast file" }).click();
  await (await chooser).setFiles(await (await download).path());
  await expect(title(home)).toHaveValue("Mine");
  await expect(home.locator(".step-item")).toHaveCount(3);
  await expect(home.getByText(/left out/)).toHaveCount(0);
});

test("a step whose picture is not in the file is said, not dropped in silence", async ({
  page,
}) => {
  await openDemo(page, true);
  await expect(page.locator(".step-item")).toHaveCount(2);
  await expect(page.getByText("1 step was left out")).toBeVisible();
});

test("what is edited while a translation is on its way stays", async ({ page }) => {
  const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };
  let answer = () => {};
  const edited = new Promise<void>((resolve) => {
    answer = resolve;
  });
  let asked = false;
  await page.route(/models\.dev|openrouter\.ai/, (r) => r.abort());
  await page.route("http://localhost:9999/**", async (route) => {
    const req = route.request();
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    if (req.url().endsWith("/models"))
      return route.fulfill({ json: { data: [{ id: "mock" }] }, headers: cors });
    const { messages } = req.postDataJSON() as { messages: { content: unknown }[] };
    const last = messages.at(-1)?.content;
    const text = typeof last === "string" ? last : ((last as { text: string }[])[0]?.text ?? "");
    let content = "ok";
    if (text.includes('"steps"')) {
      asked = true;
      await edited;
      const { steps } = JSON.parse(text) as { steps: { id: string }[] };
      content = JSON.stringify({
        title: "Traduit",
        description: "",
        intro: null,
        outro: null,
        steps: steps.map((s, i) => ({ id: s.id, title: `Étape ${i + 1}`, body: "" })),
      });
    }
    await route.fulfill({
      headers: cors,
      json: {
        id: "1",
        object: "chat.completion",
        created: 1,
        model: "mock",
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      },
    });
  });
  await openDemo(page);
  await page.getByRole("button", { name: "AI", exact: true }).click();
  await page.getByRole("button", { name: "Set up", exact: true }).click();
  await page.getByRole("button", { name: "Custom endpoint" }).click();
  await page.getByLabel("Endpoint").fill("http://localhost:9999/v1");
  await page.getByLabel("Model name").fill("mock");
  await page.getByRole("button", { name: "Save" }).click();
  await page.keyboard.press("Escape");
  await page.getByRole("tab", { name: "Demo", exact: true }).click();
  await page.getByRole("button", { name: "Translate" }).click();
  await expect.poll(() => asked).toBe(true);
  await title(page).fill("My own title");
  answer();
  await page.getByRole("tab", { name: "Step", exact: true }).click();
  await expect(page.getByLabel("Title", { exact: true })).toHaveValue("Étape 1");
  await expect(title(page)).toHaveValue("My own title");
});

test("the keyboard stays with the demo after a click, and Enter opens the final link", async ({
  page,
  context,
}) => {
  await context.route("https://example.com/**", (r) => r.fulfill({ body: "started" }));
  await openDemo(page);
  await page.getByRole("button", { name: "Share", exact: true }).click();
  await page.getByRole("button", { name: "Create link" }).click();
  const link = await page.getByLabel("Share link").inputValue();

  // In an embed, the player only hears the keys of what has the focus inside it.
  const embed = await context.newPage();
  await embed.goto(link.replace("#/play/", "#/embed/"));
  await embed.getByRole("button", { name: "Next", exact: true }).click();
  await expect(embed.getByText("2 / 3")).toBeVisible();
  await embed.keyboard.press("ArrowRight");
  await expect(embed.getByText("3 / 3")).toBeVisible();

  const full = await context.newPage();
  await full.goto(link);
  await expect(full.getByText("1 / 3")).toBeVisible();
  for (let i = 0; i < 3; i++) await full.keyboard.press("ArrowRight");
  const popup = full.waitForEvent("popup", { timeout: 5000 });
  await full.getByRole("link", { name: "Try it" }).focus();
  await full.keyboard.press("Enter");
  await expect((await popup).getByText("started")).toBeVisible();
});

test("the arrow keys nudge the selected box, and one undo takes it back", async ({ page }) => {
  await openDemo(page);
  const box = page.locator(".layer-hotspot");
  await box.click();
  const before = await box.boundingBox();
  await page.keyboard.press("Shift+ArrowRight");
  await expect.poll(async () => (await box.boundingBox())?.x).toBeGreaterThan((before?.x ?? 0) + 5);
  expect((await box.boundingBox())?.width).toBeCloseTo(before?.width ?? 0, 0);
  await page.getByRole("button", { name: /^Undo/ }).click();
  await expect.poll(async () => (await box.boundingBox())?.x).toBeCloseTo(before?.x ?? 0, 0);
});

test("a browser that gives no access to its storage still opens", async ({ page }) => {
  await page.addInitScript(() => {
    for (const name of ["indexedDB", "localStorage"]) {
      Object.defineProperty(window, name, {
        get() {
          throw new DOMException("denied", "SecurityError");
        },
      });
    }
  });
  await page.goto("./");
  await expect(page.getByRole("heading", { name: /Record your screen/ })).toBeVisible();
  await expect(page.getByText("Saved demos cannot be read in this browser")).toBeVisible();
});

test("on a phone nothing runs off the screen, and fields do not zoom the page", async ({
  browser,
}) => {
  const context = await browser.newContext({
    viewport: { width: 360, height: 760 },
    hasTouch: true,
    isMobile: true,
  });
  const page = await context.newPage();
  // What sticks out of a 360 px screen and cannot be scrolled to inside its own box.
  const outside = () =>
    page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>("main *, header *")]
        .filter((el) => {
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.right <= 361) return false;
          for (let up = el.parentElement; up; up = up.parentElement) {
            if (getComputedStyle(up).overflowX !== "visible") return false;
          }
          return true;
        })
        .map((el) => `${el.tagName}.${el.className} "${el.textContent?.trim().slice(0, 30)}"`),
    );
  const small = () =>
    page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>("input.input, textarea, select, .title-input")]
        .filter((el) => el.offsetWidth && Number.parseFloat(getComputedStyle(el).fontSize) < 16)
        .map((el) => el.outerHTML.slice(0, 80)),
    );
  await openDemo(page);
  expect(await outside()).toEqual([]);
  expect(await small()).toEqual([]);
  await page.goto("./#/");
  await expect(page.locator(".project-list")).toBeVisible();
  expect(await outside()).toEqual([]);
  await page.goto("./#/record");
  await expect(page.getByRole("button", { name: "Start recording" })).toBeVisible();
  expect(await outside()).toEqual([]);
  expect(await small()).toEqual([]);
  await context.close();
});

test("a token typed before the saved one is read stays, and publishes", async ({ page }) => {
  // The browser takes its time to answer whether an older version left a token.
  await page.addInitScript(() => {
    const open = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function (...args: [string, number?]) {
      if (args[0] !== "stepcast-vault") return open.apply(this, args);
      const request = {} as { onerror?: () => void };
      (window as unknown as { answer: () => void }).answer = () => request.onerror?.();
      return request as unknown as IDBOpenDBRequest;
    };
  });
  await page.route("https://api.github.com/gists", (r) =>
    r.fulfill({ status: 201, json: { id: "0123456789abcdef0123" } }),
  );
  await openDemo(page);
  await page.getByRole("button", { name: "Share", exact: true }).click();
  await page.getByLabel("GitHub token").fill("ghp_test");
  await page.waitForFunction(() => "answer" in window);
  await page.evaluate(() => (window as unknown as { answer: () => void }).answer());
  await page.getByRole("button", { name: "Publish" }).click();
  await expect(page.getByLabel("Gist link")).toHaveValue(/0123456789abcdef0123/);
});
