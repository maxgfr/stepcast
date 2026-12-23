import { describe, expect, it } from "bun:test";
import { auditHtml, CSP } from "./build";

describe("build audit", () => {
  it("refuses inline scripts, handlers, styles and external URLs", () => {
    expect(() => auditHtml("<script>alert(1)</script>")).toThrow("inline <script>");
    expect(() => auditHtml('<img src="x.png" onerror="x()">')).toThrow("inline event handler");
    expect(() => auditHtml("<style>a{}</style>")).toThrow("inline <style>");
    expect(() => auditHtml('<script src="https://cdn.example/x.js"></script>')).toThrow(
      "external URL",
    );
    expect(() => auditHtml('<link href="/abs.css">')).toThrow("absolute path");
    expect(() => auditHtml('<script type="module" src="./index.js"></script>')).not.toThrow();
  });

  it("accepts the description for search engines, and only this site as canonical", async () => {
    const page = await Bun.file(new URL("../index.html", import.meta.url)).text();
    for (const tag of [/<title>/g, /name="description"/g, /rel="canonical"/g, /"og:title"/g])
      expect(page.match(tag)).toHaveLength(1);
    const tags = page.match(
      /<link rel="canonical"[^>]*>|<script type="application\/ld\+json">.*<\/script>/g,
    );
    expect(tags).toHaveLength(2);
    expect(() => auditHtml(tags?.join("") ?? "")).not.toThrow();
    expect(() => auditHtml('<link rel="canonical" href="https://example.com/">')).toThrow(
      "external URL",
    );
    expect(() => auditHtml('<script type="application/ld+json">alert(1)</script>')).toThrow();
  });

  it("allows WebAssembly, but no JavaScript eval or third-party script", () => {
    expect(CSP).toContain("script-src 'self'");
    expect(CSP).toContain("'wasm-unsafe-eval'");
    expect(CSP).not.toContain("'unsafe-eval'");
    expect(CSP).not.toContain("unsafe-inline");
  });
});
