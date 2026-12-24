import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolvePage, safePath } from "./static.ts";

describe("safePath", () => {
  it("accepts ordinary names", () => {
    assert.equal(safePath("/"), "index.html");
    assert.equal(safePath("/assets/index-CFuHEGOM.css"), "assets/index-CFuHEGOM.css");
    assert.equal(safePath("/bar"), "bar");
  });

  it("refuses anything that could leave the directory or name a hidden file", () => {
    for (const bad of ["/..", "/../etc/passwd", "/a/../b", "/.env", "/.git/config", "/a//b", "/a/", "/a\\b", "/a%2e%2e", "/a b", "", "bar", "/a\0b"]) {
      assert.equal(safePath(bad), null, bad);
    }
  });
});

describe("resolvePage", () => {
  const files = new Set(["index.html", "assets/app.js"]);
  const has = (f: string) => files.has(f);

  it("serves files that exist and the app for its own routes", () => {
    assert.equal(resolvePage("/", has), "index.html");
    assert.equal(resolvePage("/assets/app.js", has), "assets/app.js");
    assert.equal(resolvePage("/bar", has), "index.html");
    assert.equal(resolvePage("/tickets/12", has), "index.html");
  });

  it("answers not-found for files we don't have, which is what scanners ask for", () => {
    for (const probe of ["/.env", "/wp-login.php", "/backup.zip", "/CLAUDE.md", "/assets/missing.js", "/.ssh/id_rsa"]) {
      assert.equal(resolvePage(probe, has), null, probe);
    }
  });
});
