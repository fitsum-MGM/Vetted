import { createHash } from 'node:crypto';
import { z } from 'zod';

export type PrReviewArtifactKind = 'attempt_tests' | 'comparison_list' | 'attempt_log_tail';

export type PrReviewFindingProvenance =
  'base_config' | 'reported_by_pr_run' | 'diff_analysis' | 'system';

export const PR_REVIEW_LIMITS = {
  schemaVersion: 1,
  maxPrNumber: 1_000_000_000,
  maxTestsPerAttempt: 2_000,
  maxComparisons: 4_000,
  maxFindings: 200,
  minEvidencePerFinding: 1,
  maxEvidencePerFinding: 5,
  maxChangedTestFiles: 100,
  maxAttemptDurationMs: 300_000,
  maxTotalDurationMs: 1_500_000,
  maxOutputBytes: 16_777_216,
  maxEvaluationSummaryBytes: 2_097_152,
  maxAttemptTestsBytes: 5_242_880,
  maxComparisonListBytes: 4_194_304,
  maxLogTailBytes: 65_536,
  maxSuiteBytes: 200,
  maxNameBytes: 256,
  maxSummaryBytes: 512,
  maxTitleBytes: 120,
  maxMessageBytes: 1_024,
  maxPathBytes: 256,
  maxExcerptBytes: 512,
} as const;

export const COMPARISON_CLASSES = [
  'new_failure',
  'already_failing',
  'fixed',
  'unchanged_pass',
  'added',
  'removed',
  'flaky',
  'inconclusive',
  'infrastructure_error',
] as const;

export type ComparisonClass = (typeof COMPARISON_CLASSES)[number];

export type SummaryCounts = Record<ComparisonClass, number>;

export interface ConfigSource {
  ref: 'base';
  sha: string;
  path: string;
  sha256: string;
}

export interface EvidencePointer {
  kind: 'file_line' | 'command_exit' | 'test_id' | 'diff_path';
  sha: string;
  path?: string | null;
  pathTruncated: boolean;
  startLine?: number | null;
  endLine?: number | null;
  commandId?: string | null;
  exitCode?: number | null;
  testId?: string | null;
  excerpt?: string | null;
  excerptTruncated: boolean;
}

export class PrReviewValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PrReviewValidationError';
  }
}

const SHA1_HEX_RE = /^[0-9a-f]{40}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ISO_UTC_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?Z$/;
const REPO_FULL_NAME_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const TEST_ID_RE = /^[a-z0-9-]{1,64}$/;
const RULE_ID_RE = /^[a-z0-9._-]{1,64}$/;
const COMMAND_ID_RE = /^[a-z0-9._-]{1,64}$/;
const EXTERNAL_RUN_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const DRIVE_LETTER_RE = /^[A-Za-z]:/;
const URL_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
// Reject and strip ANSI CSI/OSC/DCS/ESC/C1 sequences and Unicode bidi/zero-width formatting chars.
const ANSI_ESCAPE_SOURCE =
  '\\u001b\\[[0-9;?]*[ -/]*[@-~]' +
  '|\\u001b\\][^\\u0007\\u001b]*(?:\\u0007|\\u001b\\\\)' +
  '|\\u001b[PX^_][^\\u001b]*\\u001b\\\\' +
  '|\\u001b[()][0-9A-Za-z]' +
  '|\\u001b[@-Z\\\\-_]' +
  '|\\u009b[0-9;?]*[ -/]*[@-~]' +
  '|\\u009d[^\\u0007\\u009c]*(?:\\u0007|\\u009c)';
const ANSI_ESCAPE_RE = new RegExp(ANSI_ESCAPE_SOURCE);
const ANSI_ESCAPE_GLOBAL_RE = new RegExp(ANSI_ESCAPE_SOURCE, 'g');
const BIDI_INVISIBLE_SOURCE = '[\\u200B-\\u200F\\u202A-\\u202E\\u2066-\\u2069\\uFEFF]';
const BIDI_INVISIBLE_RE = new RegExp(BIDI_INVISIBLE_SOURCE);
const BIDI_INVISIBLE_GLOBAL_RE = new RegExp(BIDI_INVISIBLE_SOURCE, 'g');
const PEM_BEGIN_RE = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/;
const PEM_END_RE = /-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/;
const GITHUB_TOKEN_RE = /\b(?:gh[pousr]_[A-Za-z0-9]{20,255}|github_pat_[A-Za-z0-9_]{20,255})\b/g;
const AUTH_HEADER_RE = /(authorization\s*[:=]\s*(?:bearer|basic|token)\s+)[^\s,;'"`]+/gi;
const BEARER_TOKEN_RE = /\b(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const CONNECTION_STRING_SECRET_RE = /\b([a-z][a-z0-9+.-]*:\/\/)([^:@/\s"'<>]*):([^@/\s"'<>]+)@/gi;
const ENV_ASSIGNMENT_RE =
  /(?<![A-Za-z0-9_])([A-Za-z0-9_]+)(\s*=\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;]+)/g;
const SENSITIVE_KEY_PARTS = new Set([
  'TOKEN',
  'TOKENS',
  'SECRET',
  'SECRETS',
  'PASSWORD',
  'PASSWD',
  'PASS',
  'APIKEY',
  'CREDENTIAL',
  'CREDENTIALS',
  'KEY',
  'KEYS',
  'AUTH',
]);
const SENSITIVE_KEY_SUBSTRING_RE =
  /(?:token|secret|password|passwd|apikey|credential|privatekey|accesskey|authkey)/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasDisallowedControlChars(value: string, allowNewlines: boolean): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      return true;
    }
    if (code < 0x20) {
      if (allowNewlines && (code === 0x09 || code === 0x0a)) {
        continue;
      }
      return true;
    }
  }
  return false;
}

function stripDisallowedControlChars(value: string, allowNewlines: boolean): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      continue;
    }
    if (code < 0x20) {
      if (code === 0x09 || code === 0x0a) {
        out += allowNewlines ? value[i] : ' ';
      }
      continue;
    }
    out += value[i];
  }
  return out;
}

/**
 * Normalize CRLF and lone CR line endings to LF.
 */
export function normalizeLineEndings(value: string): string {
  return value.replace(/\r\n|\r/g, '\n');
}

/**
 * Sanitize untrusted PR text by normalizing CRLF, stripping ANSI escape sequences,
 * disallowed control characters (C0/DEL/C1), and Unicode bidi/zero-width invisible
 * characters (including U+200D joiners so strict validators accept sanitized output),
 * then normalizing to Unicode NFC.
 */
export function sanitizePrReviewText(
  value: string,
  options: { allowNewlines?: boolean } = {},
): string {
  const allowNewlines = options.allowNewlines ?? false;
  let current = normalizeLineEndings(value);

  // Repeat up to a small fixed cap in case removing an invisible char makes an ANSI sequence contiguous.
  for (let pass = 0; pass < 4; pass += 1) {
    const next = stripDisallowedControlChars(
      current.replace(ANSI_ESCAPE_GLOBAL_RE, '').replace(BIDI_INVISIBLE_GLOBAL_RE, ''),
      allowNewlines,
    );
    if (next === current) {
      break;
    }
    current = next;
  }

  return current.normalize('NFC');
}

/**
 * Truncate a string on whole Unicode code-point boundaries so its escaped JSON
 * UTF-8 byte length does not exceed `maxEscapedBytes`.
 */
export function truncateToEscapedJsonBytes(
  value: string,
  maxEscapedBytes: number,
): { value: string; truncated: boolean } {
  if (escapedJsonBytes(value) <= maxEscapedBytes) {
    return { value, truncated: false };
  }
  let out = '';
  let used = 0;
  for (const codePoint of value) {
    const cpBytes = escapedJsonBytes(codePoint);
    if (used + cpBytes > maxEscapedBytes) {
      break;
    }
    out += codePoint;
    used += cpBytes;
  }
  return { value: out, truncated: true };
}

/**
 * Sanitize and truncate untrusted PR text on code-point boundaries.
 */
export function sanitizeAndTruncatePrReviewText(
  value: string,
  options: { maxEscapedBytes: number; allowNewlines?: boolean },
): { value: string; truncated: boolean } {
  const sanitized = sanitizePrReviewText(value, { allowNewlines: options.allowNewlines });
  return truncateToEscapedJsonBytes(sanitized, options.maxEscapedBytes);
}

function redactPrivateKeys(input: string): string {
  let remaining = input;
  let out = '';

  while (remaining.length > 0) {
    const beginMatch = PEM_BEGIN_RE.exec(remaining);
    if (!beginMatch) {
      out += remaining;
      break;
    }
    out += remaining.slice(0, beginMatch.index);
    out += '[REDACTED_PRIVATE_KEY]';
    const afterBegin = remaining.slice(beginMatch.index + beginMatch[0].length);
    const endMatch = PEM_END_RE.exec(afterBegin);
    if (!endMatch) {
      // Unclosed private key block runs to end of input; redact the remainder.
      break;
    }
    remaining = afterBegin.slice(endMatch.index + endMatch[0].length);
  }

  return out;
}

function isSensitiveEnvKey(key: string): boolean {
  if (
    key
      .toUpperCase()
      .split('_')
      .some((part) => SENSITIVE_KEY_PARTS.has(part))
  ) {
    return true;
  }
  return SENSITIVE_KEY_SUBSTRING_RE.test(key);
}

/**
 * Best-effort secret redaction for dashboard-only log tails.
 * Covers PEM private keys (including unclosed blocks), connection strings with passwords,
 * GitHub tokens, Authorization/Bearer tokens, and common KEY=value secrets.
 * Redaction is best effort: novel secret formats may survive pattern matching, so never
 * share stored log tails publicly or post them to GitHub.
 */
export function redactLogSecrets(input: string): string {
  let output = redactPrivateKeys(input);
  output = output.replace(CONNECTION_STRING_SECRET_RE, '$1$2:[REDACTED]@');
  output = output.replace(GITHUB_TOKEN_RE, '[REDACTED]');
  output = output.replace(AUTH_HEADER_RE, '$1[REDACTED]');
  output = output.replace(BEARER_TOKEN_RE, '$1[REDACTED]');
  output = output.replace(ENV_ASSIGNMENT_RE, (match, key: string, sep: string) =>
    isSensitiveEnvKey(key) ? `${key}${sep}[REDACTED]` : match,
  );
  return output;
}

/**
 * Prepare an untrusted attempt log tail for storage: sanitize, apply best-effort
 * secret redaction before truncation, and keep at most the last 64 KiB without
 * splitting a UTF-8 character.
 *
 * Redaction is best effort; stored log tails are dashboard-only and must never be
 * treated as safe to share publicly or post to GitHub.
 */
export function preparePrReviewLogTail(raw: string | Uint8Array): Buffer {
  const decoded =
    typeof raw === 'string' ? raw : new TextDecoder('utf-8', { fatal: false }).decode(raw);
  const sanitized = sanitizePrReviewText(decoded, { allowNewlines: true });
  const redacted = redactLogSecrets(sanitized);
  const buf = Buffer.from(redacted, 'utf8');

  if (buf.byteLength <= PR_REVIEW_LIMITS.maxLogTailBytes) {
    return buf;
  }

  let start = buf.byteLength - PR_REVIEW_LIMITS.maxLogTailBytes;
  // Advance past UTF-8 continuation bytes (10xxxxxx) so the kept tail starts on a character boundary.
  while (start < buf.byteLength) {
    const byte = buf[start];
    if (byte === undefined || (byte & 0xc0) !== 0x80) {
      break;
    }
    start += 1;
  }
  return Buffer.from(buf.subarray(start));
}

/**
 * Assert that a serialized ADR-016 EvaluationSummary stays within the 2 MiB ceiling.
 */
export function assertEvaluationSummarySize(summary: unknown): number {
  const bytes = Buffer.byteLength(JSON.stringify(summary), 'utf8');
  if (bytes > PR_REVIEW_LIMITS.maxEvaluationSummaryBytes) {
    throw new PrReviewValidationError(
      `EvaluationSummary (${bytes} B) exceeds ${PR_REVIEW_LIMITS.maxEvaluationSummaryBytes} B cap`,
    );
  }
  return bytes;
}

/**
 * Return UTF-8 byte length of a string after JSON escaping, excluding surrounding quotes.
 */
export function escapedJsonBytes(value: string): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8') - 2;
}

/**
 * Compute lowercase hex SHA-256 digest of raw bytes.
 */
export function computeSha256Hex(payload: Uint8Array): string {
  return createHash('sha256').update(payload).digest('hex');
}

/**
 * Return the maximum allowed byte size for a PR review artifact kind.
 */
export function getArtifactByteLimit(kind: PrReviewArtifactKind): number {
  switch (kind) {
    case 'attempt_tests':
      return PR_REVIEW_LIMITS.maxAttemptTestsBytes;
    case 'comparison_list':
      return PR_REVIEW_LIMITS.maxComparisonListBytes;
    case 'attempt_log_tail':
      return PR_REVIEW_LIMITS.maxLogTailBytes;
  }
}

export function assertSha1Hex(value: unknown, field: string): string {
  if (typeof value !== 'string' || !SHA1_HEX_RE.test(value)) {
    throw new PrReviewValidationError(`${field} must be a 40-character lowercase hex SHA`);
  }
  return value;
}

export function assertSha256Hex(value: unknown, field: string): string {
  if (typeof value !== 'string' || !SHA256_HEX_RE.test(value)) {
    throw new PrReviewValidationError(`${field} must be a 64-character lowercase hex SHA-256`);
  }
  return value;
}

export function assertExternalRunId(value: string | null | undefined): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (!EXTERNAL_RUN_ID_RE.test(value)) {
    throw new PrReviewValidationError('externalRunId must match ^[A-Za-z0-9._-]{1,128}$');
  }
  return value;
}

export function assertCommandId(value: unknown, field = 'commandId'): string {
  if (typeof value !== 'string' || !COMMAND_ID_RE.test(value)) {
    throw new PrReviewValidationError(`${field} must match ^[a-z0-9._-]{1,64}$`);
  }
  return value;
}

export function assertRepoFullName(value: unknown, field = 'repo'): string {
  if (typeof value !== 'string' || value.includes('..') || !REPO_FULL_NAME_RE.test(value)) {
    throw new PrReviewValidationError(`${field} must be in owner/name format`);
  }
  const [owner, repoName] = value.split('/');
  if (!owner || !repoName || owner === '.' || repoName === '.') {
    throw new PrReviewValidationError(`${field} must not use "." segments`);
  }
  return value;
}

export function assertSafeText(
  value: unknown,
  options: { maxEscapedBytes: number; allowNewlines: boolean; field: string; minLength?: number },
): string {
  if (typeof value !== 'string') {
    throw new PrReviewValidationError(`${options.field} must be a string`);
  }
  const minLength = options.minLength ?? 0;
  if (value.length < minLength) {
    throw new PrReviewValidationError(`${options.field} must have length at least ${minLength}`);
  }
  if (hasDisallowedControlChars(value, options.allowNewlines)) {
    throw new PrReviewValidationError(`${options.field} contains disallowed control characters`);
  }
  if (ANSI_ESCAPE_RE.test(value) || BIDI_INVISIBLE_RE.test(value)) {
    throw new PrReviewValidationError(`${options.field} contains ANSI or invisible bidi sequences`);
  }
  if (escapedJsonBytes(value) > options.maxEscapedBytes) {
    throw new PrReviewValidationError(
      `${options.field} exceeds ${options.maxEscapedBytes} escaped JSON bytes`,
    );
  }
  return value;
}

function assertSafeRelativePath(value: unknown, field: string, maxEscapedBytes: number): string {
  const path = assertSafeText(value, {
    maxEscapedBytes,
    allowNewlines: false,
    field,
  });
  if (
    path.length === 0 ||
    path.startsWith('/') ||
    path.includes('\\') ||
    DRIVE_LETTER_RE.test(path) ||
    URL_SCHEME_RE.test(path)
  ) {
    throw new PrReviewValidationError(`${field} must be a safe repo-relative POSIX path`);
  }
  const segments = path.split('/');
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) {
    throw new PrReviewValidationError(`${field} must not contain empty, ".", or ".." segments`);
  }
  return path;
}

export function assertSafeRepoPath(value: unknown, field: string): string {
  return assertSafeRelativePath(value, field, PR_REVIEW_LIMITS.maxPathBytes);
}

export function validateConfigSource(value: unknown): ConfigSource {
  return parseContract(ConfigSourceSchema, value, 'configSource');
}

export function validateSummaryCounts(value: unknown, expectedTotal?: number): SummaryCounts {
  const counts = parseContract(SummaryCountsSchema, value, 'summaryCounts');
  if (expectedTotal !== undefined) {
    const sum = COMPARISON_CLASSES.reduce((total, key) => total + counts[key], 0);
    if (sum !== expectedTotal) {
      throw new PrReviewValidationError(
        `summaryCounts sum (${sum}) must match comparisonsCount (${expectedTotal})`,
      );
    }
  }
  return counts;
}

export function validateChangedTestFiles(
  files: unknown,
  total: number,
  truncated: boolean,
): string[] {
  const parsed = parseContract(
    ChangedTestFilesSchema,
    {
      changedTestFiles: files,
      changedTestFilesTotal: total,
      changedTestFilesTruncated: truncated,
    },
    'changedTestFiles',
  );
  return parsed.changedTestFiles;
}

function normalizeEvidencePointer(evidence: EvidencePointer): EvidencePointer {
  return {
    kind: evidence.kind,
    sha: evidence.sha,
    path: evidence.path ?? null,
    pathTruncated: evidence.pathTruncated,
    startLine: evidence.startLine ?? null,
    endLine: evidence.endLine ?? null,
    commandId: evidence.commandId ?? null,
    exitCode: evidence.exitCode ?? null,
    testId: evidence.testId ?? null,
    excerpt: evidence.excerpt ?? null,
    excerptTruncated: evidence.excerptTruncated,
  };
}

export function validateEvidencePointer(value: unknown): EvidencePointer {
  return normalizeEvidencePointer(parseContract(EvidencePointerSchema, value, 'evidence'));
}

export interface ValidatedArtifactMetadata {
  sha256: string;
  bytes: number;
  attemptId?: string;
  evaluationId?: string;
  testsCount?: number;
  comparisonsCount?: number;
  comparisonCounts?: SummaryCounts;
}

function parseStrictJsonObject(
  payload: Uint8Array,
  kind: PrReviewArtifactKind,
): Record<string, unknown> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text: string;
  try {
    text = decoder.decode(payload);
  } catch {
    throw new PrReviewValidationError(`${kind} payload is not valid UTF-8`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new PrReviewValidationError(`${kind} payload is not valid JSON`);
  }
  if (!isPlainObject(parsed)) {
    throw new PrReviewValidationError(`${kind} payload must be a JSON object`);
  }
  return parsed;
}

/**
 * Validate raw artifact bytes against ADR-016 caps, SHA-256, and strict structure.
 */
export function validateArtifactPayload(
  kind: PrReviewArtifactKind,
  payload: Uint8Array,
  expectedSha256?: string,
): ValidatedArtifactMetadata {
  const bytes = payload.byteLength;
  const maxBytes = getArtifactByteLimit(kind);
  if (bytes <= 0) {
    throw new PrReviewValidationError(`${kind} payload must not be empty`);
  }
  if (bytes > maxBytes) {
    throw new PrReviewValidationError(`${kind} payload (${bytes} B) exceeds ${maxBytes} B cap`);
  }

  const sha256 = computeSha256Hex(payload);
  if (expectedSha256 !== undefined) {
    assertSha256Hex(expectedSha256, 'sha256');
    if (sha256 !== expectedSha256) {
      throw new PrReviewValidationError(`${kind} sha256 does not match payload bytes`);
    }
  }

  if (kind === 'attempt_log_tail') {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let text: string;
    try {
      text = decoder.decode(payload);
    } catch {
      throw new PrReviewValidationError('attempt_log_tail payload is not valid UTF-8');
    }
    if (hasDisallowedControlChars(text, true)) {
      throw new PrReviewValidationError(
        'attempt_log_tail payload contains disallowed control characters',
      );
    }
    if (ANSI_ESCAPE_RE.test(text) || BIDI_INVISIBLE_RE.test(text)) {
      throw new PrReviewValidationError(
        'attempt_log_tail payload contains ANSI or invisible bidi sequences',
      );
    }
    return { sha256, bytes };
  }

  const parsed = parseStrictJsonObject(payload, kind);

  if (kind === 'attempt_tests') {
    const attemptTests = parseContract(AttemptTestsSchema, parsed, 'AttemptTests');
    return {
      sha256,
      bytes,
      attemptId: attemptTests.attemptId,
      testsCount: attemptTests.tests.length,
    };
  }

  const comparisonList = parseContract(ComparisonListSchema, parsed, 'ComparisonList');
  const comparisonCounts = Object.fromEntries(
    COMPARISON_CLASSES.map((cls) => [cls, 0]),
  ) as SummaryCounts;
  for (const comparison of comparisonList.comparisons) {
    comparisonCounts[comparison.class] += 1;
  }

  return {
    sha256,
    bytes,
    evaluationId: comparisonList.evaluationId,
    comparisonsCount: comparisonList.comparisons.length,
    comparisonCounts,
  };
}

export interface PrReviewFindingValidationInput {
  findingKey: string;
  category?: PrReviewFindingCategory;
  ruleId: string;
  title: string;
  titleTruncated: boolean;
  message: string;
  messageTruncated: boolean;
  totalCount: number;
  evidenceTruncated: boolean;
  provenance: PrReviewFindingProvenance;
  evidence: unknown[];
}

export function validatePrReviewFindingInput(
  input: PrReviewFindingValidationInput,
): EvidencePointer[] {
  const parsed = parseContract(FindingValidationInputSchema, input, 'finding');
  return parsed.evidence.map(normalizeEvidencePointer);
}

const PR_REVIEW_SOURCE_VALUES = ['sandbox', 'github_actions'] as const;
const EVALUATION_STATUS_VALUES = ['completed', 'incomplete', 'infrastructure_error'] as const;
const INCOMPLETE_REASON_VALUES = [
  'tests_limit_exceeded',
  'comparisons_limit_exceeded',
  'findings_limit_exceeded',
  'output_limit_exceeded',
  'payload_limit_exceeded',
  'attempt_timeout',
  'total_timeout',
  'invalid_report',
  'run_failed',
] as const;
const ATTEMPT_TARGET_VALUES = ['base', 'head'] as const;
const ATTEMPT_RUNNER_VALUES = ['node-test', 'go-test', 'custom'] as const;
const ATTEMPT_STATUS_VALUES = [
  'completed',
  'install_failed',
  'build_failed',
  'unexplained_exit_failure',
  'incomplete',
  'timed_out',
  'oom_killed',
  'infra_error',
] as const;
const TEST_STATUS_VALUES = [
  'passed',
  'failed',
  'error',
  'skipped',
  'timeout',
  'incomplete',
] as const;
const FAILURE_CODE_VALUES = [
  'assertion',
  'runtime_error',
  'compile_error',
  'timeout',
  'unknown',
] as const;
const REDUCED_STATE_VALUES = [
  'passed',
  'failed',
  'skipped',
  'timeout',
  'flaky',
  'run_failed',
  'incomplete',
  'infra_error',
  'absent',
] as const;
const TEST_FILE_CHANGED_VALUES = ['yes', 'no', 'unknown'] as const;
const ARTIFACT_KIND_VALUES = ['attempt_tests', 'comparison_list', 'attempt_log_tail'] as const;
const EVIDENCE_KIND_VALUES = ['file_line', 'command_exit', 'test_id', 'diff_path'] as const;
const FINDING_CATEGORY_VALUES = [
  'test_regression',
  'test_modified',
  'config_issue',
  'static_analysis',
  'hygiene',
  'security',
  'runtime',
] as const;
export type PrReviewFindingCategory = (typeof FINDING_CATEGORY_VALUES)[number];
const FINDING_SEVERITY_VALUES = ['info', 'low', 'medium', 'high', 'critical'] as const;
const FINDING_PROVENANCE_VALUES = [
  'base_config',
  'reported_by_pr_run',
  'diff_analysis',
  'system',
] as const;

const MAX_ATTEMPTS_PER_SIDE = 2;
const AGGREGATED_DIFF_TEST_RULE = 'diff.tests_modified';

function schemaErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'value is invalid';
}

function addSchemaIssue(ctx: z.RefinementCtx, message: string, path?: (string | number)[]): void {
  ctx.addIssue(path ? { code: 'custom', message, path } : { code: 'custom', message });
}

function parseContract<T>(schema: z.ZodType<T>, value: unknown, context: string): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    const firstIssue = result.error.issues[0];
    const issuePath =
      firstIssue && firstIssue.path.length > 0
        ? `${context}.${firstIssue.path.map(String).join('.')}`
        : context;
    throw new PrReviewValidationError(`${issuePath} ${firstIssue?.message ?? 'is invalid'}`);
  }
  return result.data;
}

const UUID_V4_SCHEMA = z.string().regex(UUID_V4_RE, 'must be a lowercase UUID v4');
const SHA1_SCHEMA = z.string().regex(SHA1_HEX_RE, 'must be a 40-character lowercase hex SHA');
const SHA256_SCHEMA = z
  .string()
  .regex(SHA256_HEX_RE, 'must be a 64-character lowercase hex SHA-256');
const TEST_ID_SCHEMA = z.string().regex(TEST_ID_RE, 'must match ^[a-z0-9-]{1,64}$');
const RULE_ID_SCHEMA = z.string().regex(RULE_ID_RE, 'must match ^[a-z0-9._-]{1,64}$');
const COMMAND_ID_SCHEMA = z.string().regex(COMMAND_ID_RE, 'must match ^[a-z0-9._-]{1,64}$');
const EXTERNAL_RUN_ID_SCHEMA = z
  .string()
  .regex(EXTERNAL_RUN_ID_RE, 'must match ^[A-Za-z0-9._-]{1,128}$');
function isValidIsoUtcTimestamp(value: string): boolean {
  const match = ISO_UTC_RE.exec(value);
  if (!match) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) {
    return false;
  }
  const leapYear = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return daysInMonth !== undefined && day <= daysInMonth;
}

const ISO_UTC_SCHEMA = z
  .string()
  .refine(isValidIsoUtcTimestamp, 'must be an ISO-8601 UTC timestamp ending in Z');

function safeTextField(options: {
  maxEscapedBytes: number;
  allowNewlines: boolean;
  minLength?: number;
  field: string;
}) {
  return z.string().superRefine((value, ctx) => {
    try {
      assertSafeText(value, options);
    } catch (error) {
      addSchemaIssue(ctx, schemaErrorMessage(error));
    }
  });
}

function safePathField(field: string, maxEscapedBytes: number = PR_REVIEW_LIMITS.maxPathBytes) {
  return z.string().superRefine((value, ctx) => {
    try {
      assertSafeRelativePath(value, field, maxEscapedBytes);
    } catch (error) {
      addSchemaIssue(ctx, schemaErrorMessage(error));
    }
  });
}

function isAggregatedRule(ruleId: string): boolean {
  return ruleId.startsWith('test.') || ruleId === AGGREGATED_DIFF_TEST_RULE;
}

function expectedAggregatedFindingId(category: string, ruleId: string): string {
  const digest = computeSha256Hex(Buffer.from(`${category}\0${ruleId}`, 'utf8'));
  return `f-${digest.slice(0, 12)}`;
}

const ChangedTestFileListSchema = z
  .array(safePathField('changedTestFiles'))
  .max(PR_REVIEW_LIMITS.maxChangedTestFiles)
  .superRefine((files, ctx) => {
    for (let i = 1; i < files.length; i += 1) {
      if (files[i] <= files[i - 1]) {
        addSchemaIssue(ctx, 'changedTestFiles must be sorted and unique', [i]);
      }
    }
  });

const ChangedTestFilesSchema = z
  .object({
    changedTestFiles: ChangedTestFileListSchema,
    changedTestFilesTotal: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    changedTestFilesTruncated: z.boolean(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.changedTestFilesTotal < value.changedTestFiles.length) {
      addSchemaIssue(ctx, 'changedTestFilesTotal must be >= changedTestFiles.length', [
        'changedTestFilesTotal',
      ]);
    }
    if (
      value.changedTestFilesTruncated !==
      value.changedTestFilesTotal > value.changedTestFiles.length
    ) {
      addSchemaIssue(
        ctx,
        'changedTestFilesTruncated must equal (changedTestFilesTotal > changedTestFiles.length)',
        ['changedTestFilesTruncated'],
      );
    }
  });

export const ArtifactRefSchema = z
  .object({
    kind: z.enum(ARTIFACT_KIND_VALUES),
    id: UUID_V4_SCHEMA,
    sha256: SHA256_SCHEMA,
    bytes: z.number().int().min(1),
  })
  .strict()
  .superRefine((ref, ctx) => {
    const limit = getArtifactByteLimit(ref.kind);
    if (ref.bytes > limit) {
      addSchemaIssue(ctx, `bytes exceeds ${limit} B cap for ${ref.kind}`, ['bytes']);
    }
  });

export type ArtifactRef = z.infer<typeof ArtifactRefSchema>;

export const EvidencePointerSchema = z
  .object({
    kind: z.enum(EVIDENCE_KIND_VALUES),
    sha: SHA1_SCHEMA,
    path: safePathField('path').nullish(),
    pathTruncated: z.boolean(),
    startLine: z.number().int().min(1).nullish(),
    endLine: z.number().int().min(1).nullish(),
    commandId: COMMAND_ID_SCHEMA.nullish(),
    exitCode: z.number().int().min(-1).max(255).nullish(),
    testId: TEST_ID_SCHEMA.nullish(),
    excerpt: safeTextField({
      maxEscapedBytes: PR_REVIEW_LIMITS.maxExcerptBytes,
      allowNewlines: true,
      field: 'excerpt',
    }).nullish(),
    excerptTruncated: z.boolean(),
  })
  .strict()
  .superRefine((evidence, ctx) => {
    if (
      (evidence.kind === 'file_line' || evidence.kind === 'diff_path') &&
      (evidence.path === null || evidence.path === undefined)
    ) {
      addSchemaIssue(ctx, `path is required for kind "${evidence.kind}"`, ['path']);
    }
    if (
      evidence.kind === 'command_exit' &&
      (evidence.commandId === null || evidence.commandId === undefined)
    ) {
      addSchemaIssue(ctx, 'commandId is required for kind "command_exit"', ['commandId']);
    }
    if (
      evidence.kind === 'test_id' &&
      (evidence.testId === null || evidence.testId === undefined)
    ) {
      addSchemaIssue(ctx, 'testId is required for kind "test_id"', ['testId']);
    }
    if (
      evidence.startLine !== null &&
      evidence.startLine !== undefined &&
      evidence.endLine !== null &&
      evidence.endLine !== undefined &&
      evidence.endLine < evidence.startLine
    ) {
      addSchemaIssue(ctx, 'endLine must be >= startLine', ['endLine']);
    }
  });

const FindingValidationInputSchema = z
  .object({
    category: z.enum(FINDING_CATEGORY_VALUES).optional(),
    findingKey: TEST_ID_SCHEMA,
    ruleId: RULE_ID_SCHEMA,
    title: safeTextField({
      minLength: 1,
      maxEscapedBytes: PR_REVIEW_LIMITS.maxTitleBytes,
      allowNewlines: false,
      field: 'title',
    }),
    titleTruncated: z.boolean(),
    message: safeTextField({
      minLength: 1,
      maxEscapedBytes: PR_REVIEW_LIMITS.maxMessageBytes,
      allowNewlines: true,
      field: 'message',
    }),
    messageTruncated: z.boolean(),
    totalCount: z.number().int().min(1),
    evidenceTruncated: z.boolean(),
    provenance: z.enum(FINDING_PROVENANCE_VALUES),
    evidence: z
      .array(EvidencePointerSchema)
      .min(PR_REVIEW_LIMITS.minEvidencePerFinding)
      .max(PR_REVIEW_LIMITS.maxEvidencePerFinding),
  })
  .strict()
  .superRefine((finding, ctx) => {
    if (finding.totalCount < finding.evidence.length) {
      addSchemaIssue(ctx, 'totalCount must be >= evidence.length', ['totalCount']);
    }
    if (finding.evidenceTruncated !== finding.totalCount > finding.evidence.length) {
      addSchemaIssue(ctx, 'evidenceTruncated must equal (totalCount > evidence.length)', [
        'evidenceTruncated',
      ]);
    }
    if (isAggregatedRule(finding.ruleId)) {
      if (!finding.category) {
        addSchemaIssue(
          ctx,
          `category is required to validate aggregated finding id for "${finding.ruleId}"`,
          ['category'],
        );
      } else {
        const expectedId = expectedAggregatedFindingId(finding.category, finding.ruleId);
        if (finding.findingKey !== expectedId) {
          addSchemaIssue(
            ctx,
            `aggregated finding id must be ${expectedId} for ${finding.category}/${finding.ruleId}`,
            ['findingKey'],
          );
        }
      }
    }
  });

export const ConfigSourceSchema = z
  .object({
    ref: z.literal('base'),
    sha: SHA1_SCHEMA,
    path: safePathField('configSource.path'),
    sha256: SHA256_SCHEMA,
  })
  .strict();

export const SummaryCountsSchema = z
  .object({
    new_failure: z.number().int().min(0).max(PR_REVIEW_LIMITS.maxComparisons),
    already_failing: z.number().int().min(0).max(PR_REVIEW_LIMITS.maxComparisons),
    fixed: z.number().int().min(0).max(PR_REVIEW_LIMITS.maxComparisons),
    unchanged_pass: z.number().int().min(0).max(PR_REVIEW_LIMITS.maxComparisons),
    added: z.number().int().min(0).max(PR_REVIEW_LIMITS.maxComparisons),
    removed: z.number().int().min(0).max(PR_REVIEW_LIMITS.maxComparisons),
    flaky: z.number().int().min(0).max(PR_REVIEW_LIMITS.maxComparisons),
    inconclusive: z.number().int().min(0).max(PR_REVIEW_LIMITS.maxComparisons),
    infrastructure_error: z.number().int().min(0).max(PR_REVIEW_LIMITS.maxComparisons),
  })
  .strict();

export const TestResultSchema = z
  .object({
    id: TEST_ID_SCHEMA,
    suite: safePathField('suite', PR_REVIEW_LIMITS.maxSuiteBytes),
    suiteTruncated: z.boolean(),
    name: safeTextField({
      minLength: 1,
      maxEscapedBytes: PR_REVIEW_LIMITS.maxNameBytes,
      allowNewlines: false,
      field: 'name',
    }),
    nameTruncated: z.boolean(),
    status: z.enum(TEST_STATUS_VALUES),
    durationMs: z.number().int().min(0).max(PR_REVIEW_LIMITS.maxAttemptDurationMs),
    failureCode: z.enum(FAILURE_CODE_VALUES).nullish(),
    summary: safeTextField({
      maxEscapedBytes: PR_REVIEW_LIMITS.maxSummaryBytes,
      allowNewlines: true,
      field: 'summary',
    }).nullish(),
    summaryTruncated: z.boolean(),
    evidence: EvidencePointerSchema.nullish(),
    provenance: z.literal('reported_by_pr_run'),
  })
  .strict();

export type TestResult = z.infer<typeof TestResultSchema>;

export const AttemptTestsSchema = z
  .object({
    schemaVersion: z.literal(PR_REVIEW_LIMITS.schemaVersion),
    attemptId: UUID_V4_SCHEMA,
    tests: z.array(TestResultSchema).max(PR_REVIEW_LIMITS.maxTestsPerAttempt),
  })
  .strict()
  .superRefine((attemptTests, ctx) => {
    const bytes = Buffer.byteLength(JSON.stringify(attemptTests), 'utf8');
    if (bytes > PR_REVIEW_LIMITS.maxAttemptTestsBytes) {
      addSchemaIssue(
        ctx,
        `AttemptTests (${bytes} B) exceeds ${PR_REVIEW_LIMITS.maxAttemptTestsBytes} B cap`,
      );
    }
  });

export type AttemptTests = z.infer<typeof AttemptTestsSchema>;

export const FindingSchema = z
  .object({
    id: TEST_ID_SCHEMA,
    category: z.enum(FINDING_CATEGORY_VALUES),
    severity: z.enum(FINDING_SEVERITY_VALUES),
    ruleId: RULE_ID_SCHEMA,
    title: safeTextField({
      minLength: 1,
      maxEscapedBytes: PR_REVIEW_LIMITS.maxTitleBytes,
      allowNewlines: false,
      field: 'title',
    }),
    titleTruncated: z.boolean(),
    message: safeTextField({
      minLength: 1,
      maxEscapedBytes: PR_REVIEW_LIMITS.maxMessageBytes,
      allowNewlines: true,
      field: 'message',
    }),
    messageTruncated: z.boolean(),
    totalCount: z.number().int().min(1),
    evidenceTruncated: z.boolean(),
    provenance: z.enum(FINDING_PROVENANCE_VALUES),
    evidence: z
      .array(EvidencePointerSchema)
      .min(PR_REVIEW_LIMITS.minEvidencePerFinding)
      .max(PR_REVIEW_LIMITS.maxEvidencePerFinding),
  })
  .strict()
  .superRefine((finding, ctx) => {
    if (isAggregatedRule(finding.ruleId)) {
      const expectedId = expectedAggregatedFindingId(finding.category, finding.ruleId);
      if (finding.id !== expectedId) {
        addSchemaIssue(
          ctx,
          `aggregated finding id must be ${expectedId} for ${finding.category}/${finding.ruleId}`,
          ['id'],
        );
      }
    }
    if (finding.totalCount < finding.evidence.length) {
      addSchemaIssue(ctx, 'totalCount must be >= evidence.length', ['totalCount']);
    }
    if (finding.evidenceTruncated !== finding.totalCount > finding.evidence.length) {
      addSchemaIssue(ctx, 'evidenceTruncated must equal (totalCount > evidence.length)', [
        'evidenceTruncated',
      ]);
    }
  });

export type Finding = z.infer<typeof FindingSchema>;

export const AttemptSummarySchema = z
  .object({
    id: UUID_V4_SCHEMA,
    target: z.enum(ATTEMPT_TARGET_VALUES),
    commitSha: SHA1_SCHEMA,
    attemptNumber: z.number().int().min(1).max(2),
    commandId: COMMAND_ID_SCHEMA,
    runner: z.enum(ATTEMPT_RUNNER_VALUES),
    status: z.enum(ATTEMPT_STATUS_VALUES),
    ignoredForReduction: z.boolean(),
    exitCode: z.number().int().min(-1).max(255).nullable(),
    durationMs: z.number().int().min(0).max(PR_REVIEW_LIMITS.maxAttemptDurationMs),
    outputBytes: z.number().int().min(0).max(PR_REVIEW_LIMITS.maxOutputBytes),
    outputTruncated: z.boolean(),
    testsLimitExceeded: z.boolean(),
    duplicateTestIds: z.boolean(),
    duplicateTestCount: z.number().int().min(0),
    testsCount: z.number().int().min(0).max(PR_REVIEW_LIMITS.maxTestsPerAttempt),
    testsRef: ArtifactRefSchema.nullable(),
    logTailRef: ArtifactRefSchema.nullable(),
    incompleteReason: z.enum(INCOMPLETE_REASON_VALUES).nullish(),
    startedAt: ISO_UTC_SCHEMA,
    finishedAt: ISO_UTC_SCHEMA,
  })
  .strict()
  .superRefine((attempt, ctx) => {
    const isIncomplete = attempt.status === 'incomplete';
    const hasReason = attempt.incompleteReason !== null && attempt.incompleteReason !== undefined;
    if (isIncomplete && !hasReason) {
      addSchemaIssue(ctx, 'incompleteReason is required when status is "incomplete"', [
        'incompleteReason',
      ]);
    }
    if (!isIncomplete && hasReason) {
      addSchemaIssue(ctx, 'incompleteReason must be null unless status is "incomplete"', [
        'incompleteReason',
      ]);
    }
    if (attempt.outputTruncated && attempt.status === 'completed') {
      addSchemaIssue(ctx, 'status must not be "completed" when outputTruncated is true', [
        'status',
      ]);
    }
    if (attempt.testsLimitExceeded && attempt.status === 'completed') {
      addSchemaIssue(ctx, 'status must not be "completed" when testsLimitExceeded is true', [
        'status',
      ]);
    }
    if (attempt.ignoredForReduction && attempt.status !== 'infra_error') {
      addSchemaIssue(ctx, 'ignoredForReduction is only allowed for infra_error', [
        'ignoredForReduction',
      ]);
    }
    if (attempt.duplicateTestIds !== attempt.duplicateTestCount > 0) {
      addSchemaIssue(ctx, 'duplicateTestIds must equal (duplicateTestCount > 0)', [
        'duplicateTestIds',
      ]);
    }
    if (attempt.testsRef !== null && attempt.testsRef.kind !== 'attempt_tests') {
      addSchemaIssue(ctx, 'testsRef.kind must be "attempt_tests"', ['testsRef', 'kind']);
    }
    if (attempt.logTailRef !== null && attempt.logTailRef.kind !== 'attempt_log_tail') {
      addSchemaIssue(ctx, 'logTailRef.kind must be "attempt_log_tail"', ['logTailRef', 'kind']);
    }
    if ((attempt.testsRef === null) !== (attempt.testsCount === 0)) {
      addSchemaIssue(ctx, 'testsRef must be present if and only if testsCount > 0', ['testsRef']);
    }
    const started = Date.parse(attempt.startedAt);
    const finished = Date.parse(attempt.finishedAt);
    if (!Number.isNaN(started) && !Number.isNaN(finished) && finished < started) {
      addSchemaIssue(ctx, 'finishedAt must not precede startedAt', ['finishedAt']);
    }
  });

export type AttemptSummary = z.infer<typeof AttemptSummarySchema>;

export const TestComparisonSchema = z
  .object({
    testId: TEST_ID_SCHEMA,
    suite: safePathField('suite', PR_REVIEW_LIMITS.maxSuiteBytes),
    suiteTruncated: z.boolean(),
    name: safeTextField({
      minLength: 1,
      maxEscapedBytes: PR_REVIEW_LIMITS.maxNameBytes,
      allowNewlines: false,
      field: 'name',
    }),
    nameTruncated: z.boolean(),
    baseState: z.enum(REDUCED_STATE_VALUES),
    headState: z.enum(REDUCED_STATE_VALUES),
    class: z.enum(COMPARISON_CLASSES),
    testFileChanged: z.enum(TEST_FILE_CHANGED_VALUES),
    provenance: z.literal('reported_by_pr_run'),
  })
  .strict();

export type TestComparison = z.infer<typeof TestComparisonSchema>;

export const ComparisonListSchema = z
  .object({
    schemaVersion: z.literal(PR_REVIEW_LIMITS.schemaVersion),
    evaluationId: UUID_V4_SCHEMA,
    comparisons: z.array(TestComparisonSchema).max(PR_REVIEW_LIMITS.maxComparisons),
  })
  .strict()
  .superRefine((list, ctx) => {
    const seenTestIds = new Set<string>();
    for (let i = 0; i < list.comparisons.length; i += 1) {
      const testId = list.comparisons[i].testId;
      if (seenTestIds.has(testId)) {
        addSchemaIssue(ctx, `duplicate testId "${testId}"`, ['comparisons', i, 'testId']);
      }
      seenTestIds.add(testId);
    }
    const bytes = Buffer.byteLength(JSON.stringify(list), 'utf8');
    if (bytes > PR_REVIEW_LIMITS.maxComparisonListBytes) {
      addSchemaIssue(
        ctx,
        `ComparisonList (${bytes} B) exceeds ${PR_REVIEW_LIMITS.maxComparisonListBytes} B cap`,
      );
    }
  });

export type ComparisonList = z.infer<typeof ComparisonListSchema>;

export const EvaluationSummarySchema = z
  .object({
    schemaVersion: z.literal(PR_REVIEW_LIMITS.schemaVersion),
    id: UUID_V4_SCHEMA,
    projectId: UUID_V4_SCHEMA,
    prNumber: z.number().int().min(1).max(PR_REVIEW_LIMITS.maxPrNumber),
    baseSha: SHA1_SCHEMA,
    headSha: SHA1_SCHEMA,
    source: z.enum(PR_REVIEW_SOURCE_VALUES),
    externalRunId: EXTERNAL_RUN_ID_SCHEMA.nullish(),
    provenance: z.literal('reported_by_pr_run'),
    configSource: ConfigSourceSchema,
    status: z.enum(EVALUATION_STATUS_VALUES),
    incompleteReason: z.enum(INCOMPLETE_REASON_VALUES).nullish(),
    unconfirmedChange: z.boolean(),
    testFilesChanged: z.boolean(),
    changedTestFiles: ChangedTestFileListSchema,
    changedTestFilesTotal: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    changedTestFilesTruncated: z.boolean(),
    baseAttempts: z.array(AttemptSummarySchema).max(MAX_ATTEMPTS_PER_SIDE),
    headAttempts: z.array(AttemptSummarySchema).max(MAX_ATTEMPTS_PER_SIDE),
    comparisonsRef: ArtifactRefSchema.nullable(),
    comparisonsCount: z.number().int().min(0).max(PR_REVIEW_LIMITS.maxComparisons),
    findings: z.array(FindingSchema).max(PR_REVIEW_LIMITS.maxFindings),
    findingsLimitExceeded: z.boolean(),
    summaryCounts: SummaryCountsSchema,
    totalDurationMs: z.number().int().min(0).max(PR_REVIEW_LIMITS.maxTotalDurationMs),
    createdAt: ISO_UTC_SCHEMA,
    completedAt: ISO_UTC_SCHEMA.nullish(),
  })
  .strict()
  .superRefine((summary, ctx) => {
    const isIncomplete = summary.status === 'incomplete';
    const hasReason = summary.incompleteReason !== null && summary.incompleteReason !== undefined;
    if (isIncomplete && !hasReason) {
      addSchemaIssue(ctx, 'incompleteReason is required when status is "incomplete"', [
        'incompleteReason',
      ]);
    }
    if (!isIncomplete && hasReason) {
      addSchemaIssue(ctx, 'incompleteReason must be null unless status is "incomplete"', [
        'incompleteReason',
      ]);
    }
    if (summary.findingsLimitExceeded && summary.status === 'completed') {
      addSchemaIssue(ctx, 'status must not be "completed" when findingsLimitExceeded is true', [
        'status',
      ]);
    }
    if (summary.changedTestFilesTotal < summary.changedTestFiles.length) {
      addSchemaIssue(ctx, 'changedTestFilesTotal must be >= changedTestFiles.length', [
        'changedTestFilesTotal',
      ]);
    }
    if (
      summary.changedTestFilesTruncated !==
      summary.changedTestFilesTotal > summary.changedTestFiles.length
    ) {
      addSchemaIssue(
        ctx,
        'changedTestFilesTruncated must equal (changedTestFilesTotal > changedTestFiles.length)',
        ['changedTestFilesTruncated'],
      );
    }
    if (
      summary.status !== 'infrastructure_error' &&
      (summary.baseAttempts.length === 0 || summary.headAttempts.length === 0)
    ) {
      addSchemaIssue(
        ctx,
        'baseAttempts and headAttempts may be empty only for infrastructure_error',
        ['baseAttempts'],
      );
    }
    for (let i = 0; i < summary.baseAttempts.length; i += 1) {
      const attempt = summary.baseAttempts[i];
      if (attempt.target !== 'base') {
        addSchemaIssue(ctx, 'baseAttempts entries must have target "base"', [
          'baseAttempts',
          i,
          'target',
        ]);
      }
      if (attempt.commitSha !== summary.baseSha) {
        addSchemaIssue(ctx, 'base attempt commitSha must match baseSha', [
          'baseAttempts',
          i,
          'commitSha',
        ]);
      }
    }
    for (let i = 0; i < summary.headAttempts.length; i += 1) {
      const attempt = summary.headAttempts[i];
      if (attempt.target !== 'head') {
        addSchemaIssue(ctx, 'headAttempts entries must have target "head"', [
          'headAttempts',
          i,
          'target',
        ]);
      }
      if (attempt.commitSha !== summary.headSha) {
        addSchemaIssue(ctx, 'head attempt commitSha must match headSha', [
          'headAttempts',
          i,
          'commitSha',
        ]);
      }
    }
    if (summary.comparisonsRef !== null && summary.comparisonsRef.kind !== 'comparison_list') {
      addSchemaIssue(ctx, 'comparisonsRef.kind must be "comparison_list"', [
        'comparisonsRef',
        'kind',
      ]);
    }
    if ((summary.comparisonsRef === null) !== (summary.comparisonsCount === 0)) {
      addSchemaIssue(ctx, 'comparisonsRef must be present if and only if comparisonsCount > 0', [
        'comparisonsRef',
      ]);
    }
    const countsTotal = COMPARISON_CLASSES.reduce(
      (total, cls) => total + summary.summaryCounts[cls],
      0,
    );
    if (countsTotal !== summary.comparisonsCount) {
      addSchemaIssue(
        ctx,
        `summaryCounts sum (${countsTotal}) must match comparisonsCount (${summary.comparisonsCount})`,
        ['summaryCounts'],
      );
    }
    const aggregatedRules = new Set<string>();
    for (let i = 0; i < summary.findings.length; i += 1) {
      const finding = summary.findings[i];
      if (isAggregatedRule(finding.ruleId)) {
        if (aggregatedRules.has(finding.ruleId)) {
          addSchemaIssue(ctx, `duplicate aggregated finding ruleId "${finding.ruleId}"`, [
            'findings',
            i,
            'ruleId',
          ]);
        }
        aggregatedRules.add(finding.ruleId);
      }
      for (let j = 0; j < finding.evidence.length; j += 1) {
        const evidence = finding.evidence[j];
        if (evidence.sha !== summary.baseSha && evidence.sha !== summary.headSha) {
          addSchemaIssue(ctx, 'evidence.sha must match baseSha or headSha', [
            'findings',
            i,
            'evidence',
            j,
            'sha',
          ]);
        }
      }
    }
    const bytes = Buffer.byteLength(JSON.stringify(summary), 'utf8');
    if (bytes > PR_REVIEW_LIMITS.maxEvaluationSummaryBytes) {
      addSchemaIssue(
        ctx,
        `EvaluationSummary (${bytes} B) exceeds ${PR_REVIEW_LIMITS.maxEvaluationSummaryBytes} B cap`,
      );
    }
  });

export type EvaluationSummary = z.infer<typeof EvaluationSummarySchema>;
