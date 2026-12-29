// Security headers of the exported app. `public/_headers` is their only source; Next.js
// writes scripts into its pages that differ with every build, so their hashes come last.
import { createHash } from "node:crypto";
import { globSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** The headers that `_headers` lists for a path, as [name, value]; without one, those of every page. */
export function pageHeaders(source, path = "/*") {
  const section = source.split(/^(?=\/)/m).find((part) => part.startsWith(`${path}\n`)) ?? "";
  return [...section.matchAll(/^ {2}([\w-]+): (.+)$/gm)].map(([, name, value]) => [name, value]);
}

/** Allows exactly the scripts that `pages` contain. */
export function allowInlineScripts(source, pages) {
  const scripts = pages.flatMap((html) => [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(([, script]) => script));
  const hashes = new Set(scripts.map((script) => `'sha256-${createHash("sha256").update(script).digest("base64")}'`));
  return source.replace(/^(?!#)(.*)INLINE_SCRIPTS/m, (_, before) => before + [...hashes].join(" "));
}

/** The same headers for nginx, to include in the `server` block that serves `out/`. */
export function nginxConf(source) {
  const security = pageHeaders(source).map(([name, value]) => `add_header ${name} "${value}" always;`);
  // Without `always`, so that a missing file is not cached for a year.
  const caching = pageHeaders(source, "/_next/static/*").map(([name, value]) => `add_header ${name} "${value}";`);
  return `# Made by the build. Goes into the \`server\` block that serves out/.
# A \`location\` with an \`add_header\` of its own drops all of these and has to repeat them.
${security.join("\n")}

error_page 404 /404.html;
location / {
  try_files $uri $uri.html $uri/ =404;
}
location /_next/static/ {
  ${[...caching, ...security].join("\n  ")}
}
`;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const file = join("out", "_headers");
  const pages = globSync("out/**/*.html").map((path) => readFileSync(path, "utf8"));
  const headers = allowInlineScripts(readFileSync(file, "utf8"), pages);
  writeFileSync(file, headers);
  writeFileSync("nginx.conf", nginxConf(headers));
}
