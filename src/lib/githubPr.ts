// Helpers for aligning the local Review view and the Create PR wizard with the real GitHub PR.

/** Converts a local ref name into the branch name GitHub expects ("origin/main" → "main"). */
export function normalizeGitHubBaseName(ref: string | null | undefined): string {
  let base = (ref ?? "").trim();
  if (!base) return "";
  for (const prefix of ["refs/remotes/", "refs/heads/"]) {
    if (base.startsWith(prefix)) base = base.slice(prefix.length);
  }
  for (const remote of ["origin/", "upstream/"]) {
    if (base.startsWith(remote)) {
      base = base.slice(remote.length);
      break;
    }
  }
  return base.trim();
}

/**
 * Resolves a GitHub PR base branch to a local review ref that actually exists in `branches`.
 * Prefers the remote-tracking ref (fresher) over a local branch of the same name.
 */
export function resolvePrBaseRef(
  baseBranch: string | null | undefined,
  branches: string[] | null | undefined,
): string | null {
  const base = normalizeGitHubBaseName(baseBranch);
  if (!base) return null;
  const list = (branches ?? []).filter((b): b is string => typeof b === "string" && b.trim().length > 0);
  const origin = `origin/${base}`;
  if (list.includes(origin)) return origin;
  const upstream = `upstream/${base}`;
  if (list.includes(upstream)) return upstream;
  if (list.includes(base)) return base;
  return null;
}

/** Whether a GitHub PR head SHA corresponds to the local worktree HEAD (short or full hash). */
export function headOidMatchesLocal(
  headOid: string | null | undefined,
  localHead: string | null | undefined,
): boolean | null {
  const remote = (headOid ?? "").trim().toLowerCase();
  const local = (localHead ?? "").trim().toLowerCase();
  if (!remote || !local) return null;
  return remote.startsWith(local) || local.startsWith(remote);
}

/** Short readable head SHA for display, or "" when unknown. */
export function shortHead(oid: string | null | undefined): string {
  const value = (oid ?? "").trim();
  return value.length > 7 ? value.slice(0, 7) : value;
}
