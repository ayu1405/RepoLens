import type { ImpactLevel, ImpactResponse } from './types';

export const MAX_IMPACT_BYTES = 64 * 1024;
export const MAX_CHANGE_LENGTH = 2_000;
export const MAX_IMPACT_FILES = 10;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isText(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length <= maxLength && value.trim().length > 0;
}

export function isList<T>(value: unknown, limit: number, valid: (entry: unknown) => entry is T): value is T[] {
  return Array.isArray(value) && value.length <= limit && value.every(valid);
}

function isImpactLevel(value: unknown): value is ImpactLevel {
  return value === 'high' || value === 'medium' || value === 'low';
}

/** Validates the full response and returns only fields used by RepoLens. */
export function validateImpactResponse(value: unknown, paths: ReadonlySet<string>): ImpactResponse | null {
  const isKnownPath = (path: unknown): path is string => typeof path === 'string' && paths.has(path);
  if (!isRecord(value) || !isText(value.summary, 4_000) ||
      !isList(value.affectedFiles, MAX_IMPACT_FILES, isRecord) ||
      !isList(value.dependencyPaths, MAX_IMPACT_FILES, isRecord) ||
      !isList(value.testsToUpdate, MAX_IMPACT_FILES, isKnownPath) ||
      !isList(value.risks, MAX_IMPACT_FILES, (risk): risk is string => isText(risk, 2_000)) ||
      typeof value.confidence !== 'number' || !Number.isFinite(value.confidence) ||
      value.confidence < 0 || value.confidence > 1) return null;

  const affectedFiles: ImpactResponse['affectedFiles'] = [];
  const seen = new Set<string>();
  for (const { path, impact, reason, recommendedChange } of value.affectedFiles) {
    if (!isKnownPath(path) || seen.has(path) || !isImpactLevel(impact) ||
        !isText(reason, 2_000) || !isText(recommendedChange, 2_000)) return null;
    seen.add(path);
    affectedFiles.push({ path, impact, reason, recommendedChange });
  }

  const dependencyPaths: ImpactResponse['dependencyPaths'] = [];
  for (const { path, reason } of value.dependencyPaths) {
    if (!isList(path, MAX_IMPACT_FILES, isKnownPath) || path.length < 2 || !isText(reason, 2_000)) return null;
    dependencyPaths.push({ path, reason });
  }

  return {
    summary: value.summary,
    affectedFiles,
    dependencyPaths,
    testsToUpdate: [...new Set(value.testsToUpdate)],
    risks: value.risks,
    confidence: value.confidence,
    source: value.source === 'fallback' ? 'fallback' : 'ai',
  };
}
