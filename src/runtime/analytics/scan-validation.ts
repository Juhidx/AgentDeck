import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { RuntimeError } from '../files';
import type { AnalyticsScanRequest } from './worker-contract';

export const defaultScanBudget = 32 * 1024 * 1024;
export const maxScanBudget = 256 * 1024 * 1024;
export const maxScanFiles = 16_384;
export const scanHandlePattern = /^[a-f0-9]{64}$/;

export interface ValidatedScanRequest {
  cap: number;
  allowZst: boolean;
}

export function resolveScanSourcePath(root: string, relativePath: string, allowZst: boolean): string | undefined {
  const parts = relativePath.split(/[\\/]/);
  const validExt = relativePath.endsWith('.jsonl') || (allowZst && relativePath.endsWith('.jsonl.zst'));
  if (!validExt || isAbsolute(relativePath) || parts.some(part => !part || part === '.' || part === '..' || /[:\0]/.test(part))) {
    return undefined;
  }
  return join(root, ...parts);
}

export function validateScanRequest(request: AnalyticsScanRequest): ValidatedScanRequest {
  const cap = request.maxBytes ?? defaultScanBudget;
  if (!isAbsolute(request.root) || !Number.isSafeInteger(cap) || cap < 1 || cap > maxScanBudget || request.files.length > maxScanFiles) {
    throw new RuntimeError('Invalid analytics scan budget or root.');
  }
  if ((request.antigravity !== undefined && (request.antigravity !== true || request.codex || request.claude)) ||
      (request.codex?.projectNamespace !== undefined && !scanHandlePattern.test(request.codex.projectNamespace)) ||
      (request.claude && (request.codex || !scanHandlePattern.test(request.claude.identityNamespace) ||
      (request.claude.trackTurns !== undefined && request.claude.trackTurns !== true) ||
      (request.claude.analyzeContent !== undefined && request.claude.analyzeContent !== true)))) {
    throw new RuntimeError('Invalid analytics decoder configuration.');
  }
  const handles = new Set<string>();
  for (const file of request.files) {
    if (!scanHandlePattern.test(file.handle) || handles.has(file.handle)) {
      throw new RuntimeError('Invalid analytics source handle.');
    }
    handles.add(file.handle);
  }
  return { cap, allowZst: Boolean(request.codex) };
}

export function tryValidateScanRequest(request: AnalyticsScanRequest): ValidatedScanRequest | undefined {
  try {
    return validateScanRequest(request);
  } catch {
    return undefined;
  }
}

export async function resolveCanonicalScanRoot(rootPath: string): Promise<string> {
  const root = resolve(rootPath);
  const rootInfo = await lstat(root);
  if (!rootInfo.isDirectory()) {
    throw new RuntimeError('The analytics source root must be a regular directory.');
  }
  const canonicalRoot = await realpath(root);
  const canonicalInfo = await lstat(canonicalRoot);
  if (!canonicalInfo.isDirectory() || canonicalInfo.dev !== rootInfo.dev || canonicalInfo.ino !== rootInfo.ino) {
    throw new RuntimeError('The analytics source root changed during discovery.');
  }
  return canonicalRoot;
}
