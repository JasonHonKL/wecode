// Sandboxed lab runner: executes a learner's function against test cases in a
// dedicated Web Worker (built from a Blob URL) with a hard timeout, so an
// infinite loop or thrown error never blocks the UI.

import { errMsg } from "./format";

export interface LabCheckResult {
  name: string;
  pass: boolean;
  errorKind?: "mismatch" | "throw" | "syntax" | "missing";
  error?: string;
  /** Formatted actual value (failures only). */
  actual?: string;
  /** Formatted expected value (mirror / mismatch failures only). */
  expected?: string;
}

export interface LabRunOutcome {
  results: LabCheckResult[];
  /** Worker was terminated after exceeding the timeout. */
  timedOut?: boolean;
  /** The run was cancelled by the caller (switching labs / unmount / new edit). */
  aborted?: boolean;
  /** The worker itself could not be created or failed before replying. */
  startError?: string;
}

export interface LabRunnerTest {
  name: string;
  args: unknown[];
  expected: unknown;
}

export interface RunLabChecksParams {
  code: string;
  fnName: string;
  tests: LabRunnerTest[];
  timeoutMs?: number;
  signal?: AbortSignal;
}

export const LAB_RUN_TIMEOUT_MS = 3500;

const WORKER_SOURCE = `
function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  var keysA = Object.keys(a);
  var keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (var j = 0; j < keysA.length; j++) {
    var key = keysA[j];
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!deepEqual(a[key], b[key])) return false;
  }
  return true;
}

function describe(value) {
  if (typeof value === "undefined") return "undefined";
  if (typeof value === "function") return "[function " + (value.name || "anonymous") + "]";
  try {
    var text = JSON.stringify(value);
    return typeof text === "undefined" ? String(value) : text;
  } catch (err) {
    return String(value);
  }
}

function errorText(err) {
  if (err && typeof err === "object" && typeof err.message === "string" && err.message) {
    return err.message;
  }
  return String(err);
}

self.onmessage = function (event) {
  var data = event.data || {};
  var code = typeof data.code === "string" ? data.code : "";
  var fnName = typeof data.fnName === "string" ? data.fnName : "";
  var tests = Array.isArray(data.tests) ? data.tests : [];
  var fn = null;
  var loadError = null;
  var syntaxFailed = false;

  try {
    fn = new Function(
      code + "\\n;return typeof " + fnName + " === 'function' ? " + fnName + " : undefined;"
    )();
  } catch (err) {
    syntaxFailed = true;
    loadError = errorText(err);
  }

  var results = [];
  for (var i = 0; i < tests.length; i++) {
    var test = tests[i] || {};
    var name = typeof test.name === "string" ? test.name : "Test " + (i + 1);
    if (syntaxFailed) {
      results.push({ name: name, pass: false, errorKind: "syntax", error: loadError });
      continue;
    }
    if (typeof fn !== "function") {
      results.push({
        name: name,
        pass: false,
        errorKind: "missing",
        error: "Function " + fnName + " is not defined"
      });
      continue;
    }
    try {
      var args = Array.isArray(test.args) ? test.args : [];
      var actual = fn.apply(null, args);
      if (deepEqual(actual, test.expected)) {
        results.push({ name: name, pass: true });
      } else {
        results.push({
          name: name,
          pass: false,
          errorKind: "mismatch",
          actual: describe(actual),
          expected: describe(test.expected)
        });
      }
    } catch (err) {
      results.push({
        name: name,
        pass: false,
        errorKind: "throw",
        error: errorText(err)
      });
    }
  }

  self.postMessage({ results: results });
};
`;

export function runLabChecks(params: RunLabChecksParams): Promise<LabRunOutcome> {
  const timeoutMs =
    params.timeoutMs && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
      ? params.timeoutMs
      : LAB_RUN_TIMEOUT_MS;

  return new Promise<LabRunOutcome>((resolve) => {
    let worker: Worker | null = null;
    let url: string | null = null;
    let timer: number | null = null;
    let settled = false;
    const signal = params.signal;

    const cleanup = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      if (signal) signal.removeEventListener("abort", onAbort);
      try {
        worker?.terminate();
      } catch {
        // ignore
      }
      worker = null;
      if (url) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // ignore
        }
        url = null;
      }
    };

    const finish = (outcome: LabRunOutcome) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
    };

    function onAbort() {
      finish({ results: [], aborted: true });
    }

    if (signal?.aborted) {
      finish({ results: [], aborted: true });
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const blob = new Blob([WORKER_SOURCE], { type: "text/javascript" });
      url = URL.createObjectURL(blob);
      worker = new Worker(url);
    } catch (e) {
      finish({ results: [], startError: errMsg(e) });
      return;
    }

    timer = window.setTimeout(() => {
      finish({ results: [], timedOut: true });
    }, timeoutMs);

    worker.onmessage = (event: MessageEvent) => {
      const data = event.data as { results?: unknown } | null;
      if (data && Array.isArray(data.results)) {
        finish({ results: data.results as LabCheckResult[] });
      } else {
        finish({ results: [], startError: "The lab runner returned an unexpected reply." });
      }
    };
    worker.onerror = (event: ErrorEvent) => {
      finish({ results: [], startError: event.message || "The lab runner failed to start." });
    };
    worker.onmessageerror = () => {
      finish({ results: [], startError: "The lab runner reply could not be read." });
    };

    try {
      worker.postMessage({
        code: params.code,
        fnName: params.fnName,
        tests: params.tests,
      });
    } catch (e) {
      finish({ results: [], startError: errMsg(e) });
    }
  });
}
