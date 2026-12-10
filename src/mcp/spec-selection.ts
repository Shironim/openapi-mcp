import { assertWorkspaceRoot } from '../engine/index.js';

export function resolveEffectiveDefaultSpec(
  root: string | undefined,
  baseRoot: string,
  defaultSpec?: string,
  configuredRoot?: string
): string | undefined {
  if (!defaultSpec) return undefined;
  if (!root) return defaultSpec;
  try {
    return assertWorkspaceRoot(root, configuredRoot) === assertWorkspaceRoot(baseRoot, configuredRoot)
      ? defaultSpec
      : undefined;
  } catch {
    return undefined;
  }
}
