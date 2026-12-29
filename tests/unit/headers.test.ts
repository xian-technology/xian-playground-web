import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { allowInlineScripts, nginxConf, pageHeaders } from "../../scripts/headers.mjs";

const source = readFileSync("public/_headers", "utf8");
const hash = (script: string) => `'sha256-${createHash("sha256").update(script).digest("base64")}'`;
const built = allowInlineScripts(source, [
  "<script>one()</script><script src=\"/a.js\"></script><script>\ntwo()</script>",
  "<script>one()</script>",
]);

it("allows the scripts of the built pages by their hash, and no others", () => {
  const policy = Object.fromEntries(pageHeaders(built))["Content-Security-Policy"]!.split("; ");
  expect(policy).toContain(`script-src 'self' 'wasm-unsafe-eval' ${hash("one()")} ${hash("\ntwo()")}`);
  expect(policy).toContain("frame-ancestors 'none'");
});

it("gives nginx the same headers", () => {
  const headers = pageHeaders(built);
  expect(headers.map(([name]) => name)).toEqual(["Content-Security-Policy", "X-Content-Type-Options", "Referrer-Policy"]);
  expect(nginxConf(built).match(/^add_header .*$/gm)).toEqual(headers.map(([name, value]) => `add_header ${name} "${value}" always;`));
});

it("lets browsers keep the build's files from nginx for good, under the same headers", () => {
  const [, location] = nginxConf(built).match(/^location \/_next\/static\/ \{\n([\s\S]*?)^\}/m)!;
  expect(location!.trimEnd().split("\n")).toEqual([
    '  add_header Cache-Control "public, max-age=31536000, immutable";',
    ...pageHeaders(built).map(([name, value]) => `  add_header ${name} "${value}" always;`),
  ]);
});
