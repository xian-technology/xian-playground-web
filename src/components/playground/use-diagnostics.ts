"use client";

import { useEffect, useState } from "react";

import { extractMethods, type ContractMethod } from "@xian-tech/types/contract-arguments";
import { compilerErrorMessage, type Diagnostic } from "@/lib/engine/compiler-output";

type Compiler = typeof import("@/lib/engine/compiler");
/** The compiler WebAssembly loads after first paint, once. */
let compilerModule: Promise<Compiler> | null = null;
const loadCompiler = () => (compilerModule ??= import("@/lib/engine/compiler"));

export interface CodeInsight {
  diagnostics: Diagnostic[];
  /** The `@construct` function when the code compiles. */
  constructor: ContractMethod | null;
  checking: boolean;
}

const DELAY_MS = 300;
const NO_DIAGNOSTICS: Diagnostic[] = [];

type Findings = Omit<CodeInsight, "checking">;
type CheckedSource = Findings & { contractName: string; code: string; revision: number };

function compilerFailure(error: unknown, diagnostics: Diagnostic[] = []): Findings {
  return {
    diagnostics: [...diagnostics, { severity: "error", code: "compiler", message: compilerErrorMessage(error), line: 1, column: 1, endLine: 1, endColumn: 1 }],
    constructor: null,
  };
}

function analyzeSource({ compile, diagnose }: Compiler, moduleName: string, code: string): Findings {
  const diagnostics = diagnose(moduleName, code);
  if (diagnostics.some((item) => item.severity === "error")) return { diagnostics, constructor: null };
  try {
    return { diagnostics, constructor: extractMethods(compile(moduleName, code).vmIrJson).constructor };
  } catch (error) {
    return compilerFailure(error, diagnostics);
  }
}

function currentInsight(checked: CheckedSource | null, contractName: string, code: string, revision: number): CodeInsight {
  if (!checked) return { diagnostics: NO_DIAGNOSTICS, constructor: null, checking: true };
  const currentSource = checked.contractName === contractName && checked.code === code;
  return {
    diagnostics: currentSource ? checked.diagnostics : NO_DIAGNOSTICS,
    constructor: checked.constructor,
    checking: !currentSource || checked.revision !== revision,
  };
}

/** Live compiler diagnostics (debounced) for the editor contents. */
export function useDiagnostics(contractName: string, code: string, revision: number): CodeInsight {
  const [checked, setChecked] = useState<CheckedSource | null>(null);

  useEffect(() => {
    const moduleName = /^[a-z][a-z0-9_]{0,63}$/.test(contractName) ? contractName : "con_playground";
    let cancelled = false;
    const record = (findings: Findings) => setChecked({ contractName, code, revision, ...findings });
    const timer = setTimeout(async () => {
      try {
        const compiler = await loadCompiler();
        if (!cancelled) record(analyzeSource(compiler, moduleName, code));
      } catch (error) {
        if (!cancelled) record(compilerFailure(error));
      }
    }, DELAY_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [contractName, code, revision]);

  return currentInsight(checked, contractName, code, revision);
}
