/**
 * The demos on a storage of the user's own (localkeep, on a GitHub repository in memory). What must
 * hold: nothing is lost, nothing is asked of the network nor loaded while it is off, nothing
 * readable leaves the device, and a recording never does.
 */
import { readFileSync } from "node:fs";
import { type Browser, expect, type Page, test } from "@playwright/test";
import {
  connectGithub,
  copySetupCode,
  enterSetupCode,
  eraseBrowserData,
  expectConnected,
  type FakeGithub,
  fakeGithub,
  panel,
  requestsOutside,
  serveGithub,
  syncNow,
} from "./fake-github";

interface Demo {
  title: string;
  steps: { id: string; image: string; title: string; body: string }[];
}
interface Project {
  id: string;
  demo: Demo;
  frames: { asset: string }[];
  recording: string | null;
  updatedAt: number;
  hereOnly?: string;
}
interface Stored {
  projects: Project[];
  blobs: Record<string, { type: string; base64: string }>;
}
/** What the version before this one stored, written by its own build: a video, and a file opened. */
const BEFORE = JSON.parse(
  readFileSync(new URL("fixtures/storage-before-sync.json", import.meta.url), "utf8"),
) as Stored;
const [TOUR, INVOICE] = BEFORE.projects as [Project, Project];
const FILE = "localkeep/stepcast.lk";

/** Everything in the app's own database, as it is stored. */
const stored = (page: Page) =>
  page.evaluate(async () => {
    const answer = <T>(request: IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    const db = await answer(indexedDB.open("stepcast", 1));
    const tx = db.transaction(["projects", "blobs"]);
    const [projects, keys, blobs] = await Promise.all([
      answer(tx.objectStore("projects").getAll()),
      answer(tx.objectStore("blobs").getAllKeys()),
      answer(tx.objectStore("blobs").getAll()),
    ]);
    db.close();
    const text = async (blob: Blob) => {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let out = "";
      for (const byte of bytes) out += String.fromCharCode(byte);
      return btoa(out);
    };
    const entries = await Promise.all(
      keys.map(async (key, i) => [
        String(key),
        { type: blobs[i].type, base64: await text(blobs[i]) },
      ]),
    );
    return { projects, blobs: Object.fromEntries(entries) };
  }) as Promise<Stored>;

/** Writes in the app's database, from a page of the origin that is not the app. */
async function write(page: Page, given: Partial<Stored>) {
  await page.goto("./llms.txt");
  await page.evaluate(
    ({ projects = [], blobs = {} }) =>
      new Promise<void>((resolve, reject) => {
        const request = indexedDB.open("stepcast", 1);
        request.onerror = () => reject(request.error);
        request.onupgradeneeded = () => {
          request.result.createObjectStore("projects", { keyPath: "id" });
          request.result.createObjectStore("blobs");
        };
        request.onsuccess = () => {
          const tx = request.result.transaction(["projects", "blobs"], "readwrite");
          for (const project of projects) tx.objectStore("projects").put(project);
          for (const [key, { type, base64 }] of Object.entries(blobs)) {
            const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
            tx.objectStore("blobs").put(new Blob([bytes], { type }), key);
          }
          tx.oncomplete = () => {
            request.result.close();
            resolve();
          };
        };
      }),
    given,
  );
}

const project = async (page: Page, id: string) =>
  (await stored(page)).projects.find((p) => p.id === id);
const card = (page: Page, name: string) => page.getByRole("link", { name: new RegExp(name) });
const title = (page: Page) => page.getByLabel("Demo title");
const stepTitle = (page: Page) => page.getByLabel("Title", { exact: true });
const text = (page: Page) => page.getByLabel("Text", { exact: true });
const keepIt = (page: Page) => page.getByRole("button", { name: "Keep it" });

async function openBefore(page: Page) {
  await write(page, BEFORE);
  await page.goto("./");
  await expect(card(page, "Checkout tour")).toBeVisible();
}
const home = (page: Page) => page.getByRole("button", { name: "All demos" }).click();
async function edit(page: Page, id: string) {
  await page.goto(`./#/edit/${id}`);
  await expect(title(page)).toBeVisible();
}
async function openPanel(page: Page) {
  if (await title(page).isVisible()) await home(page);
  const open = page.getByRole("button", { name: "Set up your storage" });
  await expect(open.or(panel(page))).toBeVisible();
  if (await open.isVisible()) await open.click();
  await expect(panel(page)).toBeVisible();
}
async function connect(page: Page) {
  await openPanel(page);
  await connectGithub(page);
  await expectConnected(page);
}
async function sync(page: Page) {
  await openPanel(page);
  await syncNow(page);
  await expect(panel(page).getByRole("alert")).toBeEmpty();
}
async function remove(page: Page, name: string): Promise<string> {
  let asked = "";
  page.once("dialog", (d) => {
    asked = d.message();
    void d.accept();
  });
  await page.getByRole("button", { name: `Delete ${name}` }).click();
  await expect(page.getByRole("button", { name: `Delete ${name}` })).toHaveCount(0);
  return asked;
}

async function exportFile(page: Page): Promise<string> {
  await openPanel(page);
  const download = page.waitForEvent("download");
  await panel(page).getByRole("button", { name: "Export to a file" }).click();
  return (await download).path();
}
/** Resolves with what the panel says came of it. */
async function importFile(page: Page, path: string, replace = false): Promise<string> {
  await openPanel(page);
  await panel(page).getByLabel("File to import").setInputFiles(path);
  if (replace) await panel(page).getByLabel("Replace everything").check();
  await panel(page).getByRole("button", { name: "Import the file" }).click();
  if (replace) await panel(page).getByRole("button", { name: "Replace everything" }).click();
  const said = panel(page).getByRole("status");
  await expect(said).toContainText("added,");
  return (await said.textContent()) ?? "";
}

let github: FakeGithub;
test.beforeEach(async ({ context }) => {
  github = fakeGithub();
  await serveGithub(context, github);
});

async function device(browser: Browser): Promise<Page> {
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL as string });
  await serveGithub(context, github);
  const page = await context.newPage();
  await page.goto("./");
  return page;
}
/** Another device, with what `page` has. */
async function secondDevice(browser: Browser, page: Page) {
  const other = await device(browser);
  await openPanel(other);
  await openPanel(page);
  await enterSetupCode(other, await copySetupCode(page));
  await expectConnected(other);
  return other;
}

test("off, nothing is asked of the network nor loaded, and what was stored before does not change", async ({
  page,
  context,
  baseURL,
}) => {
  const outside = requestsOutside(context, baseURL as string);
  const scripts = new Set<string>();
  context.on("request", (r) => {
    const { pathname } = new URL(r.url());
    if (pathname.endsWith(".js")) scripts.add(pathname);
  });
  await openBefore(page);
  await expect(page.getByRole("button", { name: "Set up your storage" })).toBeVisible();
  const atStart = scripts.size;
  await edit(page, INVOICE.id);
  await expect(page.locator(".step-item")).toHaveCount(2);
  await expect(page.locator(".step-item img").first()).toHaveAttribute("src", /^blob:/);
  await edit(page, TOUR.id);
  await expect(stepTitle(page)).toHaveValue("Open the cart");
  await page.getByRole("button", { name: "Add steps from screenshots" }).click();
  await expect(page.locator(".scrub-video")).toBeVisible();
  await page.goto("./#/");
  await expect(card(page, "Send an invoice")).toBeVisible();

  expect(await stored(page)).toEqual(BEFORE);
  expect(await page.evaluate(() => Object.keys(localStorage))).toEqual([]);
  const databases = () =>
    page.evaluate(async () => (await indexedDB.databases()).map((d) => d.name));
  expect(await databases()).toEqual(["stepcast"]);
  expect(scripts.size).toBe(atStart);
  for (const path of scripts)
    expect(await (await page.request.get(path)).text(), path).not.toContain("localkeep-panel>");

  await page.getByRole("button", { name: "Set up your storage" }).click();
  await expect(panel(page).getByText(/^Off\./)).toBeVisible();
  await edit(page, INVOICE.id);
  await title(page).fill("Edited");
  await expect.poll(async () => (await project(page, INVOICE.id))?.demo.title).toBe("Edited");
  await home(page);
  expect(await remove(page, "Edited")).toBe('Delete "Edited"? This cannot be undone.');
  expect(outside).toEqual([]);
});
test("erased with the browser's data, the demos come back with the setup code, and go on by themselves", async ({
  page,
  context,
}) => {
  await context.clock.install();
  await openBefore(page);
  await connect(page);
  const code = await copySetupCode(page);
  // Connecting changed nothing here, and nothing can be read there.
  expect(await stored(page)).toEqual(BEFORE);
  const sent = [...github.files.values()].map(({ bytes }) => bytes.toString("latin1")).join("\n");
  expect(sent).not.toMatch(/Checkout tour|Send an invoice|image\/webp/);

  await page.goto("./llms.txt");
  await eraseBrowserData(page);
  await page.goto("./");
  await expect(page.getByText("Demos you make are saved in this browser")).toBeVisible();
  await openPanel(page);
  await enterSetupCode(page, code);
  await expectConnected(page);
  await expect(card(page, "Checkout tour").locator("img")).toBeVisible();
  // All but the recording, which was on this device only.
  const { [`${TOUR.id}:recording`]: recording, ...pictures } = BEFORE.blobs;
  expect(recording).toBeDefined();
  const { camera: _, ...tour } = { camera: null, ...TOUR, recording: null };
  expect(await stored(page)).toEqual({ projects: [tour, INVOICE], blobs: pictures });

  // After a reload, in the editor: the front page and its panel are never opened.
  await edit(page, TOUR.id);
  await page.reload();
  await expect(stepTitle(page)).toHaveValue("Open the cart");
  const { sha } = github.files.get(FILE) as { sha: string };
  await stepTitle(page).fill("Open your cart");
  await page.clock.runFor(1000);
  await expect
    .poll(async () => (await project(page, TOUR.id))?.demo.steps[0]?.title)
    .toBe("Open your cart");
  await page.clock.fastForward("02:00");
  await expect.poll(() => github.files.get(FILE)?.sha).not.toBe(sha);
});

test("one demo edited on two devices has the edits of both, on the page that shows it too", async ({
  page,
  browser,
}) => {
  await openBefore(page);
  await connect(page);
  const other = await secondDevice(browser, page);
  await edit(page, INVOICE.id);
  await title(page).fill("Send your first invoice");
  await edit(other, INVOICE.id);
  await text(other).fill("Every invoice is here");
  // Another tab of the second device syncs, while the first one shows the demo.
  const tab = await other.context().newPage();
  await tab.goto("./");
  await sync(page);
  await sync(tab);
  await expect(title(other)).toHaveValue("Send your first invoice");
  await expect(text(other)).toHaveValue("Every invoice is here");
  await expect(card(tab, "Send your first invoice")).toBeVisible();
  // What was typed since goes next to it.
  await stepTitle(other).fill("Open them");
  await expect
    .poll(async () => (await project(other, INVOICE.id))?.demo.steps[0]?.title)
    .toBe("Open them");
  await sync(tab);
  await sync(page);
  const { demo } = (await project(page, INVOICE.id)) as Project;
  expect([demo.title, demo.steps[0]?.title, demo.steps[0]?.body]).toEqual([
    "Send your first invoice",
    "Open them",
    "Every invoice is here",
  ]);
  await other.context().close();
});

test("what was just typed is sent, and the same field changed on both sides is set aside", async ({
  page,
  browser,
}) => {
  await openBefore(page);
  await connect(page);
  const other = await secondDevice(browser, page);
  await edit(page, INVOICE.id);
  await title(page).fill("One");
  await sync(page);
  await edit(other, INVOICE.id);
  await title(other).fill("Two");
  await sync(other);
  await sync(page);
  for (const one of [page, other]) {
    expect((await project(one, INVOICE.id))?.demo.title).toBe("Two");
    await expect(card(one, "Two")).toBeVisible();
  }
  await panel(page)
    .getByRole("button", { name: /^Put back One/ })
    .click();
  await expect(card(page, "One")).toBeVisible();
  await sync(page);
  await sync(other);
  expect((await project(other, INVOICE.id))?.demo.title).toBe("One");
  await other.context().close();
});

test("a demo with large pictures arrives whole", async ({ page, browser }) => {
  await page.goto("./");
  const png = await page.evaluate(() => {
    const c = document.createElement("canvas");
    c.width = 400;
    c.height = 300;
    const ctx = c.getContext("2d") as CanvasRenderingContext2D;
    const noise = ctx.createImageData(400, 300);
    for (let i = 0; i < noise.data.length; i++) noise.data[i] = (i * 7919 * (i % 251)) % 256;
    ctx.putImageData(noise, 0, 0);
    return c.toDataURL("image/png").split(",")[1] as string;
  });
  expect(png.length).toBeGreaterThan(100_000);
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Start from screenshots" }).click();
  await (await chooser).setFiles([
    { name: "1.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") },
  ]);
  await page.getByRole("button", { name: /Manual mode/ }).click();
  await expect(page.locator(".step-item")).toHaveCount(1);
  await connect(page);
  // Too large for the main file: next to it.
  expect([...github.files.keys()].filter((path) => path !== FILE)).toHaveLength(1);
  const other = await secondDevice(browser, page);
  const here = await stored(page);
  expect(await stored(other)).toEqual({
    ...here,
    projects: here.projects.map(({ ...p }) => Object.assign(p, { camera: undefined })),
  });
  expect(here.blobs[Object.keys(here.blobs)[0] as string]?.base64).toBe(png);
  await expect(card(other, "Untitled demo").locator("img")).toBeVisible();
  await other.context().close();
});

test("a demo deleted on one device goes from the other, whose page keeps what is on screen", async ({
  page,
  browser,
}, info) => {
  await openBefore(page);
  await connect(page);
  const other = await secondDevice(browser, page);
  await edit(other, INVOICE.id);
  await expect(page.locator(".project")).toHaveCount(2);
  expect(await remove(page, "Send an invoice")).toContain("from all your devices");
  await sync(page);
  const tab = await other.context().newPage();
  await tab.goto("./");
  await sync(tab);
  await expect(card(tab, "Send an invoice")).toHaveCount(0);
  await expect(other.getByText(/Not saved: it was deleted/)).toBeVisible();
  await expect(other.locator(".step-item")).toHaveCount(2);
  await other.setViewportSize({ width: 390, height: 844 });
  await expect(keepIt(other)).toBeInViewport({ ratio: 1 });
  await other.screenshot({ path: info.outputPath("deleted.png") });
  await other.setViewportSize({ width: 1440, height: 900 });

  // Shown, or typed in, it does not come back by itself.
  await title(other).fill("Still mine");
  await other.waitForTimeout(800);
  await sync(tab);
  expect(await project(other, INVOICE.id)).toBeUndefined();
  await keepIt(other).click();
  await expect(keepIt(other)).toHaveCount(0);
  await expect(other.getByText(/Not saved/)).toHaveCount(0);
  await sync(tab);
  await sync(page);
  expect((await project(page, INVOICE.id))?.demo.title).toBe("Still mine");
  const image = `${INVOICE.id}:${INVOICE.frames[0]?.asset}`;
  expect((await stored(page)).blobs[image]).toEqual(BEFORE.blobs[image]);
  await title(other).fill("Edited since");
  await expect
    .poll(async () => (await project(other, INVOICE.id))?.demo.title)
    .toBe("Edited since");
  await other.context().close();
});

test("a demo deleted elsewhere stays on the device that has its recording, until it is edited", async ({
  page,
  browser,
}) => {
  await openBefore(page);
  await connect(page);
  const other = await secondDevice(browser, page);
  await remove(other, "Checkout tour");
  await sync(other);
  await sync(page);
  await expect(page.getByText(/^Deleted on another device/)).toBeVisible();
  const recording = `${TOUR.id}:recording`;
  expect((await stored(page)).blobs[recording]).toEqual(BEFORE.blobs[recording]);
  await sync(page);
  await sync(other);
  expect(await project(other, TOUR.id)).toBeUndefined();

  await edit(page, TOUR.id);
  await title(page).fill("The tour");
  await sync(page);
  await expect(page.getByText(/^Deleted on another device/)).toHaveCount(0);
  await sync(other);
  await expect(card(other, "The tour")).toBeVisible();
  // Edited there: the recording is still here, and the demo only there.
  await edit(other, TOUR.id);
  await stepTitle(other).fill("From the other one");
  await sync(other);
  await sync(page);
  const here = (await project(page, TOUR.id)) as Project;
  expect([here.recording, here.demo.steps[0]?.title]).toEqual(["recording", "From the other one"]);
  expect((await stored(page)).blobs[recording]).toEqual(BEFORE.blobs[recording]);
  expect((await project(other, TOUR.id))?.recording).toBeNull();

  // Deleted where the recording is: gone everywhere.
  await remove(page, "The tour");
  await sync(page);
  await sync(other);
  for (const one of [page, other]) {
    expect(await project(one, TOUR.id)).toBeUndefined();
    expect(Object.keys((await stored(one)).blobs)).toHaveLength(1);
  }
  await other.context().close();
});

test("a demo that is damaged here never replaces nor deletes the good copy", async ({
  page,
  browser,
}) => {
  await openBefore(page);
  await connect(page);
  const other = await secondDevice(browser, page);
  const damaged = structuredClone(INVOICE);
  (damaged.demo.steps[1] as { image: string }).image = "missing";
  await write(other, { projects: [damaged] });
  await other.goto("./");
  await sync(other);
  await expect(other.getByText(/^One demo of this device cannot be read whole/)).toBeVisible();
  await sync(page);
  expect(await stored(page)).toEqual(BEFORE);
  expect(await project(other, INVOICE.id)).toEqual(damaged);
  await other.context().close();
});

test("nothing is sent while the browser cannot store the last edits", async ({ page }) => {
  await openBefore(page);
  await connect(page);
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args: [unknown, IDBValidKey?]) {
      if (this.name !== "projects") return put.apply(this, args);
      this.transaction.abort();
      return {} as IDBRequest<IDBValidKey>;
    };
    (window as unknown as { room: () => void }).room = () => {
      IDBObjectStore.prototype.put = put;
    };
  });
  await edit(page, INVOICE.id);
  await title(page).fill("Not stored yet");
  await expect(page.getByText(/^Not saved:/)).toBeVisible();
  const { sha } = github.files.get(FILE) as { sha: string };
  await openPanel(page);
  await syncNow(page);
  await expect(panel(page).getByRole("alert")).toContainText("Not stored yet");
  expect(github.files.get(FILE)?.sha).toBe(sha);
  await page.evaluate(() => (window as unknown as { room: () => void }).room());
  await sync(page);
  expect((await project(page, INVOICE.id))?.demo.title).toBe("Not stored yet");
  expect(github.files.get(FILE)?.sha).not.toBe(sha);
});

test("a backup file is added to what is here, and takes no edit away", async ({
  page,
  browser,
}) => {
  await openBefore(page);
  const path = await exportFile(page);

  const other = await device(browser);
  await write(other, { projects: [INVOICE], blobs: BEFORE.blobs });
  await other.goto("./");
  await edit(other, INVOICE.id);
  await title(other).fill("Edited here");
  await importFile(other, path);
  await expect(card(other, "Checkout tour")).toBeVisible();
  await expect(card(other, "Edited here")).toBeVisible();
  await other.context().close();
});

/** The tour, deleted on another device: only this one, which recorded it, still has it. */
async function keptHere(page: Page, other: Page) {
  await remove(other, "Checkout tour");
  await sync(other);
  await sync(page);
  await expect(page.getByText(/^Deleted on another device/)).toBeVisible();
}

test("a demo kept only here is in the backup file, and an older file does not share it again", async ({
  page,
  browser,
}) => {
  await openBefore(page);
  const old = await exportFile(page);
  await edit(page, TOUR.id);
  await title(page).fill("Checkout tour, again");
  await connect(page);
  const other = await secondDevice(browser, page);
  await keptHere(page, other);

  expect(await importFile(page, old)).toContain("0 added, 0 replaced, 0 removed, 1 left");
  await sync(page);
  await sync(other);
  expect(await project(other, TOUR.id)).toBeUndefined();
  expect((await project(page, TOUR.id))?.demo.title).toBe("Checkout tour, again");

  const path = await exportFile(page);
  const third = await device(browser);
  expect(await importFile(third, path)).toContain("2 added");
  await expect(card(third, "Checkout tour, again").locator("img")).toBeVisible();
  // Taken from a file, it is wanted again.
  await edit(third, TOUR.id);
  await title(third).fill("From the file");
  await importFile(page, await exportFile(third));
  await expect(card(page, "From the file")).toBeVisible();
  await expect(page.getByText(/^Deleted on another device/)).toHaveCount(0);
  await sync(page);
  await sync(other);
  await expect(card(other, "From the file")).toBeVisible();
  for (const one of [other, third]) await one.context().close();
});

test("a demo deleted on one storage stays on another one", async ({ page, browser }) => {
  const connectTo = async (folder: string) => {
    await openPanel(page);
    const field = panel(page).getByLabel("Folder", { exact: true });
    if (!(await field.isVisible())) await panel(page).getByText("More settings").click();
    await field.fill(folder);
    await connectGithub(page);
    await expectConnected(page);
  };
  const disconnect = async () => {
    await panel(page).getByRole("button", { name: "Disconnect" }).click();
    await panel(page).getByRole("button", { name: "Disconnect" }).click();
    await expect(panel(page).getByText(/^Off\./)).toBeVisible();
  };
  await openBefore(page);
  await connectTo("second");
  const second = await copySetupCode(page);
  await disconnect();
  await connectTo("first");
  const first = await copySetupCode(page);
  const other = await secondDevice(browser, page);
  await keptHere(page, other);
  await disconnect();
  await enterSetupCode(page, second);
  await expectConnected(page);
  await sync(page);
  const third = await secondDevice(browser, page);
  await expect(card(third, "Checkout tour")).toBeVisible();
  // And it does not come back on the first one.
  await disconnect();
  await enterSetupCode(page, first);
  await expectConnected(page);
  await sync(page);
  await sync(other);
  expect(await project(other, TOUR.id)).toBeUndefined();
  await expect(page.getByText(/^Deleted on another device/)).toBeVisible();
  for (const one of [other, third]) await one.context().close();
});

test("a recorded demo deleted elsewhere while this device was disconnected still gets what comes back", async ({
  page,
  browser,
}) => {
  await openBefore(page);
  const path = await exportFile(page);
  await connect(page);
  const other = await secondDevice(browser, page);
  const code = await copySetupCode(page);
  await panel(page).getByRole("button", { name: "Disconnect" }).click();
  await panel(page).getByRole("button", { name: "Disconnect" }).click();
  await expect(panel(page).getByText(/^Off\./)).toBeVisible();
  await remove(other, "Checkout tour");
  await sync(other);
  await enterSetupCode(page, code);
  await expectConnected(page);
  await expect(page.getByText(/^Deleted on another device/)).toBeVisible();

  await importFile(other, path);
  await edit(other, TOUR.id);
  await title(other).fill("Back, and edited");
  await sync(other);
  await sync(page);
  await expect(card(page, "Back, and edited")).toBeVisible();
  expect((await project(page, TOUR.id))?.recording).toBe("recording");
  await other.context().close();
});

test("an edit undone at once does not bring a deleted demo back", async ({ page, browser }) => {
  await openBefore(page);
  await connect(page);
  const other = await secondDevice(browser, page);
  await remove(other, "Send an invoice");
  await sync(other);
  await edit(page, INVOICE.id);
  await title(page).fill("Never mind");
  await title(page).fill("Send an invoice");
  await page.waitForTimeout(800);
  expect(await project(page, INVOICE.id)).toEqual(INVOICE);
  await sync(page);
  await sync(other);
  for (const one of [page, other]) expect(await project(one, INVOICE.id)).toBeUndefined();
  await other.context().close();
});

test("a version that was put back is not undone by an older file", async ({ page }) => {
  await openBefore(page);
  const first = await exportFile(page);
  await edit(page, INVOICE.id);
  await title(page).fill("Second version");
  const second = await exportFile(page);
  await importFile(page, first, true);
  await expect(card(page, "Send an invoice")).toBeVisible();
  expect(await importFile(page, second)).toContain("0 replaced");

  await importFile(page, second, true);
  await expect(card(page, "Second version")).toBeVisible();
  const { updatedAt } = (await project(page, INVOICE.id)) as Project;
  // The copy made before the last import.
  await panel(page)
    .getByRole("button", { name: /^Put back Before an import/ })
    .first()
    .click();
  await expect(card(page, "Send an invoice")).toBeVisible();
  expect((await project(page, INVOICE.id))?.updatedAt).toBe(updatedAt + 1);
  expect(await importFile(page, second)).toContain("0 replaced");

  // The same once it was deleted, with a file later than what is put back.
  await edit(page, INVOICE.id);
  await title(page).fill("Third version");
  const third = await exportFile(page);
  await remove(page, "Third version");
  await panel(page)
    .getByRole("button", { name: /^Put back Before an import/ })
    .last()
    .click();
  await expect(card(page, "Second version")).toBeVisible();
  expect(await importFile(page, third)).toContain("0 replaced");
});

test("what is typed while a sync is on its way is not lost, nor is what came", async ({
  page,
  context,
  browser,
}) => {
  await context.clock.install();
  await openBefore(page);
  await connect(page);
  const other = await secondDevice(browser, page);
  await edit(other, INVOICE.id);
  await title(other).fill("From the other one");
  await sync(other);

  await edit(page, INVOICE.id);
  // The page also syncs when it opens: that one gets nothing, or it could come before what is typed.
  await page.route(/api\.github\.com/, (route) => route.abort());
  await page.reload();
  await expect(title(page)).toHaveValue("Send an invoice");
  await page.unroute(/api\.github\.com/);
  await page.evaluate(() => {
    // Typed as soon as the sync has read the demos.
    const { getAll } = IDBObjectStore.prototype;
    IDBObjectStore.prototype.getAll = function (...args) {
      const request = getAll.apply(this, args);
      if (this.name === "projects" && this.transaction.objectStoreNames.contains("blobs")) {
        IDBObjectStore.prototype.getAll = getAll;
        this.transaction.addEventListener("complete", () => {
          const field = document.querySelector<HTMLInputElement>("[aria-label='Demo title']");
          if (!field) return;
          field.value = "Typed meanwhile";
          field.dispatchEvent(new Event("input", { bubbles: true }));
        });
      }
      return request;
    };
  });
  await page.clock.fastForward("02:00");
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(title(page)).toHaveValue("Typed meanwhile");
  await page.clock.runFor(10_000);
  await sync(page);
  await expect(card(page, "Typed meanwhile")).toBeVisible();
  await expect(
    panel(page).getByRole("button", { name: /^Put back From the other one/ }),
  ).toBeVisible();
  await other.context().close();
});

test("a file that replaces everything leaves a recorded demo as it is, and says so", async ({
  page,
  browser,
}) => {
  const other = await device(browser);
  await write(other, { projects: [INVOICE], blobs: BEFORE.blobs });
  await other.goto("./");
  const path = await exportFile(other);
  await openBefore(page);
  expect(await importFile(page, path, true)).toContain("0 added, 0 replaced, 0 removed");
  expect(await stored(page)).toEqual(BEFORE);
  await expect(card(page, "Checkout tour")).toBeVisible();
  await expect(page.getByText(/Deleted on another device/)).toHaveCount(0);
  // One without a recording goes.
  await write(page, { projects: [{ ...INVOICE, id: "third" }] });
  await page.goto("./");
  expect(await importFile(page, path, true)).toContain("1 removed");
  await other.context().close();
});

test("a good file repairs a damaged demo, which is counted while sync is off too", async ({
  page,
}) => {
  await openBefore(page);
  const path = await exportFile(page);
  const image = `${INVOICE.id}:${INVOICE.frames[0]?.asset}`;
  await page.goto("./llms.txt");
  const lose = () =>
    page.evaluate(
      (key) =>
        new Promise<void>((resolve) => {
          const request = indexedDB.open("stepcast", 1);
          request.onsuccess = () => {
            const tx = request.result.transaction("blobs", "readwrite");
            tx.objectStore("blobs").delete(key);
            tx.oncomplete = () => {
              request.result.close();
              resolve();
            };
          };
        }),
      image,
    );
  await lose();
  // Edited since the file.
  await write(page, {
    projects: [
      { ...INVOICE, demo: { ...INVOICE.demo, title: "Later" }, updatedAt: INVOICE.updatedAt + 9 },
    ],
  });
  await page.goto("./");
  await openPanel(page);
  const count = page.getByText(/^One demo of this device cannot be read whole/);
  await expect(count).toBeVisible();
  expect(await importFile(page, path)).toContain("1 replaced");
  await expect(count).toHaveCount(0);
  expect((await stored(page)).blobs[image]).toEqual(BEFORE.blobs[image]);
  expect((await project(page, INVOICE.id))?.demo.title).toBe("Later");

  // Beyond repair: only when everything is replaced.
  await write(page, { projects: [{ ...INVOICE, frames: null as never }] });
  await page.goto("./");
  await openPanel(page);
  await expect(count).toBeVisible();
  expect(await importFile(page, path)).toContain("0 replaced");
  expect(await importFile(page, path, true)).toContain("1 replaced");
  expect((await project(page, INVOICE.id))?.frames).toEqual(INVOICE.frames);
  await expect(count).toHaveCount(0);
});

for (const colorScheme of ["light", "dark"] as const) {
  test(`the panel fits a phone, in the colours of the page (${colorScheme})`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme });
    await openBefore(page);
    await openPanel(page);
    await expect(panel(page).getByLabel("Private repository")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
    // The button is filled with the accent of the page.
    const [accent, button] = await panel(page).evaluate((el) => [
      getComputedStyle(document.documentElement).getPropertyValue("--accent"),
      getComputedStyle(el.shadowRoot?.querySelector("button[type=submit]") as Element)
        .backgroundColor,
    ]);
    const rgb = [1, 3, 5].map((i) => Number.parseInt((accent as string).slice(i, i + 2), 16));
    expect(button).toBe(`rgb(${rgb.join(", ")})`);
    await page
      .locator(".storage")
      .screenshot({ path: info.outputPath(`panel-${colorScheme}.png`) });
  });
}
