import "fake-indexeddb/auto";
import { canonicalDecimal as vmCanonicalDecimal, runtimeInfo, VmChain } from "@xian-tech/vm";
import { describe, expect, it } from "vitest";

import { buildKwargs, extractMethods, stringifyJson, canonicalDecimal } from "@xian-tech/types/contract-arguments";
import { VmEngine } from "@/lib/engine/vm-engine";
import type { BlockEnvironment, Metering } from "@/lib/engine/types";
import { PlaygroundController } from "@/lib/playground/controller";
import { DEFAULT_CONTRACT, DEFAULT_ENVIRONMENT, parseWorkspaceDoc } from "@/lib/workspace/model";
import { createWorkspaceStore, type WorkspaceStore } from "@/lib/workspace/persistence";

const env: BlockEnvironment = DEFAULT_ENVIRONMENT;
const metered: Metering = { enabled: true, chiLimit: "" };
const engine = () => new VmEngine({ createChain: () => new VmChain(), importChain: (s) => VmChain.importState(s) });

function workspace() {
  const store: WorkspaceStore = {
    load: async () => null,
    save: async () => "saved",
    clear: async () => {},
    available: () => true,
  };
  return new PlaygroundController({ engine: engine(), store, notify: () => {} });
}

describe("VmEngine on the real @xian-tech/vm", () => {
  it("loads the browser VM with the current proof hosts", () => {
    expect(JSON.parse(runtimeInfo())).toMatchObject({
      execution_revision: "xvm-execution-22",
      compiler_admission_revision: "xian-admission-10",
      zk: false,
      matrict: true,
    });
  });

  it("deploys the default contract and runs a transfer", async () => {
    const vm = engine();
    const deployed = await vm.deploy({ signer: "demo", name: "con_demo_token", source: DEFAULT_CONTRACT, constructorKwargs: "{}", environment: env, metering: metered });
    expect(deployed).toMatchObject({ ok: true, rejected: false });
    const contracts = await vm.contracts();
    expect(contracts.map((c) => c.name)).toContain("con_demo_token");
    const token = contracts.find((c) => c.name === "con_demo_token")!;
    const transfer = extractMethods(token.vmIrJson).exports.find((m) => m.name === "transfer")!;

    const short = buildKwargs(transfer, { to: "bob", amount: "25" });
    if (!short.ok) throw new Error("kwargs");
    const failed = await vm.call({ signer: "demo", contract: "con_demo_token", function: "transfer", kwargs: stringifyJson(short.kwargs), environment: env, metering: metered });
    expect(failed).toMatchObject({ ok: false, rejected: false, error: "Insufficient balance." });

    const ok = await vm.call({ signer: "treasury", contract: "con_demo_token", function: "transfer", kwargs: stringifyJson(short.kwargs), environment: env, metering: metered });
    expect(ok.ok).toBe(true);
    expect(ok.chiUsed).toBeGreaterThan(0);
    expect(ok.writes).toEqual(expect.arrayContaining([{ key: "con_demo_token.balances:bob", value: "25" }]));
    const state = await vm.state();
    expect(state).toEqual(expect.arrayContaining([{ key: "con_demo_token.balances:treasury", value: "975" }]));
  });

  it("refuses a bare float in kwargs before running", async () => {
    const vm = engine();
    await vm.deploy({ signer: "demo", name: "con_demo_token", source: DEFAULT_CONTRACT, constructorKwargs: "{}", environment: env, metering: metered });
    const refused = await vm.call({ signer: "treasury", contract: "con_demo_token", function: "transfer", kwargs: '{"to":"bob","amount":1.5}', environment: env, metering: metered });
    expect(refused).toMatchObject({ ok: false, rejected: true });
  });

  it("round trips the chain through a snapshot", async () => {
    const vm = engine();
    await vm.deploy({ signer: "demo", name: "con_demo_token", source: DEFAULT_CONTRACT, constructorKwargs: "{}", environment: env, metering: metered });
    const snapshot = await vm.exportSnapshot();
    const other = engine();
    await other.importSnapshot(snapshot);
    expect(await other.state()).toEqual(await vm.state());
  });

  it("refuses a portable export that would drop a factory-created contract", async () => {
    const first = workspace();
    await first.init();
    first.setEditor({
      contractName: "con_factory",
      code: 'import submission\n@export\ndef spawn(code: str):\n    submission.submit_contract(name="con_child", code=code)\n',
    });
    expect(await first.deploy("{}")).toMatchObject({ ok: true });
    expect(first.exportDoc().contracts.map(({ name }) => name)).toEqual(["con_factory"]);
    const kwargs = JSON.stringify({ code: "@export\ndef read():\n    return 17\n" });
    expect(await first.call("con_factory", "spawn", kwargs)).toMatchObject({ ok: true });
    expect(() => first.exportDoc()).toThrow(/con_child/);
    expect(await first.call("con_child", "read", "{}")).toMatchObject({ ok: true, result: "17" });
  });

  it.each([true, false])("reloads locally deployed system contracts (snapshot: %s)", async (hasSnapshot) => {
    const store = createWorkspaceStore(`system-contract-reload-${hasSnapshot}`);
    const first = new PlaygroundController({ engine: engine(), store, notify: () => {} });
    await first.init();
    await first.updateEnvironment({ signer: "sys" });
    first.setEditor({ contractName: "sample_token" });
    expect(await first.deploy("{}")).toMatchObject({ ok: true });
    await first.updateEnvironment({ signer: "treasury" });
    expect(await first.call("sample_token", "transfer", '{"to":"bob","amount":25}')).toMatchObject({ ok: true });
    expect(() => first.exportDoc()).toThrow(/invalid contract name/);
    await first.saveNow();
    if (!hasSnapshot) {
      const workspace = await store.load();
      if (!workspace) throw new Error("Expected a saved workspace");
      await store.save({ ...workspace, snapshot: null });
    }

    const reloaded = new PlaygroundController({ engine: engine(), store, notify: () => {} });
    await reloaded.init();
    expect(await reloaded.call("sample_token", "balance_of", '{"account":"bob"}')).toMatchObject({
      ok: true,
      result: "25",
    });
    expect(reloaded.getState().doc.contracts.map(({ name }) => name)).toEqual(["sample_token"]);
  });

  it("leaves the chain unchanged if a state edit contains an invalid key", async () => {
    const vm = engine();
    await vm.deploy({ signer: "demo", name: "con_demo_token", source: DEFAULT_CONTRACT, constructorKwargs: "{}", environment: env, metering: metered });
    const before = await vm.state();

    await expect(vm.writeState([
      { key: "con_demo_token.balances:treasury", value: "40" },
      { key: `con_demo_token.balances:${"é".repeat(256)}`, value: "1" },
    ])).rejects.toThrow(/key/i);
    await expect(vm.writeState([
      { key: "con_demo_token.balances:treasury", value: "" },
    ])).rejects.toThrow(/not JSON/);

    expect(await vm.state()).toEqual(before);
  });

  it("replays a portable workspace using the original deployment settings", async () => {
    const first = workspace();
    await first.init();
    first.setEditor({
      contractName: "con_owner",
      code: "@construct\ndef seed():\n    assert ctx.signer == 'demo', 'Unexpected deployer'\n\n@export\ndef ready():\n    return True\n",
    });
    expect((await first.deploy("{}"))?.ok).toBe(true);
    await first.updateEnvironment({ signer: "alice" }, { chiLimit: "1" });
    const portable = parseWorkspaceDoc(JSON.parse(JSON.stringify(first.exportDoc())));

    const second = workspace();
    await second.init();
    expect(await second.importDoc(portable, "file")).toBe(true);
    expect(second.getState().contracts.map((contract) => contract.name)).toContain("con_owner");
    expect(second.getState().doc.environment.signer).toBe("alice");
    expect(second.getState().doc.metering.chiLimit).toBe("1");
  });

  it.each(["ordinary", "legacy baseline", "removed dependency", "replaced dependency"])("replays historical constructor state with %s", async (scenario) => {
    let first = workspace();
    await first.init();
    const counterSource = "value = Variable()\n\n@construct\ndef seed():\n    value.set(0)\n\n@export\ndef store(number: int):\n    value.set(number)\n\n@export\ndef read():\n    return value.get()\n";
    first.setEditor({
      contractName: "con_counter",
      code: counterSource,
    });
    expect((await first.deploy("{}"))?.ok).toBe(true);
    expect((await first.call("con_counter", "store", '{"number":7}'))?.ok).toBe(true);
    if (scenario === "legacy baseline") {
      const legacy = { ...first.exportDoc(), version: 1, replay: undefined };
      first = workspace();
      await first.init();
      expect(await first.importDoc(parseWorkspaceDoc(legacy), "legacy file")).toBe(true);
    }
    first.setEditor({
      contractName: "con_snapshot",
      code: "import con_counter\n\ncaptured = Variable()\n\n@construct\ndef seed():\n    assert con_counter.read() == 7, 'Unexpected historical value'\n    captured.set(con_counter.read())\n\n@export\ndef read():\n    return captured.get()\n",
    });
    expect((await first.deploy("{}"))?.ok).toBe(true);
    if (scenario === "removed dependency" || scenario === "replaced dependency") {
      await first.removeContract("con_counter");
    }
    if (scenario === "replaced dependency") {
      first.setEditor({ contractName: "con_counter", code: counterSource });
      expect((await first.deploy("{}"))?.ok).toBe(true);
    }
    if (scenario !== "removed dependency") {
      expect((await first.call("con_counter", "store", '{"number":11}'))?.ok).toBe(true);
    }

    const second = workspace();
    await second.init();
    const exported = parseWorkspaceDoc(JSON.parse(JSON.stringify(first.exportDoc())));
    expect(exported.version).toBe(2);
    expect(await second.importDoc(exported, "file")).toBe(true);
    expect(second.getState().state).toContainEqual({ key: "con_snapshot.captured", value: "7" });
    if (scenario === "removed dependency") {
      const names = second.getState().contracts.map((contract) => contract.name);
      expect(names).toEqual(first.getState().contracts.map((contract) => contract.name));
      expect(names).not.toContain("con_counter");
    } else {
      expect((await second.call("con_snapshot", "read", "{}"))?.result).toBe("7");
      expect((await second.call("con_counter", "read", "{}"))?.result).toBe("11");
    }
  });

  it("preserves prototype-named dictionary data and optional parameter defaults", async () => {
    const vm = engine();
    const source = "@export\ndef choose(constructor: str = 'treasury', data: dict = None):\n    return [constructor, data['__proto__']]\n";
    const deployed = await vm.deploy({ signer: "demo", name: "con_keys", source, constructorKwargs: "{}", environment: env, metering: metered });
    expect(deployed.ok).toBe(true);
    const methods = extractMethods((await vm.contracts()).find((contract) => contract.name === "con_keys")!.vmIrJson);
    const method = methods.exports.find((entry) => entry.name === "choose")!;
    const kwargs = buildKwargs(method, { data: '{"__proto__":"payload"}' });
    expect(kwargs.ok, JSON.stringify({ method, kwargs })).toBe(true);
    if (!kwargs.ok) throw new Error("kwargs");
    const result = await vm.call({ signer: "demo", contract: "con_keys", function: "choose", kwargs: stringifyJson(kwargs.kwargs), environment: env, metering: metered });
    expect(result).toMatchObject({ ok: true, result: '["treasury","payload"]' });
  });

  it("agrees with the VM's own decimal canonicalizer (differential)", () => {
    const samples = [
      "1.50", "-.5", "+0012300e-2", "100000e-35", "-0e9999999999999999999999", "0", "5.", "1E+3",
      `${"9".repeat(61)}.${"9".repeat(30)}`, "", ".", "+", "1e", "1_0", "1e-31", "1e61", " 1", "0.1", "-0",
    ];
    let seed = 7;
    const next = () => (seed = (seed * 48271) % 2147483647);
    const alphabet = "0123456789.-+eE";
    for (let i = 0; i < 2000; i += 1) {
      samples.push(Array.from({ length: 1 + (next() % 12) }, () => alphabet[next() % alphabet.length]).join(""));
    }
    const outcome = (fn: (t: string) => string, text: string) => {
      try {
        return fn(text);
      } catch {
        return "<error>";
      }
    };
    for (const text of samples) {
      expect(outcome(canonicalDecimal, text), JSON.stringify(text)).toBe(outcome(vmCanonicalDecimal, text));
    }
  });
});
