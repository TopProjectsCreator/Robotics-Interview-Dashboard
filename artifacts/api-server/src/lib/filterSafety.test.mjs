import assert from "node:assert/strict";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const dashboardRoot = path.resolve(here, "../../../robotics-interview-dashboard");
const shippedRoots = [
  path.join(dashboardRoot, "src"),
  path.join(dashboardRoot, "public"),
  path.join(dashboardRoot, "index.html"),
];

const textExtensions = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".html",
  ".css", ".json", ".md", ".txt", ".svg", ".xml", ".yaml", ".yml",
]);

const anonymousProxyHosts = [
  "cors.isomorphic-git.org",
  "corsproxy.io",
  "api.allorigins.win",
  "api.codetabs.com",
  "thingproxy.freeboard.io",
  "cors-anywhere.herokuapp.com",
  "whateverorigin.org",
  "crossorigin.me",
  "yacdn.org",
  "12ft.io",
  "r.jina.ai",
];

async function walk(target, files = []) {
  const info = await stat(target);
  if (info.isFile()) {
    files.push(target);
    return files;
  }
  const entries = await readdir(target, { withFileTypes: true });
  for (const entry of entries) {
    await walk(path.join(target, entry.name), files);
  }
  return files;
}

async function shippedTextFiles() {
  const files = [];
  for (const root of shippedRoots) {
    for (const file of await walk(root)) {
      if (!textExtensions.has(path.extname(file).toLowerCase())) continue;
      const info = await stat(file);
      if (info.size > 2 * 1024 * 1024) continue;
      files.push(file);
    }
  }
  return files;
}

test("shipped frontend code references no anonymous CORS proxy hosts", async () => {
  const offenders = [];
  for (const file of await shippedTextFiles()) {
    const source = (await readFile(file, "utf8")).toLowerCase();
    for (const host of anonymousProxyHosts) {
      if (source.includes(host)) {
        offenders.push(`${path.relative(dashboardRoot, file)} -> ${host}`);
      }
    }
  }
  assert.deepEqual(
    offenders,
    [],
    "A public CORS/anonymous-proxy host is shipped to browsers; Securly can label the whole site Anonymous Proxies.",
  );
});

test("in-browser git never falls back to an implicit proxy", async () => {
  const gitSource = await readFile(path.join(dashboardRoot, "src/lib/codeGit.ts"), "utf8");
  assert.doesNotMatch(gitSource, /DEFAULT_CORS_PROXY/, "codeGit.ts must not define a default proxy");
  assert.doesNotMatch(gitSource, /corsProxy\s*:/, "codeGit.ts must not pass a corsProxy to isomorphic-git");
});
