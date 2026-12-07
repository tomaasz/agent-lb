import { resolveTargetModel } from './provider-translator.js';
import { isAgyModelName } from './model.js';
import { resolveMappedModel } from './provider.js';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasForbiddenKey(obj) {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
  }
  return false;
}

// Exact model names, deliberately no wildcard fallback to an unrelated model.
// Legacy preserves existing installations. Explicit denies every unlisted change.
export function validateSubstitutionPolicy(policy) {
  if (policy == null) return;
  if (!isPlainObject(policy) || hasForbiddenKey(policy)) {
    throw new Error('fallbackPolicy must be a plain object');
  }
  if (!['legacy', 'explicit'].includes(policy.mode)) throw new Error('fallbackPolicy.mode must be legacy or explicit');
  if (policy.rules != null && !Array.isArray(policy.rules)) throw new Error('fallbackPolicy.rules must be an array');
  const seen = new Set();
  for (const rule of policy.rules || []) {
    if (!isPlainObject(rule) || hasForbiddenKey(rule) ||
        typeof rule.fromModel !== 'string' || !rule.fromModel.trim() ||
        typeof rule.toModel !== 'string' || !rule.toModel.trim() ||
        !['anthropic', 'codex'].includes(rule.toProvider)) throw new Error('invalid fallbackPolicy rule');
    if (isAgyModelName(rule.fromModel) || isAgyModelName(rule.toModel)) {
      throw new Error('fallbackPolicy cannot substitute AGY/Gemini models');
    }
    const key = JSON.stringify([rule.fromModel, rule.toProvider]);
    if (seen.has(key)) throw new Error('duplicate fallbackPolicy source/provider rule');
    seen.add(key);
  }
}

export function effectiveSubstitutionPolicy(...policies) {
  for (const policy of policies) {
    if (policy !== null && policy !== undefined) return policy;
  }
  return null;
}

export function substitutedModel(policy, sourceModel, targetProvider) {
  const rule = policy?.rules?.find(r => r.fromModel === sourceModel && r.toProvider === targetProvider);
  if (rule) return rule.toModel;
  return resolveTargetModel(sourceModel, targetProvider);
}
export function substitutionAllowed(policy, sourceModel, targetProvider, finalModel, options = null) {
  if ((isAgyModelName(sourceModel) || isAgyModelName(finalModel)) && sourceModel !== finalModel) return false;
  if (!policy || policy.mode === 'legacy') return true;
  if (sourceModel === finalModel) return true;
  if ((sourceModel === 'claude-opus-5.5' || sourceModel === 'claude-opus-5-5') && (finalModel === 'claude-opus-5.5' || finalModel === 'claude-opus-5-5')) return true;
  if ((sourceModel === 'claude-sonnet-5.5' || sourceModel === 'claude-sonnet-5-5') && (finalModel === 'claude-sonnet-5.5' || finalModel === 'claude-sonnet-5-5')) return true;
  if ((sourceModel === 'claude-haiku-5.5' || sourceModel === 'claude-haiku-5-5') && (finalModel === 'claude-haiku-5.5' || finalModel === 'claude-haiku-5-5')) return true;
  if ((sourceModel === 'claude-haiku-4-5' || sourceModel === 'claude-haiku-4-5-20251001') && (finalModel === 'claude-haiku-4-5' || finalModel === 'claude-haiku-4-5-20251001')) return true;
  if (
    options?.accountModelMap &&
    typeof options.accountModelMap === 'object' &&
    typeof sourceModel === 'string' &&
    resolveMappedModel(sourceModel, options.accountModelMap) === finalModel
  ) {
    return true;
  }
  return !!policy.rules?.some(r => r.fromModel === sourceModel && r.toProvider === targetProvider && r.toModel === finalModel);
}

// One log line for every model the proxy changed on its way upstream, so a
// substitution is never silent. Null when nothing changed.
export function modelChangeNote(sourceModel, finalModel, accountName) {
  if (!sourceModel || !finalModel || sourceModel === finalModel) return null;
  return `[AgentLB] Model changed: "${sourceModel}" -> "${finalModel}" (account "${accountName}")`;
}
