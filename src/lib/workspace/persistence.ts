/**
 * Browser-local persistence of the workspace in IndexedDB. Storage can be
 * missing or blocked (private windows, disabled site data); every access is
 * guarded and the playground keeps working in memory.
 */

import { createStore, get, update, type UseStore } from "idb-keyval";

import type { LogEntry } from "./log";
import { parseWorkspaceDoc, type WorkspaceDoc } from "./model";

export interface UiPrefs {
  selectedContract: string;
  selectedFunction: string;
  inspectContract: string;
  inspectView: "source" | "ir";
  showSystemContracts: boolean;
  showProtectedKeys: boolean;
}

export interface LocalWorkspace {
  doc: WorkspaceDoc;
  ui: UiPrefs;
  log: LogEntry[];
  /** The engine's own snapshot of the chain store (trusted, written by this app). */
  snapshot: string | null;
}

/** "blocked": the browser refuses storage. "elsewhere": another tab saved a workspace this tab has not loaded. */
export type SaveOutcome = "saved" | "blocked" | "elsewhere";

export interface WorkspaceStore {
  load(): Promise<LocalWorkspace | null>;
  /** Leaves another tab's workspace alone unless `overwrite` is set. */
  save(workspace: LocalWorkspace, overwrite?: boolean): Promise<SaveOutcome>;
  /** The same conflict check applies when discarding a broken snapshot. */
  clear(): Promise<"elsewhere" | void>;
  /** False once the browser refused storage. */
  available(): boolean;
}

const KEY = "workspace-v2";

/** Every save gets its own mark, which tells a tab whether the stored workspace is one it knows. */
type StoredWorkspace = LocalWorkspace & { mark?: string };

export function defaultUiPrefs(): UiPrefs {
  return {
    selectedContract: "",
    selectedFunction: "",
    inspectContract: "",
    inspectView: "source",
    showSystemContracts: false,
    showProtectedKeys: false,
  };
}

export function createWorkspaceStore(databaseName = "xian-playground"): WorkspaceStore {
  let store: UseStore | null = null;
  let ok = true;
  // Saved by this tab or loaded into it. Workspaces of earlier versions have no mark.
  const known = new Set<string | undefined>([undefined]);
  const idb = (): UseStore => (store ??= createStore(databaseName, "workspace"));
  const guard = async <T,>(action: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await action();
    } catch {
      ok = false;
      return fallback;
    }
  };
  const write = (workspace?: LocalWorkspace, overwrite = false) =>
    guard<SaveOutcome>(async () => {
      let outcome: SaveOutcome = "saved";
      // One transaction, so no other tab can save between the check and the write.
      await update<StoredWorkspace | undefined>(
        KEY,
        (stored) => {
          if (stored && !overwrite && !known.has(stored.mark)) {
            outcome = "elsewhere";
            return stored;
          }
          if (!workspace) return undefined;
          const mark = `${Date.now()}-${Math.random()}`;
          known.add(mark);
          return { ...workspace, mark };
        },
        idb(),
      );
      return outcome;
    }, "blocked");
  return {
    load: () =>
      guard(async () => {
        const stored = await get<StoredWorkspace>(KEY, idb());
        known.add(stored?.mark);
        return parseLocal(stored);
      }, null),
    save: write,
    clear: async () => {
      if ((await write()) === "elsewhere") return "elsewhere";
    },
    available: () => ok,
  };
}

function parseLocal(value: unknown): LocalWorkspace | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Partial<LocalWorkspace>;
  try {
    return {
      doc: parseWorkspaceDoc(record.doc, { local: true }),
      ui: sanitizeUi({ ...defaultUiPrefs(), ...pickUi(record.ui) }),
      log: Array.isArray(record.log) ? record.log : [],
      snapshot: typeof record.snapshot === "string" ? record.snapshot : null,
    };
  } catch {
    return null;
  }
}

function sanitizeUi(ui: UiPrefs): UiPrefs {
  return ui.inspectView === "ir" ? ui : { ...ui, inspectView: "source" };
}

function pickUi(value: unknown): Partial<UiPrefs> {
  if (typeof value !== "object" || value === null) return {};
  const defaults = defaultUiPrefs();
  return Object.fromEntries(
    Object.entries(value).filter(
      ([key, entry]) => key in defaults && typeof entry === typeof defaults[key as keyof UiPrefs],
    ),
  ) as Partial<UiPrefs>;
}
