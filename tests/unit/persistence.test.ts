import "fake-indexeddb/auto";
import { createStore, set } from "idb-keyval";
import { describe, expect, it, vi } from "vitest";

import { defaultWorkspace, MAX_SOURCE_BYTES, parseWorkspaceDoc } from "@/lib/workspace/model";
import { createWorkspaceStore, defaultUiPrefs, type LocalWorkspace } from "@/lib/workspace/persistence";

const sample = (): LocalWorkspace => ({
  doc: defaultWorkspace(),
  ui: { ...defaultUiPrefs(), selectedContract: "con_demo_token" },
  log: [],
  snapshot: '{"engine":"snapshot"}',
});

describe("workspace persistence", () => {
  it("saves and loads the workspace", async () => {
    const store = createWorkspaceStore("db-1");
    const workspace = sample();
    workspace.doc.contracts.push({
      name: workspace.doc.editor.contractName,
      source: workspace.doc.editor.code,
      constructorKwargs: "{}",
      state: [],
    });
    expect(await store.load()).toBeNull();
    expect(await store.save(workspace)).toBe("saved");
    expect(await store.load()).toEqual(workspace);
  });

  it("keeps the workspace when a local editor draft exceeds the portable source limit", async () => {
    const workspace = sample();
    workspace.doc.editor.code = "é".repeat(MAX_SOURCE_BYTES / 2 + 1);
    const store = createWorkspaceStore("db-large-draft");

    expect(await store.save(workspace)).toBe("saved");
    const loaded = await store.load();
    expect(loaded).not.toBeNull();
    expect(loaded).toEqual(workspace);
    expect(() => parseWorkspaceDoc(workspace.doc)).toThrow(/editor\.code is too large/);
  });

  it("clears the saved workspace", async () => {
    const store = createWorkspaceStore("db-2");
    await store.save(sample());
    await store.clear();
    expect(await store.load()).toBeNull();
  });

  it("loads only the current storage key", async () => {
    const idb = createStore("db-current-key", "workspace");
    const store = createWorkspaceStore("db-current-key");
    await set("workspace-v1", sample(), idb);
    expect(await store.load()).toBeNull();

    const workspace = sample();
    const doc = { ...workspace.doc, version: 2 as const, replay: { baseline: [], steps: [] } };
    expect(await store.save({ ...workspace, doc })).toBe("saved");
    expect(await store.load()).toEqual({ ...workspace, doc });

    await store.clear();
    expect(await store.load()).toBeNull();
  });

  it("ignores a stored record that no longer validates", async () => {
    const store = createWorkspaceStore("db-3");
    await store.save({ ...sample(), doc: { ...sample().doc, format: "broken" } as never });
    expect(await store.load()).toBeNull();
  });

  it("falls back to defaults for unknown UI values", async () => {
    const store = createWorkspaceStore("db-ui");
    await store.save({ ...sample(), ui: { ...sample().ui, inspectView: "weird", showProtectedKeys: "yes" } as never });
    const loaded = await store.load();
    expect(loaded?.ui.inspectView).toBe("source");
    expect(loaded?.ui.showProtectedKeys).toBe(false);
  });

  it("never replaces what another tab saved unless asked to", async () => {
    const [first, second] = [createWorkspaceStore("db-tabs"), createWorkspaceStore("db-tabs")];
    await first.load();
    await second.load();
    const theirs = { ...sample(), snapshot: "theirs" };
    const mine = { ...sample(), snapshot: "mine" };
    expect(await Promise.all([second.save(theirs), second.save(theirs)])).toEqual(["saved", "saved"]);

    expect(await first.save(mine)).toBe("elsewhere");
    expect(await first.save(mine)).toBe("elsewhere");
    expect(await first.load()).toEqual(theirs);

    // The first tab has seen it now, and the second has not seen the next save.
    expect(await first.save(mine)).toBe("saved");
    expect(await second.save(theirs)).toBe("elsewhere");
    expect(await second.save(theirs, true)).toBe("saved");
    expect(await second.save(theirs)).toBe("saved");
    expect(await first.save(mine)).toBe("elsewhere");

    await second.clear();
    expect(await first.save(mine)).toBe("saved");
  });

  it("goes on from a workspace saved by an earlier version", async () => {
    await set("workspace-v2", sample(), createStore("db-earlier", "workspace"));
    const store = createWorkspaceStore("db-earlier");
    await store.load();
    expect(await store.save(sample())).toBe("saved");
  });

  it("keeps working when the browser blocks storage", async () => {
    const spy = vi.spyOn(indexedDB, "open").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    const store = createWorkspaceStore("db-4");
    expect(await store.save(sample())).toBe("blocked");
    expect(await store.load()).toBeNull();
    expect(store.available()).toBe(false);
    await expect(store.clear()).resolves.toBeUndefined();
    spy.mockRestore();
  });
});
