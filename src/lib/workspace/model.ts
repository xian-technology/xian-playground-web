/**
 * The portable workspace: what a share link or an export file carries, and
 * what the playground restores. Contracts travel as source plus their public
 * state and are recompiled and redeployed on import, so a link can never
 * smuggle in VM IR that differs from the source it shows.
 */

import { errorMessage } from "@/lib/errors";
import { contractNameError } from "@/lib/contract/names";
import type { BlockEnvironment } from "@/lib/engine/types";
import { parseWireJson } from "@xian-tech/types/contract-arguments";

export const WORKSPACE_FORMAT = "xian-playground-workspace";
export const WORKSPACE_LEGACY_VERSION = 1;
export const WORKSPACE_REPLAY_VERSION = 2;
/** The compiler's own source limit (`max_source_bytes`). */
export const MAX_SOURCE_BYTES = 131_072;
export const MAX_CONTRACTS = 64;
export const MAX_STATE_ENTRIES = 10_000;
export const MAX_REPLAY_STEPS = 512;

const portableLimits = { contracts: MAX_CONTRACTS, entries: MAX_STATE_ENTRIES, steps: MAX_REPLAY_STEPS, allowSystemContracts: false };
const localLimits = { contracts: Infinity, entries: Infinity, steps: Infinity, allowSystemContracts: true };
type WorkspaceLimits = typeof portableLimits;

export const DEFAULT_CONTRACT_NAME = "con_demo_token";
export const DEFAULT_CONTRACT = `balances = Hash(default_value=0)


@construct
def seed():
    balances['treasury'] = 1_000


@export
def transfer(to: str, amount: int):
    assert amount > 0, 'Amount must be positive.'
    assert balances[ctx.caller] >= amount, 'Insufficient balance.'

    balances[ctx.caller] -= amount
    balances[to] += amount


@export
def balance_of(account: str):
    return balances[account]
`;

/** The signer plus the block environment transactions run in. */
export interface EnvironmentSettings extends BlockEnvironment {
  signer: string;
}

export interface MeteringSettings {
  enabled: boolean;
  /** Chi budget as integer text; empty means the VM ceiling. */
  chiLimit: string;
}

interface DeploymentSettings {
  environment: EnvironmentSettings;
  metering: MeteringSettings;
}

export interface PortableContract {
  name: string;
  source: string;
  /** Constructor kwargs used at deploy time, as wire JSON text. */
  constructorKwargs: string;
  /** Optional for workspaces saved before deployment settings were recorded. */
  deployment?: DeploymentSettings;
  /** Public state entries: key relative to the contract, wire JSON value text. */
  state: [string, string][];
}

export type ContractDeployment = Omit<PortableContract, "state">;
export type ContractState = Pick<PortableContract, "name" | "state">;

export type ReplayStep =
  | { kind: "deploy"; contract: ContractDeployment; before: ContractState[] }
  | { kind: "remove"; name: string };

export interface WorkspaceReplay {
  /** The source and public state first loaded from a workspace without history. */
  baseline: PortableContract[];
  steps: ReplayStep[];
}

export interface WorkspaceDoc {
  format: typeof WORKSPACE_FORMAT;
  version: typeof WORKSPACE_LEGACY_VERSION | typeof WORKSPACE_REPLAY_VERSION;
  editor: { code: string; contractName: string };
  environment: EnvironmentSettings;
  metering: MeteringSettings;
  contracts: PortableContract[];
  replay?: WorkspaceReplay;
}

export const DEFAULT_ENVIRONMENT: EnvironmentSettings = {
  signer: "demo",
  now: "2024-02-01T12:30:00",
  blockNum: "100",
  blockHash: "0xabc...",
  chainId: "playground-local",
  inputHash: "playground-seed",
};

/** Metered like the chain; an empty budget means the VM ceiling (1,000,000 chi). */
export const DEFAULT_METERING: MeteringSettings = { enabled: true, chiLimit: "" };

export function defaultWorkspace(): WorkspaceDoc {
  return {
    format: WORKSPACE_FORMAT,
    version: WORKSPACE_LEGACY_VERSION,
    editor: { code: DEFAULT_CONTRACT, contractName: DEFAULT_CONTRACT_NAME },
    environment: { ...DEFAULT_ENVIRONMENT },
    metering: { ...DEFAULT_METERING },
    contracts: [],
  };
}

type Record_ = Record<string, unknown>;

function record(value: unknown, path: string): Record_ {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${path} must be an object.`);
  }
  return value as Record_;
}

const TYPE_NAMES = { string: "text", boolean: "true or false" } as const;

function primitive<K extends keyof typeof TYPE_NAMES>(kind: K, value: unknown, path: string): K extends "string" ? string : boolean {
  if (typeof value !== kind) throw new TypeError(`${path} must be ${TYPE_NAMES[kind]}.`);
  return value as K extends "string" ? string : boolean;
}

const string = (value: unknown, path: string) => primitive("string", value, path);
const boolean = (value: unknown, path: string) => primitive("boolean", value, path);

function array(value: unknown, path: string, max: number): unknown[] {
  if (!Array.isArray(value)) throw new TypeError(`${path} must be a list.`);
  if (value.length > max) throw new RangeError(`${path} has more than ${max} items.`);
  return value;
}

/** Validate untrusted input (a decoded share link or an imported file). */
export function parseWorkspaceDoc(input: unknown, { local = false } = {}): WorkspaceDoc {
  const doc = record(input, "The workspace");
  if (doc.format !== WORKSPACE_FORMAT) throw new TypeError("This is not a playground workspace.");
  const version = doc.version;
  if (version !== WORKSPACE_LEGACY_VERSION && version !== WORKSPACE_REPLAY_VERSION) {
    throw new TypeError(`Unsupported workspace version ${String(version)}.`);
  }
  const editor = record(doc.editor, "editor");
  const limits = local ? localLimits : portableLimits;
  const contracts = parseContracts(doc.contracts, "contracts", limits);
  const workspace: WorkspaceDoc = {
    format: WORKSPACE_FORMAT,
    version,
    editor: {
      code: local ? string(editor.code, "editor.code") : sourceText(editor.code, "editor.code"),
      contractName: string(editor.contractName, "editor.contractName"),
    },
    environment: parseEnvironment(doc.environment, "environment"),
    metering: parseMetering(doc.metering, "metering"),
    contracts,
  };
  if (version === WORKSPACE_REPLAY_VERSION) {
    if (doc.replay === undefined) throw new TypeError("Workspace version 2 requires deployment history.");
    workspace.replay = parseReplay(doc.replay, contracts, limits);
  } else if (doc.replay !== undefined) {
    throw new TypeError("Deployment history requires workspace version 2.");
  }
  return workspace;
}

function parseContracts(input: unknown, path: string, limits: WorkspaceLimits): PortableContract[] {
  const names = new Set<string>();
  return array(input, path, limits.contracts).map((item, index) => {
    const contractPath = `${path}[${index}]`;
    const value = record(item, contractPath);
    const contract = parseDeployment(value, contractPath, limits);
    if (names.has(contract.name)) throw new TypeError(`Contract ${contract.name} appears twice.`);
    names.add(contract.name);
    return { ...contract, state: parseState(value.state, `${contractPath}.state`, limits.entries) };
  });
}

function parseReplay(input: unknown, contracts: PortableContract[], limits: WorkspaceLimits): WorkspaceReplay {
  const replay = record(input, "replay");
  const baseline = parseContracts(replay.baseline, "replay.baseline", limits);
  const active = new Map<string, ContractDeployment>(baseline.map((contract) => [contract.name, contract]));
  const steps = array(replay.steps, "replay.steps", limits.steps).map((step, index) =>
    parseReplayStep(step, `replay.steps[${index}]`, active, limits),
  );
  const sameDeployment = (contract: PortableContract) => {
    const replayed = active.get(contract.name);
    return replayed !== undefined && replayed.source === contract.source && replayed.constructorKwargs === contract.constructorKwargs
      && JSON.stringify(replayed.deployment) === JSON.stringify(contract.deployment);
  };
  if (active.size !== contracts.length || !contracts.every(sameDeployment)) {
    throw new TypeError("The replay history does not match the workspace's deployed contracts.");
  }
  return { baseline, steps };
}

function parseReplayStep(input: unknown, path: string, active: Map<string, ContractDeployment>, limits: WorkspaceLimits): ReplayStep {
  const step = record(input, path);
  if (step.kind === "remove") {
    const name = string(step.name, `${path}.name`);
    if (!active.delete(name)) throw new TypeError(`${path} removes a contract that is not deployed.`);
    return { kind: "remove", name };
  }
  if (step.kind !== "deploy") throw new TypeError(`${path} must deploy or remove a contract.`);
  const contract = parseDeployment(record(step.contract, `${path}.contract`), `${path}.contract`, limits);
  if (!contract.deployment) throw new TypeError(`${path} is missing the original deployment settings.`);
  const before = parseCheckpoint(step.before, `${path}.before`, active, limits.entries);
  active.set(contract.name, contract);
  if (active.size > limits.contracts) throw new RangeError(`${path} exceeds the workspace contract limit.`);
  return { kind: "deploy", contract, before };
}

function parseCheckpoint(input: unknown, path: string, active: Map<string, ContractDeployment>, maxEntries: number): ContractState[] {
  const names = new Set<string>();
  const checkpoint = array(input, path, active.size).map((item, index) => {
    const entryPath = `${path}[${index}]`;
    const entry = record(item, entryPath);
    const name = string(entry.name, `${entryPath}.name`);
    if (!active.has(name) || names.has(name)) throw new TypeError(`${entryPath} must name a distinct deployed contract.`);
    names.add(name);
    const state = parseState(entry.state, `${entryPath}.state`, maxEntries);
    if (new Set(state.map(([key]) => key)).size !== state.length) throw new TypeError(`${entryPath} has duplicate state keys.`);
    return { name, state };
  });
  if (checkpoint.length !== active.size) throw new TypeError(`${path} must include every deployed contract.`);
  return checkpoint;
}

function parseEnvironment(input: unknown, path: string): EnvironmentSettings {
  const env = record(input, path);
  return {
    signer: string(env.signer, `${path}.signer`),
    now: string(env.now, `${path}.now`),
    blockNum: string(env.blockNum, `${path}.blockNum`),
    blockHash: string(env.blockHash, `${path}.blockHash`),
    chainId: string(env.chainId, `${path}.chainId`),
    inputHash: string(env.inputHash, `${path}.inputHash`),
  };
}

function parseMetering(input: unknown, path: string): MeteringSettings {
  const metering = record(input, path);
  return {
    enabled: boolean(metering.enabled, `${path}.enabled`),
    chiLimit: string(metering.chiLimit, `${path}.chiLimit`),
  };
}

function sourceText(value: unknown, path: string): string {
  const text = string(value, path);
  if (new TextEncoder().encode(text).length > MAX_SOURCE_BYTES) {
    throw new RangeError(`${path} is too large (over ${MAX_SOURCE_BYTES / 1024} KB).`);
  }
  return text;
}

function parseDeployment(contract: Record_, path: string, limits: WorkspaceLimits): ContractDeployment {
  const name = string(contract.name, `${path}.name`);
  const constructorKwargs = wireText(contract.constructorKwargs, `${path}.constructorKwargs`);
  const portable: ContractDeployment = {
    name,
    source: sourceText(contract.source, `${path}.source`),
    constructorKwargs,
  };
  if (contract.deployment !== undefined) {
    const deploymentPath = `${path}.deployment`;
    const deployment = record(contract.deployment, deploymentPath);
    portable.deployment = {
      environment: parseEnvironment(deployment.environment, `${deploymentPath}.environment`),
      metering: parseMetering(deployment.metering, `${deploymentPath}.metering`),
    };
  }
  const signer = limits.allowSystemContracts && portable.deployment
    ? portable.deployment.environment.signer
    : "";
  if (contractNameError(name, signer) !== null) throw new TypeError(`${path} has an invalid contract name.`);
  return portable;
}

function parseState(input: unknown, path: string, limit: number): [string, string][] {
  return array(input, path, limit).map((entry, index) => parseStateEntry(entry, `${path}[${index}]`));
}

function parseStateEntry(input: unknown, path: string): [string, string] {
  const entry = array(input, path, 2);
  const key = string(entry[0], `${path} key`);
  if (key.startsWith("__")) throw new TypeError(`${path} writes the protected key ${key}.`);
  return [key, wireText(entry[1], `${path} value`)];
}

function wireText(value: unknown, path: string): string {
  const text = string(value, path);
  try {
    parseWireJson(text);
  } catch (error) {
    throw new TypeError(`${path}: ${errorMessage(error)}`);
  }
  return text;
}
