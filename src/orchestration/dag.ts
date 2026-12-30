import { GroupError } from "./service";

export interface DagStep {
  key: string;
  depends_on?: string[];
}

/** Accepts 1-based step numbers and returns step keys. Rejects self, unknown, duplicate and cyclic dependencies. */
export function normalizeDependencies(steps: { depends_on?: unknown }[]): string[][] {
  const deps = steps.map((s, i) => {
    if (s.depends_on === undefined) return [];
    if (!Array.isArray(s.depends_on) || s.depends_on.length > steps.length)
      throw new GroupError("步骤 " + (i + 1) + " 的依赖格式无效");
    const keys = s.depends_on.map((n) => {
      if (!Number.isInteger(n) || (n as number) < 1 || (n as number) > steps.length)
        throw new GroupError("步骤 " + (i + 1) + " 依赖了不存在的步骤");
      if (n === i + 1) throw new GroupError("步骤 " + (i + 1) + " 不能依赖自己");
      return "step" + n;
    });
    if (new Set(keys).size !== keys.length) throw new GroupError("步骤 " + (i + 1) + " 的依赖重复");
    return keys.sort();
  });
  const state = deps.map(() => 0);
  const visit = (i: number) => {
    if (state[i] === 1) throw new GroupError("步骤依赖形成了循环");
    if (state[i] === 2) return;
    state[i] = 1;
    for (const key of deps[i]) visit(Number(key.slice(4)) - 1);
    state[i] = 2;
  };
  deps.forEach((_, i) => visit(i));
  return deps;
}

export function dependencies(spec: { depends_on?: unknown }): string[] {
  if (!Array.isArray(spec.depends_on)) return [];
  // Plans store step numbers; accept keys as well.
  return spec.depends_on.flatMap((d) =>
    typeof d === "number" && Number.isInteger(d) && d >= 1 ? ["step" + d] : typeof d === "string" ? [d] : [],
  );
}

/** Steps that directly or indirectly depend on the given step. */
export function dependents(steps: DagStep[], key: string): Set<string> {
  const found = new Set<string>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const s of steps) {
      if (found.has(s.key) || s.key === key) continue;
      if ((s.depends_on ?? []).some((d) => d === key || found.has(d))) {
        found.add(s.key);
        grew = true;
      }
    }
  }
  return found;
}

export type Readiness = "ready" | "waiting" | "blocked";

/** A step starts only when every dependency has a usable result. A failed dependency blocks it. */
export function readiness(deps: string[], stateOf: (key: string) => string): Readiness {
  const states = deps.map(stateOf);
  if (states.some((s) => ["failed", "stopped", "blocked"].includes(s))) return "blocked";
  return states.every((s) => s === "ready") ? "ready" : "waiting";
}
