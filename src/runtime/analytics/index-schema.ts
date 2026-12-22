import type { AnalyticsUtcHourIndexV1, IndexedAnalyticsProvider, UtcBucketAggregate } from '../../shared/analytics';
import { portableDigestPattern, portableGitProjectKeyPattern } from '../../shared/analytics-portable';
import { isoTimestamp, object } from '../../shared/validation';
import { validProjectLabel } from '../project-label';
import { antigravityModelId } from './antigravity-usage';
import { optionalUsageCounts } from '../../shared/analytics-buckets';
import { claudeBranchLabel } from './claude-branch';
import { modelId } from './pricing-rates';
import { fingerprintBlockBytes } from './rollout-fingerprint';

export interface AnalyticsIndexTarget {
  provider: IndexedAnalyticsProvider;
  homeHash: string;
}

export type AnalyticsFileCheckpoint = AnalyticsUtcHourIndexV1['files'][string];

const providers = ['claude', 'codex', 'antigravity'] as const;
const digest = /^[a-f0-9]{64}$/;
const codexFingerprint = /^[a-f0-9]{32}$/;
const day = /^\d{4}-\d{2}-\d{2}$/;
const hour = /^\d{4}-\d{2}-\d{2}T\d{2}$/;
const quantities = ['turns', 'sessions', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'pricedTokens', 'totalTokens'] as const;
const sessionRoles = new Set(['root', 'subagent', 'approval-reviewer', 'unknown']);

export function isIndexProvider(value: unknown): value is IndexedAnalyticsProvider {
  return typeof value === 'string' && providers.some(provider => provider === value);
}

export function isIndexTarget(value: AnalyticsIndexTarget): boolean {
  return isIndexProvider(value.provider) && typeof value.homeHash === 'string' && digest.test(value.homeHash);
}

function amount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function count(value: unknown): value is number {
  return amount(value) && Number.isSafeInteger(value);
}

function onlyKeys(row: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(row).every(key => keys.includes(key));
}

function rows(value: unknown, keyIsValid: (key: string) => boolean, rowIsValid: (row: unknown) => boolean): boolean {
  const record = object(value);
  return !!record && Object.entries(record).every(([key, row]) => keyIsValid(key) && rowIsValid(row));
}

function compactUsage(row: Record<string, unknown>): boolean {
  return count(row.tokens) && count(row.turns) && amount(row.costUsd);
}

function modelUsage(value: unknown): boolean {
  const row = object(value);
  if (!row || !onlyKeys(row, ['tokens', 'turns', 'costUsd', 'effort', 'efforts', 'pricingTokens']) || !compactUsage(row) ||
      (row.effort !== undefined && (typeof row.effort !== 'string' || !/^[a-z\d_-]{1,32}$/i.test(row.effort))) ||
      (row.efforts !== undefined && !rows(row.efforts, key => /^[a-z\d_-]{1,32}$/i.test(key), tokens => count(tokens)))) return false;
  if (row.pricingTokens === undefined) return true;
  const pricing = object(row.pricingTokens);
  return !!pricing && onlyKeys(pricing, ['freshInput', 'cacheRead', 'output', 'cacheWrite5m', 'cacheWrite1h']) &&
    count(pricing.freshInput) && count(pricing.cacheRead) && count(pricing.output) &&
    (pricing.cacheWrite5m === undefined || count(pricing.cacheWrite5m)) &&
    (pricing.cacheWrite1h === undefined || count(pricing.cacheWrite1h)) &&
    count(row.tokens) && pricing.freshInput + pricing.cacheRead + pricing.output +
      (pricing.cacheWrite5m ?? 0) + (pricing.cacheWrite1h ?? 0) <= row.tokens;
}

function projectUsage(value: unknown): boolean {
  const row = object(value);
  return !!row && onlyKeys(row, ['tokens', 'turns', 'costUsd', 'label', 'portableKey', 'pricedTokens']) && compactUsage(row) &&
    (row.pricedTokens === undefined || (count(row.pricedTokens) && count(row.tokens) && row.pricedTokens <= row.tokens)) &&
    (row.portableKey === undefined || (typeof row.portableKey === 'string' && portableGitProjectKeyPattern.test(row.portableKey))) &&
    typeof row.label === 'string' && row.label.length > 0 && row.label.length <= 255 &&
    !/[\\/:]/u.test(row.label) && !Array.from(row.label).some(char => char.charCodeAt(0) < 32) && row.label !== '.' && row.label !== '..';
}

function bucket(value: unknown): value is UtcBucketAggregate {
  const row = object(value);
  return !!row && onlyKeys(row, [...quantities, ...optionalUsageCounts, 'costUsd', 'byModel', 'byProjectHandle']) &&
    quantities.every(key => count(row[key])) && optionalUsageCounts.every(key => row[key] === undefined || count(row[key])) &&
    amount(row.costUsd) && rows(row.byModel, modelId, modelUsage) &&
    (row.byProjectHandle === undefined || rows(row.byProjectHandle, key => digest.test(key), projectUsage));
}

function utcKey(key: string, granularity: 'utc-hour' | 'utc-day'): boolean {
  const hourly = granularity === 'utc-hour';
  if (!(hourly ? hour : day).test(key)) return false;
  const stamp = hourly ? `${key}:00:00.000Z` : `${key}T00:00:00.000Z`;
  return isoTimestamp(stamp) === stamp;
}

const baseCheckpointFields = ['dev', 'ino', 'size', 'mtimeMs', 'byteOffset', 'bucketGranularity', 'buckets', 'discardingLine'] as const;

interface CheckpointContext {
  size: number;
  byteOffset: number;
  bucketGranularity: 'utc-hour' | 'utc-day';
}

interface ProviderCheckpointCodec {
  readonly fields: readonly string[];
  validate(row: Record<string, unknown>, context: CheckpointContext): boolean;
}

const providerCheckpointCodecs: Record<IndexedAnalyticsProvider, ProviderCheckpointCodec> = {
  codex: {
    fields: ['zstdHeaderHex', 'codex', 'archived', 'content', 'codexProofs', 'inheritedUsage'],
    validate(row, { size, byteOffset, bucketGranularity }) {
      return (row.zstdHeaderHex === undefined || (typeof row.zstdHeaderHex === 'string' &&
          /^28b52ffd(?:[a-f0-9]{2}){2,14}$/.test(row.zstdHeaderHex))) &&
        (row.codex === undefined || codexResume(row.codex)) &&
        (row.archived === undefined || row.archived === true) &&
        (row.content === undefined || rolloutFingerprint(row.content, size)) &&
        (row.codexProofs === undefined || lineageProofs(row.codexProofs, byteOffset)) &&
        (row.inheritedUsage === undefined || usageBuckets(row.inheritedUsage, bucketGranularity));
    },
  },
  claude: {
    fields: ['claudeUsage', 'claudeProjects', 'claudeAttribution', 'claudePortableAttribution', 'claudeInputs', 'claudeTurn'],
    validate(row) {
      return (row.claudeUsage === undefined || (Array.isArray(row.claudeUsage) && row.claudeUsage.every(claudeUsage))) &&
        (row.claudeProjects === undefined || rows(row.claudeProjects, key => digest.test(key), claudeProject)) &&
        (row.claudeAttribution === undefined || row.claudeAttribution === true) &&
        (row.claudePortableAttribution === undefined || row.claudePortableAttribution === true) &&
        (row.claudeTurn === undefined || row.claudeTurn === null || turnBoundary(row.claudeTurn)) &&
        (row.claudeInputs === undefined || (Array.isArray(row.claudeInputs) && row.claudeInputs.every(claudeInput)));
    },
  },
  antigravity: {
    fields: ['antigravity'],
    validate(row) {
      return row.antigravity === undefined || antigravitySteps(row.antigravity);
    },
  },
};

const providerAllowedFields: Record<IndexedAnalyticsProvider, readonly string[]> = {
  codex: [...baseCheckpointFields, ...providerCheckpointCodecs.codex.fields],
  claude: [...baseCheckpointFields, ...providerCheckpointCodecs.claude.fields],
  antigravity: [...baseCheckpointFields, ...providerCheckpointCodecs.antigravity.fields],
};

function checkpoint(value: unknown, provider: IndexedAnalyticsProvider): value is AnalyticsFileCheckpoint {
  const row = object(value);
  if (!row || !onlyKeys(row, providerAllowedFields[provider])) return false;
  const { dev, ino, size, mtimeMs, byteOffset, bucketGranularity } = row;
  if (!amount(dev) || !Number.isInteger(dev) || !amount(ino) || !Number.isInteger(ino) || !count(size) || typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs) ||
      !count(byteOffset) || byteOffset > size || (bucketGranularity !== 'utc-hour' && bucketGranularity !== 'utc-day')) return false;
  if (row.discardingLine !== undefined && row.discardingLine !== true) return false;
  return providerCheckpointCodecs[provider].validate(row, { size, byteOffset, bucketGranularity }) &&
    usageBuckets(row.buckets, bucketGranularity);
}

function turnBoundary(value: unknown): boolean {
  const row = object(value);
  return !!row && onlyKeys(row, ['session', 'turn', 'observedAt']) && fingerprint(row.session) &&
    fingerprint(row.turn) && typeof row.observedAt === 'string' && isoTimestamp(row.observedAt) === row.observedAt;
}

function claudeUsage(value: unknown): boolean {
  const row = object(value);
  const branch = object(row?.branch);
  const workflow = object(row?.workflow);
  return !!row && onlyKeys(row, ['message', 'request', 'session', 'turn', 'portableOwner', 'portableSession', 'observedAt', 'model', 'tokens', 'project', 'branch', 'workflow',
    'outputContent']) &&
    (row.portableOwner === undefined || (typeof row.portableOwner === 'string' && /^claude:[a-f0-9]{24}$/.test(row.portableOwner))) &&
    (row.turn === undefined || (turnBoundary(row.turn) && object(row.turn)?.session === row.session)) &&
    fingerprint(row.message) && (row.request === undefined || fingerprint(row.request)) &&
    (row.session === undefined || fingerprint(row.session)) &&
    (row.portableSession === undefined || portableDigest(row.portableSession)) &&
    typeof row.observedAt === 'string' &&
    isoTimestamp(row.observedAt) === row.observedAt &&
    (row.model === undefined || (typeof row.model === 'string' && modelId(row.model))) &&
    (row.project === undefined || (typeof row.project === 'string' && digest.test(row.project))) &&
    (row.branch === undefined || (!!branch && onlyKeys(branch, ['handle', 'label']) &&
      fingerprint(branch.handle) && !!claudeBranchLabel(branch.label) && row.project !== undefined)) &&
    (row.workflow === undefined || (!!workflow && onlyKeys(workflow, ['run', 'agent']) &&
      fingerprint(workflow.run) && fingerprint(workflow.agent))) &&
    (row.outputContent === undefined || numericVector(row.outputContent, 4)) && numericVector(row.tokens, 6);
}

function claudeInput(value: unknown): boolean {
  const row = object(value);
  return !!row && onlyKeys(row, ['event', 'observedAt', 'tokens']) && fingerprint(row.event) &&
    typeof row.observedAt === 'string' && isoTimestamp(row.observedAt) === row.observedAt && numericVector(row.tokens, 2);
}

function numericVector(value: unknown, length: number): boolean {
  return Array.isArray(value) && value.length === length && value.every(count) &&
    count(value.reduce((total, entry) => total + entry, 0));
}

function antigravitySteps(value: unknown): boolean {
  const row = object(value);
  return !!row && onlyKeys(row, ['session', 'portableSession', 'steps']) && typeof row.session === 'string' && digest.test(row.session) &&
    (row.portableSession === undefined || portableDigest(row.portableSession)) &&
    Array.isArray(row.steps) && row.steps.every(antigravityStep);
}

function antigravityStep(value: unknown): boolean {
  const row = object(value);
  return !!row && onlyKeys(row, ['step', 'observedAt', 'model', 'effort', 'tokens', 'portableOwner', 'checkpoint']) &&
    (row.checkpoint === undefined || typeof row.checkpoint === 'boolean') && count(row.step) &&
    (row.portableOwner === undefined || (typeof row.portableOwner === 'string' && /^antigravity:[a-f0-9]{24}$/.test(row.portableOwner))) &&
    typeof row.observedAt === 'string' && isoTimestamp(row.observedAt) === row.observedAt && numericVector(row.tokens, 3) &&
    (row.model === undefined || (typeof row.model === 'string' && antigravityModelId(row.model))) &&
    (row.effort === undefined || (typeof row.effort === 'string' && /^(?:minimal|low|medium|high|xhigh)$/.test(row.effort)));
}

function claudeProject(value: unknown): boolean {
  const row = object(value);
  if (!row || !onlyKeys(row, ['folderLabel', 'repository']) || !validProjectLabel(row.folderLabel)) return false;
  if (row.repository === undefined) return true;
  const repository = object(row.repository);
  return !!repository && onlyKeys(repository, ['handle', 'label', 'portableKey']) && typeof repository.handle === 'string' &&
    digest.test(repository.handle) && validProjectLabel(repository.label) &&
    (repository.portableKey === undefined || (typeof repository.portableKey === 'string' && portableGitProjectKeyPattern.test(repository.portableKey)));
}

function usageBuckets(value: unknown, bucketGranularity: 'utc-hour' | 'utc-day'): boolean {
  const buckets = object(value);
  return !!buckets && (bucketGranularity !== 'utc-hour' || Object.keys(buckets).length <= 720) &&
    rows(buckets, key => utcKey(key, bucketGranularity), bucket);
}

function rolloutFingerprint(value: unknown, size: number): boolean {
  const row = object(value);
  if (!row || !onlyKeys(row, ['offset', 'chain', 'digest']) || !count(row.offset) || row.offset > size ||
    row.offset % fingerprintBlockBytes !== 0) return false;
  const chainValid = row.offset === 0 ? row.chain === undefined : typeof row.chain === 'string' && digest.test(row.chain);
  return chainValid && (row.digest === undefined || (typeof row.digest === 'string' && digest.test(row.digest) &&
    size - row.offset < fingerprintBlockBytes));
}

function fingerprint(value: unknown): boolean {
  return typeof value === 'string' && codexFingerprint.test(value);
}

function portableDigest(value: unknown): boolean {
  return typeof value === 'string' && portableDigestPattern.test(value);
}

function codexProject(value: unknown): boolean {
  const row = object(value);
  if (!row || !onlyKeys(row, ['handle', 'folderLabel', 'repository']) ||
      typeof row.handle !== 'string' || !digest.test(row.handle) || !validProjectLabel(row.folderLabel)) return false;
  if (row.repository === undefined) return true;
  const repository = object(row.repository);
  return !!repository && onlyKeys(repository, ['handle', 'label', 'portableKey']) && typeof repository.handle === 'string' &&
    digest.test(repository.handle) && validProjectLabel(repository.label) &&
    (repository.portableKey === undefined || (typeof repository.portableKey === 'string' && portableGitProjectKeyPattern.test(repository.portableKey)));
}

function codexResume(value: unknown): boolean {
  const resume = object(value);
  if (!resume || !onlyKeys(resume, ['context', 'recentReplayKeys', 'countedTurn', 'lineage', 'structure', 'pricingInputs',
    'project', 'projectAttribution', 'portableAttribution'])) return false;
  const keys = resume.recentReplayKeys;
  if (keys !== undefined && (!Array.isArray(keys) || keys.length > 32 || !keys.every(fingerprint))) return false;
  if (resume.countedTurn !== undefined && !fingerprint(resume.countedTurn)) return false;
  if (resume.lineage !== undefined && !lineage(resume.lineage)) return false;
  if (resume.structure !== undefined && !structure(resume.structure)) return false;
  if (resume.pricingInputs !== undefined && resume.pricingInputs !== true) return false;
  if (resume.project !== undefined && !codexProject(resume.project)) return false;
  if (resume.projectAttribution !== undefined && resume.projectAttribution !== true) return false;
  if (resume.portableAttribution !== undefined && resume.portableAttribution !== true) return false;
  if (resume.context === undefined) return true;
  const context = object(resume.context);
  return !!context && onlyKeys(context, ['model', 'effort', 'turnId']) &&
    (context.model === undefined || (typeof context.model === 'string' && modelId(context.model))) &&
    (context.effort === undefined || (typeof context.effort === 'string' && /^[a-z\d_-]{1,32}$/i.test(context.effort))) &&
    (context.turnId === undefined || fingerprint(context.turnId));
}

function structure(value: unknown): boolean {
  const row = object(value);
  if (!row || !onlyKeys(row, ['patchSeen', 'recentCallKeys', 'lastActiveAt'])) return false;
  const keys = row.recentCallKeys;
  return (row.patchSeen === undefined || row.patchSeen === true) &&
    (keys === undefined || (Array.isArray(keys) && keys.length <= 32 && keys.every(fingerprint))) &&
    (row.lastActiveAt === undefined || isoTimestamp(row.lastActiveAt) === row.lastActiveAt);
}

function historyProof(value: unknown): boolean {
  const row = object(value);
  return !!row && onlyKeys(row, ['count', 'digest']) && count(row.count) && row.count > 0 && fingerprint(row.digest);
}

function lineage(value: unknown): boolean {
  const row = object(value);
  if (!row || !onlyKeys(row, ['inspected', 'session', 'portableOwner', 'portableSession', 'startedAt', 'history', 'fork', 'role', 'parent']) ||
    (row.portableOwner !== undefined && (typeof row.portableOwner !== 'string' || !/^codex:[a-f0-9]{24}$/.test(row.portableOwner))) ||
    (row.inspected !== undefined && row.inspected !== true) ||
    (row.session !== undefined && !fingerprint(row.session)) ||
    (row.portableSession !== undefined && !portableDigest(row.portableSession)) ||
    (row.role !== undefined && (typeof row.role !== 'string' || !sessionRoles.has(row.role))) ||
    (row.parent !== undefined && !fingerprint(row.parent)) ||
    (row.startedAt !== undefined && isoTimestamp(row.startedAt) !== row.startedAt) ||
    (row.history !== undefined && !historyProof(row.history))) return false;
  if (row.fork === undefined) return true;
  const fork = object(row.fork);
  return !!fork && onlyKeys(fork, ['parent', 'inherited', 'closed']) && !!row.session && !!row.startedAt && fingerprint(fork.parent) &&
    (fork.inherited === undefined || historyProof(fork.inherited)) && (fork.closed === undefined || fork.closed === true);
}

function lineageProofs(value: unknown, maxOffset: number): boolean {
  const row = object(value);
  return !!row && onlyKeys(row, ['byteOffset', 'discardingLine', 'history', 'found']) && count(row.byteOffset) &&
    row.byteOffset <= maxOffset && (row.discardingLine === undefined || row.discardingLine === true) &&
    (row.history === undefined || historyProof(row.history)) &&
    rows(row.found, key => /^[1-9]\d*$/.test(key) && count(Number(key)), fingerprint);
}

export function isAnalyticsIndex(value: unknown, target: AnalyticsIndexTarget): value is AnalyticsUtcHourIndexV1 {
  const row = object(value);
  return !!row && onlyKeys(row, ['schemaVersion', 'provider', 'homeHash', 'updatedAt', 'files']) &&
    row.schemaVersion === 1 && row.provider === target.provider && row.homeHash === target.homeHash &&
    isoTimestamp(row.updatedAt) !== undefined && rows(row.files, key => digest.test(key), file => checkpoint(file, target.provider));
}
