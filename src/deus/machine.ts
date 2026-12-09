import {
  type CreateDeusSnapshotOptions,
  type DeusControlTarget,
  type DeusEvent,
  DeusMachinaError,
  type DeusMachine,
  type DeusPathInput,
  type DeusSnapshot,
  type DeusStackFrame,
  type DeusStatePath,
  type DeusStateRow,
  type DeusStepResult,
  type DeusStepTrace,
  type DeusTransitionRow,
  type DeusTransitionTrace,
  type UtilityJudgment,
} from "./types";
import { judgeUtility } from "./utility";

type TransitionOwner<TBoard, TEvent extends DeusEvent> = {
  children: Map<string, TransitionOwner<TBoard, TEvent>>;
  rows: DeusTransitionRow<TBoard, TEvent>[];
};

type MachineIndex<TBoard, TEvent extends DeusEvent> = {
  states: DeusMachine<TBoard, TEvent>["states"];
  transitions: DeusMachine<TBoard, TEvent>["transitions"];
  stateMap: Map<string, DeusStateRow<TBoard, TEvent>>;
  owners: Map<string, TransitionOwner<TBoard, TEvent>>;
};

// Each entry has the same type parameters as its machine key.
const machineIndexes = new WeakMap<object, unknown>();
const emptyTransitions: readonly never[] = [];

function indexMachine<TBoard, TEvent extends DeusEvent>(machine: DeusMachine<TBoard, TEvent>) {
  const index: MachineIndex<TBoard, TEvent> = {
    states: machine.states,
    transitions: machine.transitions,
    stateMap: new Map(machine.states.map((state) => [pathKey(state.path), state])),
    owners: new Map(),
  };
  machine.transitions.forEach((transition) => {
    let children = index.owners;
    let owner: TransitionOwner<TBoard, TEvent> | undefined;
    // State lookup uses a formatted path, but transition ownership compares exact segments.
    for (const segment of transition.from) {
      owner = children.get(segment);
      if (!owner) {
        owner = { children: new Map(), rows: [] };
        children.set(segment, owner);
      }
      children = owner.children;
    }
    owner?.rows.push(transition);
  });
  machineIndexes.set(machine, index);
}

function transitionsForPath<TBoard, TEvent extends DeusEvent>(
  owners: MachineIndex<TBoard, TEvent>["owners"],
  path: DeusStatePath,
): readonly DeusTransitionRow<TBoard, TEvent>[] {
  let owner = owners.get(path[0]);
  if (!owner) return emptyTransitions;
  if (path.length === 1) return owner.rows;

  const ancestry = [owner];
  for (let i = 1; i < path.length; i++) {
    owner = owner.children.get(path[i]);
    if (!owner) break;
    ancestry.push(owner);
  }
  const candidates: DeusTransitionRow<TBoard, TEvent>[] = [];
  for (let i = ancestry.length - 1; i >= 0; i--) {
    for (const row of ancestry[i].rows) candidates.push(row);
  }
  return candidates;
}

function assertValidDeusPath(path: unknown, label: string): asserts path is DeusStatePath {
  if (!Array.isArray(path) || path.length === 0) {
    throw new DeusMachinaError("InvalidDeusPath", `${label} must be a non-empty path`);
  }
  path.forEach((segment, index) => {
    if (typeof segment !== "string" || segment.length === 0 || segment.trim().length === 0) {
      throw new DeusMachinaError(
        "InvalidDeusPath",
        `${label} segment ${index} must be a non-empty string`,
      );
    }
  });
}

export function formatDeusPath(path: DeusStatePath): string {
  assertValidDeusPath(path, "path");
  return path.join("/");
}
export function parseDeusPath(path: string): DeusStatePath {
  if (typeof path !== "string" || path.length === 0) {
    throw new DeusMachinaError("InvalidDeusPath", "path string must be non-empty");
  }
  const normalized = path.startsWith("/") ? path.slice(1) : path;
  const parsed = normalized.split("/");
  assertValidDeusPath(parsed, "path");
  return parsed;
}
export function sameDeusPath(a: DeusStatePath, b: DeusStatePath): boolean {
  assertValidDeusPath(a, "left path");
  assertValidDeusPath(b, "right path");
  return a.length === b.length && a.every((v, i) => v === b[i]);
}
export function isDeusAncestorPath(ancestor: DeusStatePath, path: DeusStatePath): boolean {
  assertValidDeusPath(ancestor, "ancestor path");
  assertValidDeusPath(path, "path");
  return ancestor.length <= path.length && ancestor.every((v, i) => v === path[i]);
}
function finite(value: number, code: string, label: string): number {
  if (!Number.isFinite(value)) throw new DeusMachinaError(code, `${label} must be finite`);
  return value;
}
function pathKey(path: DeusStatePath): string {
  return formatDeusPath(path);
}
function validatedPathKey(path: DeusStatePath, length = path.length): string {
  if (length === 1) return path[0];
  return length === path.length ? path.join("/") : path.slice(0, length).join("/");
}
function copyPath(path: DeusStatePath): DeusStatePath {
  return [...path];
}
function ancestorPaths(path: DeusStatePath): readonly DeusStatePath[] {
  const ancestors: DeusStatePath[] = [];
  for (let i = 1; i < path.length; i += 1) {
    ancestors.push(copyPath(path.slice(0, i)));
  }
  return ancestors;
}
function normalizeDeusPathInput(path: DeusPathInput, label: string): DeusStatePath {
  if (typeof path === "string") return parseDeusPath(path);
  assertValidDeusPath(path, label);
  return copyPath(path);
}
function resolveTransitionTargetPath(
  target: DeusPathInput | undefined,
  ownerPath: DeusStatePath,
  label: string,
): DeusStatePath | undefined {
  if (target === undefined) return undefined;
  if (typeof target === "string") {
    if (target.startsWith("/")) return parseDeusPath(target);
    const relative = parseDeusPath(target);
    return [...ownerPath, ...relative];
  }
  assertValidDeusPath(target, label);
  return copyPath(target);
}
function isDeusControlTarget(target: unknown): target is DeusControlTarget {
  if (!target || typeof target !== "object") return false;
  const kind = (target as { kind?: unknown }).kind;
  return kind === "goto" || kind === "push" || kind === "pop" || kind === "stay";
}
function copyControlTarget(target: DeusControlTarget): DeusControlTarget {
  if (target.kind === "pop" || target.kind === "stay") return { kind: target.kind };
  return {
    kind: target.kind,
    state: Array.isArray(target.state) ? copyPath(target.state) : target.state,
  };
}
function resolveControlTarget(
  target: DeusControlTarget,
  ownerPath: DeusStatePath,
  label: string,
): { kind: DeusControlTarget["kind"]; target?: DeusStatePath } {
  if (target.kind === "pop" || target.kind === "stay") return { kind: target.kind };
  return { kind: target.kind, target: resolveTransitionTargetPath(target.state, ownerPath, label) };
}
function validateStack<TBoard, TEvent extends DeusEvent>(
  machine: DeusMachine<TBoard, TEvent>,
  stack: readonly DeusStackFrame[] | undefined,
): readonly DeusStackFrame[] {
  if (stack === undefined) return [];
  if (!Array.isArray(stack))
    throw new DeusMachinaError("DEUS_STACK_INVALID_RETURN_STATE", "stack must be an array");
  if (stack.length === 0) return [];
  return stack.map((frame, index) => {
    if (!frame || typeof frame !== "object")
      throw new DeusMachinaError(
        "DEUS_STACK_INVALID_RETURN_STATE",
        `stack[${index}] must be a stack frame`,
      );
    assertValidDeusPath(frame.returnState, `stack[${index}].returnState`);
    if (!hasDeusStatePath(machine, frame.returnState))
      throw new DeusMachinaError(
        "DEUS_STACK_INVALID_RETURN_STATE",
        `stack[${index}].returnState must exist`,
      );
    return { returnState: copyPath(frame.returnState) };
  });
}
export function hasDeusStatePath<TBoard, TEvent extends DeusEvent>(
  machine: DeusMachine<TBoard, TEvent>,
  path: DeusPathInput,
): boolean {
  const candidate = normalizeDeusPathInput(path, "path");
  return machine.states.some((state) => sameDeusPath(state.path, candidate));
}
export function assertDeusStatePath<TBoard, TEvent extends DeusEvent>(
  machine: DeusMachine<TBoard, TEvent>,
  path: DeusPathInput,
  label = "path",
): asserts path is DeusPathInput {
  if (!hasDeusStatePath(machine, path)) {
    throw new DeusMachinaError("UnknownDeusStatePath", `${label} must exist`);
  }
}

function validateReason(reason: unknown, code: string, label: string): void {
  if (reason !== undefined && typeof reason !== "string" && typeof reason !== "function") {
    throw new DeusMachinaError(code, `${label} reason must be a string or function`);
  }
}

export function defineDeusMachine<TBoard, TEvent extends DeusEvent>(
  machine: DeusMachine<TBoard, TEvent>,
): DeusMachine<TBoard, TEvent> {
  if (!machine || typeof machine !== "object") {
    throw new DeusMachinaError("InvalidDeusMachine", "machine must be an object");
  }
  assertValidDeusPath(machine.initial, "initial");
  if (!Array.isArray(machine.states)) {
    throw new DeusMachinaError("InvalidDeusMachine", "states must be an array");
  }
  if (!Array.isArray(machine.transitions)) {
    throw new DeusMachinaError("InvalidDeusMachine", "transitions must be an array");
  }

  const stateKeys = new Set<string>();
  const explicitStates = machine.states.map((s) => {
    assertValidDeusPath(s.path, "state path");
    const key = pathKey(s.path);
    if (stateKeys.has(key))
      throw new DeusMachinaError("DuplicateDeusStatePath", `duplicate state path ${key}`);
    stateKeys.add(key);
    return { ...s, path: [...s.path] };
  });
  const states = [...explicitStates];
  for (const state of explicitStates) {
    for (const ancestor of ancestorPaths(state.path)) {
      const key = pathKey(ancestor);
      if (!stateKeys.has(key)) {
        stateKeys.add(key);
        states.push({ path: ancestor });
      }
    }
  }
  if (!stateKeys.has(pathKey(machine.initial)))
    throw new DeusMachinaError("UnknownDeusStatePath", "initial path must exist");
  const transitionKeys = new Set<string>();
  const transitions = machine.transitions.map((t) => {
    if (typeof t.key !== "string" || t.key.length === 0 || t.key.trim().length === 0)
      throw new DeusMachinaError("InvalidDeusTransition", "transition keys must be non-empty");
    if (transitionKeys.has(t.key))
      throw new DeusMachinaError("DuplicateDeusTransitionKey", `duplicate transition key ${t.key}`);
    transitionKeys.add(t.key);
    assertValidDeusPath(t.from, `transition ${t.key} from`);
    if (!stateKeys.has(pathKey(t.from)))
      throw new DeusMachinaError(
        "UnknownDeusStatePath",
        `transition ${t.key} from path must exist`,
      );
    if (Array.isArray(t.to) || typeof t.to === "string") {
      const resolved = resolveTransitionTargetPath(t.to, t.from, `transition ${t.key} to`);
      if (!resolved || !stateKeys.has(pathKey(resolved)))
        throw new DeusMachinaError(
          "UnknownDeusStatePath",
          `transition ${t.key} to path must exist`,
        );
    } else if (isDeusControlTarget(t.to)) {
      if (t.to.kind === "goto" || t.to.kind === "push") {
        const resolved = resolveTransitionTargetPath(t.to.state, t.from, `transition ${t.key} to`);
        if (!resolved || !stateKeys.has(pathKey(resolved)))
          throw new DeusMachinaError(
            t.to.kind === "push" ? "DEUS_PUSH_TARGET_INVALID" : "DEUS_GOTO_TARGET_INVALID",
            `transition ${t.key} ${t.to.kind} target must exist`,
          );
      }
    } else if (t.to !== undefined && typeof t.to === "object" && t.to !== null && "kind" in t.to) {
      throw new DeusMachinaError(
        "DEUS_CONTROL_TARGET_INVALID",
        `transition ${t.key} has an invalid control target`,
      );
    } else if (t.to !== undefined && typeof t.to !== "function") {
      throw new DeusMachinaError(
        "InvalidDeusTransition",
        `transition ${t.key} to must be a path or function`,
      );
    }
    if (typeof t.score === "number")
      finite(t.score, "InvalidDeusTransition", `transition ${t.key} score`);
    validateReason(t.reason, "InvalidDeusTransition", `transition ${t.key}`);
    if (t.hysteresis !== undefined) {
      if (typeof t.hysteresis.previous !== "function")
        throw new DeusMachinaError(
          "InvalidHysteresis",
          `transition ${t.key} hysteresis.previous must be a function`,
        );
      finite(t.hysteresis.margin, "InvalidHysteresis", `transition ${t.key} hysteresis margin`);
      if (t.hysteresis.margin < 0)
        throw new DeusMachinaError(
          "InvalidHysteresis",
          `transition ${t.key} hysteresis margin must be >= 0`,
        );
    }
    const utilityKeys = new Set<string>();
    for (const u of t.utility ?? []) {
      if (typeof u.key !== "string" || u.key.length === 0 || u.key.trim().length === 0)
        throw new DeusMachinaError(
          "InvalidDeusTransition",
          `transition ${t.key} utility key must be non-empty`,
        );
      if (utilityKeys.has(u.key))
        throw new DeusMachinaError("DuplicateUtilityKey", `duplicate utility key ${u.key}`);
      utilityKeys.add(u.key);
      if (typeof u.score !== "number" && typeof u.score !== "function")
        throw new DeusMachinaError(
          "InvalidUtilityScore",
          `utility score for ${u.key} must be a number or function`,
        );
      if (typeof u.score === "number")
        finite(u.score, "InvalidUtilityScore", `utility score for ${u.key}`);
      validateReason(u.reason, "InvalidDeusTransition", `utility ${u.key}`);
    }
    return {
      ...t,
      from: copyPath(t.from),
      to: Array.isArray(t.to)
        ? copyPath(t.to)
        : isDeusControlTarget(t.to)
          ? copyControlTarget(t.to)
          : t.to,
    };
  });
  const defined = { initial: [...machine.initial], states, transitions };
  indexMachine(defined);
  return defined;
}

export function hydrateDeusSnapshot<TBoard, TEvent extends DeusEvent>(
  machine: DeusMachine<TBoard, TEvent>,
  options: CreateDeusSnapshotOptions<TBoard>,
): DeusSnapshot<TBoard> {
  const state = options.statePath
    ? normalizeDeusPathInput(options.statePath, "statePath")
    : copyPath(machine.initial);
  assertDeusStatePath(machine, state, "statePath");
  const snapshot = {
    state: copyPath(state),
    board: options.board,
    stack: validateStack(machine, options.stack),
    stepIndex: 0,
  };
  if (options.runEnter) {
    const stateMap = new Map(machine.states.map((s) => [pathKey(s.path), s]));
    const event = { type: "@@deus/hydrate" } as TEvent;
    for (let i = 1; i <= snapshot.state.length; i++) {
      stateMap.get(pathKey(snapshot.state.slice(0, i)))?.onEnter?.(snapshot.board, event);
    }
  }
  return snapshot;
}

function resolveSnapshotCreation(
  machine: DeusMachine<unknown, DeusEvent>,
  boardOrOptions: unknown,
): {
  board: unknown;
  state: DeusStatePath;
  stack: readonly DeusStackFrame[];
  runEnter: boolean;
  hydrated: boolean;
} {
  const hasOptionsShape =
    !!boardOrOptions &&
    typeof boardOrOptions === "object" &&
    ("statePath" in (boardOrOptions as Record<string, unknown>) ||
      "runEnter" in (boardOrOptions as Record<string, unknown>) ||
      "stack" in (boardOrOptions as Record<string, unknown>));
  if (!hasOptionsShape) {
    return {
      board: boardOrOptions,
      state: copyPath(machine.initial),
      stack: [],
      runEnter: false,
      hydrated: false,
    };
  }
  const options = boardOrOptions as CreateDeusSnapshotOptions<unknown>;
  const board = options.board;
  const state = options.statePath
    ? normalizeDeusPathInput(options.statePath, "statePath")
    : copyPath(machine.initial);
  assertDeusStatePath(machine, state, "statePath");
  return {
    board,
    state,
    stack: validateStack(machine, options.stack),
    runEnter: options.runEnter ?? false,
    hydrated: options.statePath !== undefined,
  };
}

export function createDeusSnapshot<TBoard, TEvent extends DeusEvent>(
  machine: DeusMachine<TBoard, TEvent>,
  options: CreateDeusSnapshotOptions<TBoard>,
): DeusSnapshot<TBoard>;
export function createDeusSnapshot<TBoard, TEvent extends DeusEvent>(
  machine: DeusMachine<TBoard, TEvent>,
  board: TBoard,
): DeusSnapshot<TBoard>;
export function createDeusSnapshot<TBoard, TEvent extends DeusEvent>(
  machine: DeusMachine<TBoard, TEvent>,
  board: TBoard,
): DeusSnapshot<TBoard> {
  const resolved = resolveSnapshotCreation(
    machine as unknown as DeusMachine<unknown, DeusEvent>,
    board,
  ) as {
    board: TBoard;
    state: DeusStatePath;
    stack: readonly DeusStackFrame[];
    runEnter: boolean;
    hydrated: boolean;
  };
  const snapshot = {
    state: copyPath(resolved.state),
    board: resolved.board,
    stack: resolved.stack,
    stepIndex: 0,
  };
  if (resolved.runEnter) {
    const stateMap = new Map(machine.states.map((s) => [pathKey(s.path), s]));
    const event = { type: "@@deus/hydrate" } as TEvent;
    for (let i = 1; i <= snapshot.state.length; i++) {
      stateMap.get(pathKey(snapshot.state.slice(0, i)))?.onEnter?.(snapshot.board, event);
    }
  }
  return snapshot;
}

export function stepDeusMachine<TBoard, TEvent extends DeusEvent>(
  machine: DeusMachine<TBoard, TEvent>,
  snapshot: DeusSnapshot<TBoard>,
  event: NoInfer<TEvent>,
): DeusStepResult<TBoard> {
  const stateBefore = [...snapshot.state];
  assertValidDeusPath(stateBefore, "snapshot state");
  const stackBefore = validateStack(machine, snapshot.stack);
  const index = machineIndexes.get(machine) as MachineIndex<TBoard, TEvent> | undefined;
  const stateMap =
    index && index.states === machine.states
      ? index.stateMap
      : new Map(machine.states.map((s) => [pathKey(s.path), s]));
  const searchedTransitionPaths: DeusStatePath[] = [];
  for (let depth = stateBefore.length; depth > 0; depth--) {
    searchedTransitionPaths.push(stateBefore.slice(0, depth));
  }
  const candidates =
    index && index.transitions === machine.transitions
      ? transitionsForPath(index.owners, stateBefore)
      : searchedTransitionPaths.flatMap((from) =>
          machine.transitions.filter((t) => sameDeusPath(t.from, from)),
        );
  const traces: DeusTransitionTrace[] = [];
  let selected:
    | {
        trace: DeusTransitionTrace;
        t: (typeof machine.transitions)[number];
        utilityKey?: string;
        control?: ReturnType<typeof resolveControlTarget>;
      }
    | undefined;
  for (let index = 0; index < candidates.length; index++) {
    const t = candidates[index];
    const eventMatches = t.event === undefined || t.event === event.type;
    let eligible = eventMatches && (t.when?.(snapshot.board, event) ?? true);
    let utility: UtilityJudgment<string> | undefined;
    let utilityKey: string | undefined;
    let score = eligible
      ? t.score === undefined
        ? 1
        : finite(
            typeof t.score === "function" ? t.score(snapshot.board, event) : t.score,
            "InvalidDeusTransition",
            `transition ${t.key} score`,
          )
      : 0;
    if (eligible && t.utility) {
      utility = judgeUtility(
        { board: snapshot.board, event },
        t.utility.map((u) => ({
          key: u.key,
          when: (ctx) => u.when?.(ctx.board, ctx.event) ?? true,
          score: (ctx) => (typeof u.score === "function" ? u.score(ctx.board, ctx.event) : u.score),
          reason:
            typeof u.reason === "function"
              ? (ctx) => {
                  const reason = u.reason;
                  return typeof reason === "function" ? reason(ctx.board, ctx.event) : "";
                }
              : u.reason,
        })),
        t.hysteresis
          ? { previousKey: t.hysteresis.previous(snapshot.board), hysteresis: t.hysteresis.margin }
          : undefined,
      );
      if (!utility.selected) eligible = false;
      else {
        utilityKey = utility.selected.key;
        if (t.score === undefined) score = utility.selected.score;
      }
    }
    const rawTarget = eligible
      ? typeof t.to === "function"
        ? t.to(snapshot.board, event)
        : t.to
      : undefined;
    let control: ReturnType<typeof resolveControlTarget> | undefined;
    let to: DeusStatePath | undefined;
    if (rawTarget !== undefined) {
      if (isDeusControlTarget(rawTarget)) {
        control = resolveControlTarget(
          rawTarget,
          t.from,
          `transition ${t.key} ${rawTarget.kind} target`,
        );
        to = control.target;
      } else if (typeof rawTarget === "object" && rawTarget !== null && "kind" in rawTarget) {
        throw new DeusMachinaError(
          "DEUS_CONTROL_TARGET_INVALID",
          `transition ${t.key} returned an invalid control target`,
        );
      } else {
        to = resolveTransitionTargetPath(rawTarget, t.from, `transition ${t.key} to`);
      }
      if (to) {
        assertValidDeusPath(to, `transition ${t.key} to`);
        if (!stateMap.has(validatedPathKey(to)))
          throw new DeusMachinaError(
            control?.kind === "push"
              ? "DEUS_PUSH_TARGET_INVALID"
              : control?.kind === "goto"
                ? "DEUS_GOTO_TARGET_INVALID"
                : "UnknownDeusStatePath",
            control?.kind === "push" || control?.kind === "goto"
              ? `transition ${t.key} ${control.kind} target must exist`
              : `transition ${t.key} to path must exist`,
          );
      }
    }
    const reason = typeof t.reason === "function" ? t.reason(snapshot.board, event) : t.reason;
    const from = copyPath(t.from);
    const eventType = t.event;
    const traceScore = eligible ? score : 0;
    const trace: DeusTransitionTrace = to
      ? { key: t.key, from, to, event: eventType, eligible, score: traceScore, index }
      : { key: t.key, from, event: eventType, eligible, score: traceScore, index };
    if (reason !== undefined) trace.reason = reason;
    if (utility) trace.utility = utility;
    traces.push(trace);
    if (eligible && (!selected || trace.score > selected.trace.score))
      selected = { trace, t, utilityKey, control };
  }
  if (!selected)
    return {
      snapshot: {
        state: stateBefore,
        board: snapshot.board,
        stack: stackBefore,
        stepIndex: snapshot.stepIndex + 1,
      },
      trace: {
        stateBefore,
        stateAfter: stateBefore,
        event: event.type,
        searchedTransitionPaths,
        transitions: traces,
      },
    };
  let stack = stackBefore;
  let target = selected.trace.to ?? stateBefore;
  if (selected.control?.kind === "push") {
    target = selected.control.target!;
    stack = [...stackBefore, { returnState: stateBefore }];
  } else if (selected.control?.kind === "pop") {
    const frame = stackBefore.at(-1);
    if (!frame)
      throw new DeusMachinaError(
        "DEUS_STACK_POP_EMPTY",
        `Cannot pop Deus state stack because the stack is empty. Current state: ${JSON.stringify(stateBefore)}. Fix: enter this state through M.push(...), or replace M.pop() with M.goto(...) / M.stay().`,
      );
    target = copyPath(frame.returnState);
    stack = stackBefore.slice(0, -1);
  } else if (selected.control?.kind === "stay") {
    target = stateBefore;
  }
  const common = stateBefore.findIndex((v, i) => target[i] !== v);
  const prefix = common === -1 ? Math.min(stateBefore.length, target.length) : common;
  for (let i = stateBefore.length; i > prefix; i--)
    stateMap.get(validatedPathKey(stateBefore, i))?.onExit?.(snapshot.board, event);
  if (selected.utilityKey)
    selected.t.utility?.find((u) => u.key === selected?.utilityKey)?.do?.(snapshot.board, event);
  selected.t.do?.(snapshot.board, event);
  for (let i = prefix + 1; i <= target.length; i++)
    stateMap.get(validatedPathKey(target, i))?.onEnter?.(snapshot.board, event);
  return {
    snapshot: {
      state: [...target],
      board: snapshot.board,
      stack,
      stepIndex: snapshot.stepIndex + 1,
    },
    trace: {
      stateBefore,
      stateAfter: [...target],
      event: event.type,
      searchedTransitionPaths,
      transitionOwnerPath: copyPath(selected.t.from),
      usedParentTransition: selected.t.from.length < stateBefore.length,
      selectedTransition: selected.trace,
      transitions: traces,
    },
  };
}

export function formatDeusStepTrace(trace: DeusStepTrace): string {
  const selected = trace.selectedTransition ? trace.selectedTransition.key : "none";
  return `${formatDeusPath(trace.stateBefore)} --${trace.event}/${selected}--> ${formatDeusPath(trace.stateAfter)}`;
}
