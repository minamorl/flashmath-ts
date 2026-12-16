import type { Macro } from "./scanner.js";
export interface Reference {
  tag: string;
  id: string;
}
/** Owned by one document/session; never shared between independent parser calls. */
export interface SessionState {
  packageData: Map<string, unknown>;
  macros: Map<string, Macro>;
  environments: Map<string, { begin: Macro; end: Macro }>;
  labels: Map<string, Reference>;
  counter: number;
  initialized: boolean;
}
export function sessionState(): SessionState {
  return {
    packageData: new Map(),
    macros: new Map(),
    environments: new Map(),
    labels: new Map(),
    counter: 0,
    initialized: false,
  };
}

export interface SessionSnapshot {
  packageData: Map<string, unknown> | null;
  macros: Map<string, Macro> | null;
  environments: Map<string, { begin: Macro; end: Macro }> | null;
  labels: Map<string, Reference> | null;
  counter: number;
  initialized: boolean;
}

function clonePackageEntry(key: string, value: unknown): unknown {
  if (value instanceof Map) return new Map(value);
  if (value instanceof Set) return new Set(value);
  if (value === null || typeof value !== "object") return value;
  if (key === "begingroup") {
    const bg = value as {
      groups: { macros: Map<string, Macro>; environments: Map<string, { begin: Macro; end: Macro }> }[];
      sandbox: { macros: Map<string, Macro>; environments: Map<string, { begin: Macro; end: Macro }> } | null;
      global: boolean;
    };
    return {
      groups: bg.groups.map((g) => ({
        macros: new Map(g.macros),
        environments: new Map(g.environments),
      })),
      sandbox: bg.sandbox
        ? {
            macros: new Map(bg.sandbox.macros),
            environments: new Map(bg.sandbox.environments),
          }
        : null,
      global: bg.global,
    };
  }
  if (key === "mathtools") {
    const mt = value as {
      options: Record<string, unknown>;
      pairs: Map<string, unknown>;
      tagforms: Map<string, string[]>;
      tagform: string[] | null;
      tables: WeakMap<object, unknown>;
      styles: WeakMap<object, unknown>;
    };
    return {
      options: { ...mt.options },
      pairs: new Map(mt.pairs),
      tagforms: new Map(mt.tagforms),
      tagform: mt.tagform ? [...mt.tagform] : null,
      tables: mt.tables,
      styles: mt.styles,
    };
  }
  return { ...(value as Record<string, unknown>) };
}

export function snapshotSessionState(session: SessionState): SessionSnapshot {
  let packageData: Map<string, unknown> | null = null;
  if (session.packageData.size) {
    packageData = new Map();
    for (const [k, v] of session.packageData) {
      packageData.set(k, clonePackageEntry(k, v));
    }
  }
  return {
    packageData,
    macros: session.macros.size ? new Map(session.macros) : null,
    environments: session.environments.size ? new Map(session.environments) : null,
    labels: session.labels.size ? new Map(session.labels) : null,
    counter: session.counter,
    initialized: session.initialized,
  };
}

export function restoreSessionState(session: SessionState, snap: SessionSnapshot): void {
  session.counter = snap.counter;
  session.initialized = snap.initialized;
  if (snap.macros) {
    session.macros.clear();
    for (const [k, v] of snap.macros) session.macros.set(k, v);
  } else if (session.macros.size) {
    session.macros.clear();
  }
  if (snap.environments) {
    session.environments.clear();
    for (const [k, v] of snap.environments) session.environments.set(k, v);
  } else if (session.environments.size) {
    session.environments.clear();
  }
  if (snap.labels) {
    session.labels.clear();
    for (const [k, v] of snap.labels) session.labels.set(k, v);
  } else if (session.labels.size) {
    session.labels.clear();
  }
  if (snap.packageData) {
    session.packageData.clear();
    for (const [k, v] of snap.packageData) {
      session.packageData.set(k, clonePackageEntry(k, v));
    }
  } else if (session.packageData.size) {
    session.packageData.clear();
  }
}
