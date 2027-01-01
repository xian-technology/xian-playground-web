/**
 * The playground's application logic: one writer of the UI state, driven by
 * user actions, talking to the engine and to browser storage. React reads it
 * through `subscribe`/`getState` (useSyncExternalStore).
 */

import { errorMessage } from "@/lib/errors";
import { parseField, extractMethods, type ContractMethods, parseInteger } from "@xian-tech/types/contract-arguments";
import { contractNameError } from "@/lib/contract/names";
import type { ExecutionOutcome, PlaygroundEngine, StateEntry } from "@/lib/engine/types";
import { appendLog, summarizeStateChanges, type LogEntry, type LogInput } from "@/lib/workspace/log";
import {
  defaultWorkspace,
  parseWorkspaceDoc,
  WORKSPACE_LEGACY_VERSION,
  WORKSPACE_REPLAY_VERSION,
  type ContractDeployment,
  type ContractState,
  type EnvironmentSettings,
  type MeteringSettings,
  type PortableContract,
  type ReplayStep,
  type WorkspaceDoc,
  type WorkspaceReplay,
} from "@/lib/workspace/model";
import { defaultUiPrefs, type SaveOutcome, type UiPrefs, type WorkspaceStore } from "@/lib/workspace/persistence";

import { planStateEdit, restoreWrites, toPortableContracts } from "./state-doc";

export interface ContractView {
  name: string;
  source: string;
  vmIrJson: string;
  methods: ContractMethods;
}

export interface RunRecord {
  kind: "deploy" | "call";
  contract: string;
  function: string;
  /** Wire JSON text of the kwargs (or constructor args) that were sent. */
  kwargs: string;
  outcome: ExecutionOutcome;
  /** Whether chi was metered for this run (chi used 0 then means 0, not "unknown"). */
  metered: boolean;
  at: string;
}

export type Busy = "deploy" | "call" | "state" | "workspace" | null;

export interface PlaygroundState {
  /** "ready" once the saved workspace is on screen; the VM may still be starting. */
  phase: "loading" | "ready" | "failed";
  /** The WebAssembly VM: deploys and calls wait for "ready". */
  engine: "starting" | "ready";
  loadError: string | null;
  doc: WorkspaceDoc;
  ui: UiPrefs;
  log: LogEntry[];
  contracts: ContractView[];
  state: StateEntry[];
  lastRun: RunRecord | null;
  busy: Busy;
  storageAvailable: boolean;
  /** Another tab saved its workspace, so nothing is saved here until the user picks one. */
  savedElsewhere: boolean;
}

export type Notify = (level: "success" | "info" | "warning" | "error", message: string) => void;

export interface ControllerDeps {
  engine: PlaygroundEngine;
  store: WorkspaceStore;
  notify: Notify;
}

interface ChainCheckpoint {
  doc: Pick<WorkspaceDoc, "version" | "contracts" | "replay">;
  snapshot: string | null;
}

function chainCheckpoint({ version, contracts, replay }: WorkspaceDoc, snapshot: string | null): ChainCheckpoint {
  return { doc: { version, contracts, replay }, snapshot };
}

const EDITOR_SAVE_DELAY_MS = 400;

export class PlaygroundController {
  private current: PlaygroundState = {
    phase: "loading",
    engine: "starting",
    loadError: null,
    doc: defaultWorkspace(),
    ui: defaultUiPrefs(),
    log: [],
    contracts: [],
    state: [],
    lastRun: null,
    busy: null,
    storageAvailable: true,
    savedElsewhere: false,
  };
  private listeners = new Set<() => void>();
  private checkpoint: ChainCheckpoint | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly deps: ControllerDeps) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getState = (): PlaygroundState => this.current;

  private set(patch: Partial<PlaygroundState>): void {
    this.current = { ...this.current, ...patch };
    for (const listener of this.listeners) listener();
  }

  private log(input: LogInput): void {
    this.set({ log: appendLog(this.current.log, input) });
  }

  private meta(): ContractDeployment[] {
    return this.current.doc.contracts.map(({ name, source, constructorKwargs, deployment }) => ({ name, source, constructorKwargs, deployment }));
  }

  private portableContracts(): PortableContract[] {
    return toPortableContracts(this.meta(), this.current.state);
  }

  private appendReplay(step: ReplayStep, current: PortableContract[]): WorkspaceReplay {
    const { replay, environment, metering } = this.current.doc;
    const baseline = replay?.baseline ?? current.map((contract) => ({
      ...contract,
      deployment: contract.deployment ?? { environment, metering },
    }));
    return { baseline, steps: [...(replay?.steps ?? []), step] };
  }

  /**
   * Show the saved workspace (or the default one) right away, then bring the
   * VM to it; the VM's WebAssembly is the slow part of starting.
   */
  async init(): Promise<void> {
    try {
      const saved = await this.deps.store.load();
      let snapshot = saved?.snapshot ?? null;
      this.checkpoint = chainCheckpoint(saved?.doc ?? this.current.doc, snapshot);
      if (saved) this.set({ doc: saved.doc, ui: saved.ui, log: saved.log });
      this.set({ phase: "ready", storageAvailable: this.deps.store.available() });
      if (snapshot !== null) {
        await this.deps.engine.importSnapshot(snapshot);
      } else if (saved) {
        const contracts = await this.restoreContracts(saved.doc);
        snapshot = await this.deps.engine.exportSnapshot();
        this.set({ doc: { ...this.current.doc, contracts } });
      }
      await this.refresh();
      this.captureChain(snapshot);
      this.set({ engine: "ready" });
    } catch (error) {
      this.set({ phase: "failed", loadError: errorMessage(error) });
    }
  }

  /** Recover from a saved workspace that cannot be loaded: forget it and start over. */
  async startFresh(): Promise<void> {
    if (this.current.busy) return;
    this.set({ busy: "workspace" });
    this.cancelSave();
    this.checkpoint = null;
    try {
      await this.deps.engine.reset();
      await this.refresh();
      const savedElsewhere = (await this.deps.store.clear()) === "elsewhere";
      const doc = defaultWorkspace();
      this.checkpoint = chainCheckpoint(doc, null);
      this.set({
        doc, ui: defaultUiPrefs(), log: [], lastRun: null, loadError: null,
        phase: "ready", engine: "ready", savedElsewhere, storageAvailable: this.deps.store.available(),
      });
    } catch (error) {
      this.set({ phase: "failed", loadError: errorMessage(error) });
    } finally {
      this.set({ busy: null });
    }
  }

  private async refresh(): Promise<void> {
    const [contracts, state] = await Promise.all([this.deps.engine.contracts(), this.deps.engine.state()]);
    this.set({
      contracts: contracts.map((contract) => ({ ...contract, methods: extractMethods(contract.vmIrJson) })),
      state,
    });
  }

  private captureChain(snapshot: string | null): void {
    this.checkpoint = chainCheckpoint({ ...this.current.doc, contracts: this.portableContracts() }, snapshot);
  }

  private async persistChain(): Promise<void> {
    this.captureChain(await this.deps.engine.exportSnapshot());
    await this.persist();
  }

  private async persist(overwrite = false): Promise<SaveOutcome> {
    const checkpoint = this.checkpoint;
    if (!checkpoint) return "blocked";
    const { doc, ui, log } = this.current;
    const outcome = await this.deps.store.save({ doc: { ...doc, ...checkpoint.doc }, ui, log, snapshot: checkpoint.snapshot }, overwrite);
    if (outcome === "blocked" && this.current.storageAvailable) this.set({ storageAvailable: false });
    const savedElsewhere = outcome === "elsewhere";
    if (savedElsewhere !== this.current.savedElsewhere) this.set({ savedElsewhere });
    return outcome;
  }

  /**
   * Run one user action at a time. An engine failure (a crashed VM is
   * restarted by the engine) is reported instead of escaping to the UI.
   */
  private async exclusive<T>(busy: Exclude<Busy, null>, work: () => Promise<T>): Promise<T | undefined> {
    if (this.current.busy || this.current.engine !== "ready") return undefined;
    this.set({ busy });
    try {
      return await work();
    } catch (error) {
      this.log({ level: "error", action: busy, message: errorMessage(error) });
      this.deps.notify("error", errorMessage(error));
      await this.refresh().catch(() => undefined);
      return undefined;
    } finally {
      this.set({ busy: null });
    }
  }

  /** Change the editor's code and/or contract name (saved shortly after). */
  setEditor(patch: Partial<WorkspaceDoc["editor"]>): void {
    this.set({ doc: { ...this.current.doc, editor: { ...this.current.doc.editor, ...patch } } });
    this.scheduleSave();
  }

  setUi(patch: Partial<UiPrefs>): void {
    this.set({ ui: { ...this.current.ui, ...patch } });
    this.scheduleSave();
  }

  /** Save now (Ctrl/Cmd+S); edits are also saved automatically. */
  async saveNow(): Promise<SaveOutcome> {
    this.cancelSave();
    return this.persist();
  }

  /** Save this tab's workspace over the one another tab saved. */
  async keepThisWorkspace(): Promise<void> {
    this.cancelSave();
    await this.persist(true);
  }

  private scheduleSave(): void {
    this.cancelSave();
    this.saveTimer = setTimeout(() => void this.persist(), EDITOR_SAVE_DELAY_MS);
  }

  private cancelSave(): void {
    if (this.saveTimer !== null) clearTimeout(this.saveTimer);
    this.saveTimer = null;
  }

  /** Deploy the editor's contract. `constructorKwargs` is wire JSON object text. */
  async deploy(constructorKwargs: string): Promise<ExecutionOutcome | undefined> {
    return this.exclusive("deploy", async () => {
      const { editor, environment, metering } = this.current.doc;
      const name = editor.contractName.trim();
      const nameError = contractNameError(name, environment.signer);
      if (nameError) {
        this.deps.notify("error", nameError);
        return undefined;
      }
      const current = this.portableContracts();
      const deployment = { name, source: editor.code, constructorKwargs, deployment: { environment, metering } };
      const outcome = await this.deps.engine.deploy({
        signer: environment.signer,
        name,
        source: editor.code,
        constructorKwargs,
        environment,
        metering,
      });
      this.set({ lastRun: { kind: "deploy", contract: name, function: "", kwargs: constructorKwargs, outcome, metered: metering.enabled, at: new Date().toISOString() } });
      if (outcome.ok) {
        const contracts = [
          ...this.current.doc.contracts.filter((contract) => contract.name !== name),
          { ...deployment, state: [] },
        ];
        const before = current.map(({ name, state }) => ({ name, state }));
        const replay = this.appendReplay({ kind: "deploy", contract: deployment, before }, current);
        this.set({
          doc: { ...this.current.doc, version: WORKSPACE_REPLAY_VERSION, contracts, replay },
          ui: { ...this.current.ui, selectedContract: name, inspectContract: name, selectedFunction: "" },
        });
        this.log({ level: "success", action: "deploy", message: `Deployed ${name}.`, detail: chiDetail(outcome) });
        this.deps.notify("success", `Deployed ${name}.`);
      } else {
        this.log({ level: "error", action: "deploy", message: `Deploy of ${name} failed: ${outcome.error ?? ""}` });
        this.deps.notify("error", `Deploy failed: ${outcome.error ?? "unknown error"}`);
      }
      await this.refresh();
      await this.persistChain();
      return outcome;
    });
  }

  async call(contract: string, fn: string, kwargs: string): Promise<ExecutionOutcome | undefined> {
    return this.exclusive("call", async () => {
      const { environment, metering } = this.current.doc;
      const outcome = await this.deps.engine.call({ signer: environment.signer, contract, function: fn, kwargs, environment, metering });
      this.set({ lastRun: { kind: "call", contract, function: fn, kwargs, outcome, metered: metering.enabled, at: new Date().toISOString() } });
      const detail = `Kwargs: ${kwargs}\n${outcome.ok ? `Result: ${outcome.result ?? "null"}` : `Error: ${outcome.error ?? ""}`}\n${chiDetail(outcome)}`;
      if (outcome.ok) {
        this.log({ level: "success", action: "execute", message: `Ran ${contract}.${fn}.`, detail });
      } else {
        this.log({ level: "error", action: "execute", message: `${contract}.${fn} failed: ${outcome.error ?? ""}`, detail });
      }
      await this.refresh();
      await this.persistChain();
      return outcome;
    });
  }

  /** Validate and apply environment fields; returns per-field error messages. */
  async updateEnvironment(patch: Partial<EnvironmentSettings>, meteringPatch: Partial<MeteringSettings> = {}): Promise<Record<string, string>> {
    const environment = { ...this.current.doc.environment, ...patch };
    const metering = { ...this.current.doc.metering, ...meteringPatch };
    const errors = environmentErrors(environment, metering);
    if (Object.keys(errors).length) return errors;
    const before = { ...this.current.doc.environment, chiLimit: this.current.doc.metering.chiLimit, metering: String(this.current.doc.metering.enabled) };
    this.set({ doc: { ...this.current.doc, environment, metering } });
    const after = { ...environment, chiLimit: metering.chiLimit, metering: String(metering.enabled) };
    this.log({ level: "info", action: "environment", message: "Environment updated.", detail: summarizeStateChanges(before, after) });
    await this.persist();
    return {};
  }

  async editState(editedText: string): Promise<boolean> {
    const result = await this.exclusive("state", async () => {
      const deployed = this.current.contracts.map((contract) => contract.name);
      let writes;
      try {
        writes = planStateEdit(this.current.state, deployed, editedText);
      } catch (error) {
        this.deps.notify("error", errorMessage(error));
        return false;
      }
      const before = Object.fromEntries(this.current.state.map((entry) => [entry.key, entry.value]));
      await this.deps.engine.writeState(writes);
      await this.refresh();
      const after = Object.fromEntries(this.current.state.map((entry) => [entry.key, entry.value]));
      this.log({ level: "success", action: "state_edit", message: "State updated from the editor.", detail: summarizeStateChanges(before, after) });
      this.deps.notify("success", writes.length ? "State updated." : "No changes to save.");
      await this.persistChain();
      return true;
    });
    return result ?? false;
  }

  async removeContract(name: string): Promise<void> {
    await this.exclusive("state", async () => {
      const current = this.portableContracts();
      await this.deps.engine.removeContract(name);
      let replay = current.some((contract) => contract.name === name)
        ? this.appendReplay({ kind: "remove", name }, current)
        : this.current.doc.replay;
      const contracts = this.current.doc.contracts.filter((contract) => contract.name !== name);
      if (contracts.length === 0) replay = undefined;
      const version = replay ? WORKSPACE_REPLAY_VERSION : WORKSPACE_LEGACY_VERSION;
      this.set({ doc: { ...this.current.doc, contracts, version, replay } });
      await this.refresh();
      this.log({ level: "success", action: "remove_contract", message: `Removed ${name}.` });
      this.deps.notify("success", `Removed ${name}.`);
      await this.persistChain();
    });
  }

  /** Start over: empty chain, default editor and environment. The log is kept. */
  async resetWorkspace(): Promise<void> {
    await this.exclusive("workspace", async () => {
      await this.deps.engine.reset();
      this.set({ doc: defaultWorkspace(), ui: defaultUiPrefs(), lastRun: null });
      await this.refresh();
      this.log({ level: "success", action: "reset", message: "Workspace reset: all contracts and state cleared." });
      this.deps.notify("success", "Workspace reset.");
      await this.persistChain();
    });
  }

  clearLog(): void {
    this.set({ log: [] });
    void this.persist();
  }

  /** The portable workspace (export file, share link). */
  exportDoc(): WorkspaceDoc {
    const doc = parseWorkspaceDoc({ ...this.current.doc, ...this.checkpoint?.doc });
    // The VM snapshot includes contracts created inside a call. Portable
    // history only records deployments made through the editor.
    const recorded = new Set(doc.contracts.map(({ name }) => name));
    recorded.add("submission");
    const missing = this.current.contracts.find(({ name }) => !recorded.has(name));
    if (missing) {
      throw new Error(`Cannot export or share this workspace. The deployment of ${missing.name} has no replay record. Save its source and state separately.`);
    }
    return doc;
  }

  /**
   * Replace the workspace with an imported one (file or share link).
   * Deployment history replays against recorded public state checkpoints.
   * Any failure rolls the chain back to where it was.
   */
  async importDoc(doc: WorkspaceDoc, origin: string): Promise<boolean> {
    const result = await this.exclusive("workspace", async () => {
      const rollback = await this.deps.engine.exportSnapshot();
      let contracts: WorkspaceDoc["contracts"];
      try {
        await this.deps.engine.reset();
        contracts = await this.restoreContracts(doc);
      } catch (error) {
        await this.deps.engine.importSnapshot(rollback);
        this.log({ level: "error", action: "import", message: `Could not open the ${origin}: ${errorMessage(error)}` });
        this.deps.notify("error", `Could not open the ${origin}: ${errorMessage(error)}`);
        return false;
      }
      this.set({ doc: { ...doc, contracts }, ui: defaultUiPrefs(), lastRun: null });
      await this.refresh();
      this.log({ level: "success", action: "import", message: `Opened the ${origin} (${doc.contracts.length} contracts).` });
      this.deps.notify("success", `Opened the ${origin}.`);
      await this.persistChain();
      return true;
    });
    return result ?? false;
  }

  private async restoreContracts(doc: WorkspaceDoc): Promise<WorkspaceDoc["contracts"]> {
    if (!doc.replay) return this.restoreBaseline(doc.contracts, doc);
    await this.restoreBaseline(doc.replay.baseline, doc);
    for (const step of doc.replay.steps) {
      if (step.kind === "remove") {
        await this.deps.engine.removeContract(step.name);
      } else {
        await this.restorePublicState(step.before);
        await this.deployRecorded(step.contract, doc);
      }
    }
    await this.restorePublicState(doc.contracts);
    return doc.contracts.map((contract) => ({ ...contract, state: [] }));
  }

  private async restoreBaseline(contracts: PortableContract[], doc: WorkspaceDoc): Promise<PortableContract[]> {
    const restored: WorkspaceDoc["contracts"] = [];
    for (const contract of contracts) {
      const deployment = await this.deployRecorded(contract, doc);
      await this.restorePublicState([contract]);
      restored.push({ ...contract, deployment, state: [] });
    }
    return restored;
  }

  private async deployRecorded(contract: ContractDeployment, doc: WorkspaceDoc) {
    const deployment = contract.deployment ?? { environment: doc.environment, metering: doc.metering };
    const { environment, metering } = deployment;
    const { name, source, constructorKwargs } = contract;
    const outcome = await this.deps.engine.deploy({ signer: environment.signer, name, source, constructorKwargs, environment, metering });
    if (!outcome.ok) throw new Error(`${name}: ${outcome.error ?? "deploy failed"}`);
    return deployment;
  }

  private async restorePublicState(contracts: ContractState[]): Promise<void> {
    if (contracts.length === 0) return;
    const state = await this.deps.engine.state();
    await this.deps.engine.writeState(contracts.flatMap((contract) => restoreWrites(contract.name, contract.state, state)));
  }
}

function chiDetail(outcome: ExecutionOutcome): string {
  return outcome.chiUsed ? `Chi used: ${outcome.chiUsed}` : "";
}

const VM_CHI_CEILING = 1_000_000n;

/** A message when `check` throws for non-empty `text`, null otherwise. */
function fieldError(text: string, check: (text: string) => void, fallback?: string): string | null {
  if (text.trim() === "") return null;
  try {
    check(text.trim());
    return null;
  } catch (error) {
    return fallback ?? errorMessage(error);
  }
}

function checkChiBudget(text: string): void {
  const budget = parseInteger(text);
  if (budget <= 0n || budget > VM_CHI_CEILING) throw new RangeError("chi budget out of range");
}

export function environmentErrors(environment: EnvironmentSettings, metering: MeteringSettings): Record<string, string> {
  const checks: [string, string | null][] = [
    ["signer", environment.signer.trim() === "" ? "Enter a signer." : null],
    ["now", fieldError(environment.now, (text) => parseField("datetime", text))],
    ["blockNum", fieldError(environment.blockNum, parseInteger, "Enter a whole number.")],
    [
      "chiLimit",
      fieldError(metering.chiLimit, checkChiBudget, "Enter a whole number from 1 to 1,000,000, or leave empty for the VM ceiling."),
    ],
  ];
  return Object.fromEntries(checks.filter((entry): entry is [string, string] => entry[1] !== null));
}

