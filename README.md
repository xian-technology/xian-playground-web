# xian-playground-web

[![CI](https://github.com/xian-technology/xian-playground-web/actions/workflows/validate.yml/badge.svg)](https://github.com/xian-technology/xian-playground-web/actions/workflows/validate.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

`xian-playground-web` is a playground for Xian smart contracts that needs no node, no
wallet and no account. People write, lint, deploy and call contracts and look at their
state, all in the browser tab.

The contract compiler and the node's own VM run as WebAssembly, so the site is a set of
static files and no contract code or state is sent anywhere. It is built with Next.js,
TypeScript, Tailwind CSS, shadcn/ui and the Monaco editor. The
[user guide](https://docs.xian.technology/tools/playground) introduces it. To deploy to
a real network, use the [IDE](https://github.com/xian-technology/xian-ide-web).

## Overview

```mermaid
flowchart LR
  Editor["Monaco editor"] --> Compiler["@xian-tech/compiler (WASM)<br/>live diagnostics, signatures"]
  UI["Playground UI<br/>PlaygroundController"] --> Worker["Web Worker"]
  Worker --> VM["@xian-tech/vm (WASM)<br/>xian-vm-core, in-memory chain"]
  UI --> IDB["IndexedDB<br/>workspace + chain snapshot"]
  UI --> Share["Share link (#w=...)<br/>Export / Import JSON"]
```

- **Compiler.** `@xian-tech/compiler` gives live diagnostics, and the IR from which the
  call and constructor forms are built.
- **VM.** `@xian-tech/vm` is `xian-vm-core` with an in-memory store. Deployments take the
  same `submission.submit_contract` path as on chain. The VM runs in a Web Worker: a call
  that runs too long is stopped, and a crash restarts the worker from the last saved
  snapshot.
- **Exact values.** Contract values cross the engine boundary as wire JSON text, such as
  `{"__fixed__": "1.5"}` or `{"__big_int__": "..."}`. Nothing passes through a JavaScript
  `number`. Form inputs follow the VM's own rules; a differential test checks the
  TypeScript copy of `canonical_decimal` against the VM's export.

## Quick Start

You need Node.js 24.5 or newer. The lockfile pins the published packages for the VM, the
compiler and the shared types, so no sibling checkout is needed.

```bash
npm ci
npm run dev          # http://localhost:3000
```

Build and preview the static export:

```bash
npm run build        # writes out/
npm run serve        # serves out/ on http://127.0.0.1:3210
```

## Workspaces and Sharing

There is one workspace per browser, kept in IndexedDB: the editor, the environment, the
activity log and a chain snapshot. Without storage the app works for the current tab.
When another tab saves a different workspace, the playground asks which one to keep.
This also applies to **Start fresh** after a failed load. If the VM cannot restart, the
saved workspace stays available for another attempt.

Share links put the workspace in the URL fragment, compressed and limited in size. A
shared or exported workspace carries contract source, deployment settings and public
state. An import recompiles the contracts from source and restores the public state
recorded before each constructor. The export can include earlier state, and the source of
contracts that were later removed.

A contract that another contract created has no deployment record in the editor. It stays
in the local snapshot, and the playground blocks export and sharing while one is present,
so that nothing gets lost silently.

## Hosting

`out/` is plain static files and expects to be served from the site root. The host should:

- serve `.wasm` as `application/wasm`, which streaming compilation needs
- cache `/_next/static/*` (content-hashed) as `public, max-age=31536000, immutable`
- send the security headers, so that the page runs only its own scripts and no other site
  can put it into a frame

The build writes these rules to `out/_headers`, which Netlify and Cloudflare Pages read,
and to `nginx.conf` for nginx. Both come from `public/_headers` and hold the hashes of the
scripts in this build, so publish them together with it. `npm run serve` sends them too.

## Updating the Runtime

Match `@xian-tech/vm` to the exact `xian-tech-vm-core` version of the target node:

```bash
npm install --save-exact @xian-tech/vm@<version>
```

Commit both `package.json` and `package-lock.json`. The compiler and the shared types have
their own versions. Run the unit and browser tests afterwards, and check that saved
workspaces replay correctly before you deploy the static export.

## Principles

- **No server.** Contract code and state stay in the browser.
- **The real VM.** The playground runs the node's engine, not an imitation of it.
- **A test surface, not a node.** There is one local chain per workspace, without
  consensus, peers or accounts to protect.
- **Exact numbers.** Values never lose digits on their way to or from the VM.

## Key Directories

- `src/app/` — Next.js entry; `page.tsx` loads the client-only playground
- `src/components/playground/` — panels, forms, header and Monaco setup
- `src/components/ui/` — shadcn/ui components, owned by this repo
- `src/lib/values/` — strict JSON parser, wire format, exact numbers and display
- `src/lib/contract/` — name rules, method signatures from IR and typed arguments
- `src/lib/engine/` — engine interface, VM adapter, worker RPC and compiler wrapper
- `src/lib/playground/` — the controller: application state and actions
- `src/lib/workspace/` — workspace document, share links, persistence and log
- `scripts/` — static server for previews and browser tests
- `tests/` — `unit/` for Vitest and `e2e/` for Playwright

## Validation

```bash
npm run lint
npm run typecheck
npm test                       # Vitest: unit, component and real-WASM tests
npm run coverage               # the same with coverage (coverage/lcov.info)
npm run build
npx playwright install chromium
npm run test:e2e               # Playwright against out/ on the real VM
```

## Related Docs

- [AGENTS.md](AGENTS.md) — guidance for AI agents and contributors
- [Playground user guide](https://docs.xian.technology/tools/playground)
- [`xian-contracting`](https://github.com/xian-technology/xian-contracting) — the compiler and VM
- [`xian-ide-web`](https://github.com/xian-technology/xian-ide-web) — the IDE, which uses the same compiler package

## License

MIT, see [LICENSE](LICENSE).
