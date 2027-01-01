import { createHash } from 'node:crypto';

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
const REPO_FULL_NAME_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const TEST_ID_RE = /^[a-z0-9-]{1,64}$/;
const RULE_ID_RE = /^[a-z0-9._-]{1,64}$/;
const COMMAND_ID_RE = /^[a-z0-9._-]{1,64}$/;
const EXTERNAL_RUN_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const DRIVE_LETTER_RE = /^[A-Za-z]:/;
const URL_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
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

const TEST_STATUS_SET = new Set(['passed', 'failed', 'error', 'skipped', 'timeout', 'incomplete']);
const FAILURE_CODE_SET = new Set([
  'assertion',
  'runtime_error',
  'compile_error',
  'timeout',
  'unknown',
]);
const REDUCED_STATE_SET = new Set([
  'passed',
  'failed',
  'skipped',
  'timeout',
  'flaky',
  'run_failed',
  'incomplete',
  'infra_error',
  'absent',
]);
const COMPARISON_CLASS_SET = new Set<string>(COMPARISON_CLASSES);
const TEST_FILE_CHANGED_SET = new Set(['yes', 'no', 'unknown']);
const EVIDENCE_KIND_SET = new Set(['file_line', 'command_exit', 'test_id', 'diff_path']);

const CONFIG_SOURCE_KEYS = new Set(['ref', 'sha', 'path', 'sha256']);
const SUMMARY_COUNTS_KEYS = new Set<string>(COMPARISON_CLASSES);
const EVIDENCE_KEYS = new Set([
  'kind',
  'sha',
  'path',
  'pathTruncated',
  'startLine',
  'endLine',
  'commandId',
  'exitCode',
  'testId',
  'excerpt',
  'excerptTruncated',
]);
const ATTEMPT_TESTS_KEYS = new Set(['schemaVersion', 'attemptId', 'tests']);
const TEST_RESULT_KEYS = new Set([
  'id',
  'suite',
  'suiteTruncated',
  'name',
  'nameTruncated',
  'status',
  'durationMs',
  'failureCode',
  'summary',
  'summaryTruncated',
  'evidence',
  'provenance',
]);
const COMPARISON_LIST_KEYS = new Set(['schemaVersion', 'evaluationId', 'comparisons']);
const TEST_COMPARISON_KEYS = new Set([
  'testId',
  'suite',
  'suiteTruncated',
  'name',
  'nameTruncated',
  'baseState',
  'headState',
  'class',
  'testFileChanged',
  'provenance',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertNoUnknownKeys(
  obj: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
  context: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      throw new PrReviewValidationError(`${context} contains unknown key "${key}"`);
    }
  }
}

function assertIntegerInRange(value: unknown, min: number, max: number, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new PrReviewValidationError(`${field} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function assertBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    throw new PrReviewValidationError(`${field} must be a boolean`);
  }
  return value;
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

export function assertSafeRepoPath(value: unknown, field: string): string {
  const path = assertSafeText(value, {
    maxEscapedBytes: PR_REVIEW_LIMITS.maxPathBytes,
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

export function validateConfigSource(value: unknown): ConfigSource {
  if (!isPlainObject(value)) {
    throw new PrReviewValidationError('configSource must be an object');
  }
  assertNoUnknownKeys(value, CONFIG_SOURCE_KEYS, 'configSource');
  if (value.ref !== 'base') {
    throw new PrReviewValidationError('configSource.ref must be "base"');
  }
  const sha = assertSha1Hex(value.sha, 'configSource.sha');
  const path = assertSafeRepoPath(value.path, 'configSource.path');
  const sha256 = assertSha256Hex(value.sha256, 'configSource.sha256');
  return { ref: 'base', sha, path, sha256 };
}

export function validateSummaryCounts(value: unknown, expectedTotal?: number): SummaryCounts {
  if (!isPlainObject(value)) {
    throw new PrReviewValidationError('summaryCounts must be an object');
  }
  assertNoUnknownKeys(value, SUMMARY_COUNTS_KEYS, 'summaryCounts');
  const counts = {} as SummaryCounts;
  let sum = 0;
  for (const key of COMPARISON_CLASSES) {
    const count = assertIntegerInRange(
      value[key],
      0,
      PR_REVIEW_LIMITS.maxComparisons,
      `summaryCounts.${key}`,
    );
    counts[key] = count;
    sum += count;
  }
  if (expectedTotal !== undefined && sum !== expectedTotal) {
    throw new PrReviewValidationError(
      `summaryCounts sum (${sum}) must match comparisonsCount (${expectedTotal})`,
    );
  }
  return counts;
}

export function validateChangedTestFiles(
  files: unknown,
  total: number,
  truncated: boolean,
): string[] {
  if (!Array.isArray(files)) {
    throw new PrReviewValidationError('changedTestFiles must be an array');
  }
  if (files.length > PR_REVIEW_LIMITS.maxChangedTestFiles) {
    throw new PrReviewValidationError(
      `changedTestFiles must not exceed ${PR_REVIEW_LIMITS.maxChangedTestFiles} entries`,
    );
  }
  if (!Number.isInteger(total) || total < files.length) {
    throw new PrReviewValidationError('changedTestFilesTotal must be >= changedTestFiles.length');
  }
  if (truncated !== total > files.length) {
    throw new PrReviewValidationError(
      'changedTestFilesTruncated must equal (changedTestFilesTotal > changedTestFiles.length)',
    );
  }
  return files.map((entry, idx) => assertSafeRepoPath(entry, `changedTestFiles[${idx}]`));
}

export function validateEvidencePointer(value: unknown): EvidencePointer {
  if (!isPlainObject(value)) {
    throw new PrReviewValidationError('evidence item must be an object');
  }
  assertNoUnknownKeys(value, EVIDENCE_KEYS, 'evidence');
  if (typeof value.kind !== 'string' || !EVIDENCE_KIND_SET.has(value.kind)) {
    throw new PrReviewValidationError('evidence.kind is invalid');
  }
  const kind = value.kind as EvidencePointer['kind'];
  const sha = assertSha1Hex(value.sha, 'evidence.sha');
  const pathTruncated = assertBoolean(value.pathTruncated, 'evidence.pathTruncated');
  const excerptTruncated = assertBoolean(value.excerptTruncated, 'evidence.excerptTruncated');

  const path =
    value.path === undefined || value.path === null
      ? null
      : assertSafeRepoPath(value.path, 'evidence.path');
  const startLine =
    value.startLine === undefined || value.startLine === null
      ? null
      : assertIntegerInRange(value.startLine, 1, Number.MAX_SAFE_INTEGER, 'evidence.startLine');
  const endLine =
    value.endLine === undefined || value.endLine === null
      ? null
      : assertIntegerInRange(
          value.endLine,
          startLine ?? 1,
          Number.MAX_SAFE_INTEGER,
          'evidence.endLine',
        );
  const commandId =
    value.commandId === undefined || value.commandId === null
      ? null
      : assertCommandId(value.commandId, 'evidence.commandId');
  const exitCode =
    value.exitCode === undefined || value.exitCode === null
      ? null
      : assertIntegerInRange(value.exitCode, -1, 255, 'evidence.exitCode');
  const testId =
    value.testId === undefined || value.testId === null
      ? null
      : typeof value.testId === 'string' && TEST_ID_RE.test(value.testId)
        ? value.testId
        : (() => {
            throw new PrReviewValidationError('evidence.testId must match ^[a-z0-9-]{1,64}$');
          })();
  const excerpt =
    value.excerpt === undefined || value.excerpt === null
      ? null
      : assertSafeText(value.excerpt, {
          maxEscapedBytes: PR_REVIEW_LIMITS.maxExcerptBytes,
          allowNewlines: true,
          field: 'evidence.excerpt',
        });

  if ((kind === 'file_line' || kind === 'diff_path') && path === null) {
    throw new PrReviewValidationError(`evidence.path is required for kind "${kind}"`);
  }
  if (kind === 'command_exit' && commandId === null) {
    throw new PrReviewValidationError('evidence.commandId is required for kind "command_exit"');
  }
  if (kind === 'test_id' && testId === null) {
    throw new PrReviewValidationError('evidence.testId is required for kind "test_id"');
  }

  return {
    kind,
    sha,
    path,
    pathTruncated,
    startLine,
    endLine,
    commandId,
    exitCode,
    testId,
    excerpt,
    excerptTruncated,
  };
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

function validateTestResult(value: unknown, index: number): void {
  if (!isPlainObject(value)) {
    throw new PrReviewValidationError(`tests[${index}] must be an object`);
  }
  assertNoUnknownKeys(value, TEST_RESULT_KEYS, `tests[${index}]`);
  if (typeof value.id !== 'string' || !TEST_ID_RE.test(value.id)) {
    throw new PrReviewValidationError(`tests[${index}].id must match ^[a-z0-9-]{1,64}$`);
  }
  assertSafeText(value.suite, {
    minLength: 1,
    maxEscapedBytes: PR_REVIEW_LIMITS.maxSuiteBytes,
    allowNewlines: false,
    field: `tests[${index}].suite`,
  });
  assertBoolean(value.suiteTruncated, `tests[${index}].suiteTruncated`);
  assertSafeText(value.name, {
    minLength: 1,
    maxEscapedBytes: PR_REVIEW_LIMITS.maxNameBytes,
    allowNewlines: false,
    field: `tests[${index}].name`,
  });
  assertBoolean(value.nameTruncated, `tests[${index}].nameTruncated`);
  if (typeof value.status !== 'string' || !TEST_STATUS_SET.has(value.status)) {
    throw new PrReviewValidationError(`tests[${index}].status is invalid`);
  }
  assertIntegerInRange(
    value.durationMs,
    0,
    PR_REVIEW_LIMITS.maxAttemptDurationMs,
    `tests[${index}].durationMs`,
  );
  if (
    value.failureCode !== undefined &&
    value.failureCode !== null &&
    (typeof value.failureCode !== 'string' || !FAILURE_CODE_SET.has(value.failureCode))
  ) {
    throw new PrReviewValidationError(`tests[${index}].failureCode is invalid`);
  }
  if (value.summary !== undefined && value.summary !== null) {
    assertSafeText(value.summary, {
      maxEscapedBytes: PR_REVIEW_LIMITS.maxSummaryBytes,
      allowNewlines: true,
      field: `tests[${index}].summary`,
    });
  }
  assertBoolean(value.summaryTruncated, `tests[${index}].summaryTruncated`);
  if (value.evidence !== undefined && value.evidence !== null) {
    validateEvidencePointer(value.evidence);
  }
  if (value.provenance !== 'reported_by_pr_run') {
    throw new PrReviewValidationError(`tests[${index}].provenance must be "reported_by_pr_run"`);
  }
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
    assertNoUnknownKeys(parsed, ATTEMPT_TESTS_KEYS, 'AttemptTests');
    if (parsed.schemaVersion !== PR_REVIEW_LIMITS.schemaVersion) {
      throw new PrReviewValidationError('AttemptTests.schemaVersion must be 1');
    }
    if (typeof parsed.attemptId !== 'string' || parsed.attemptId.length === 0) {
      throw new PrReviewValidationError('AttemptTests.attemptId must be a non-empty string');
    }
    if (!Array.isArray(parsed.tests)) {
      throw new PrReviewValidationError('AttemptTests.tests must be an array');
    }
    if (parsed.tests.length > PR_REVIEW_LIMITS.maxTestsPerAttempt) {
      throw new PrReviewValidationError(
        `AttemptTests.tests exceeds ${PR_REVIEW_LIMITS.maxTestsPerAttempt} items`,
      );
    }
    for (let i = 0; i < parsed.tests.length; i += 1) {
      validateTestResult(parsed.tests[i], i);
    }
    return { sha256, bytes, attemptId: parsed.attemptId, testsCount: parsed.tests.length };
  }

  assertNoUnknownKeys(parsed, COMPARISON_LIST_KEYS, 'ComparisonList');
  if (parsed.schemaVersion !== PR_REVIEW_LIMITS.schemaVersion) {
    throw new PrReviewValidationError('ComparisonList.schemaVersion must be 1');
  }
  if (typeof parsed.evaluationId !== 'string' || parsed.evaluationId.length === 0) {
    throw new PrReviewValidationError('ComparisonList.evaluationId must be a non-empty string');
  }
  if (!Array.isArray(parsed.comparisons)) {
    throw new PrReviewValidationError('ComparisonList.comparisons must be an array');
  }
  if (parsed.comparisons.length > PR_REVIEW_LIMITS.maxComparisons) {
    throw new PrReviewValidationError(
      `ComparisonList.comparisons exceeds ${PR_REVIEW_LIMITS.maxComparisons} items`,
    );
  }

  const seenIds = new Set<string>();
  const comparisonCounts = Object.fromEntries(
    COMPARISON_CLASSES.map((cls) => [cls, 0]),
  ) as SummaryCounts;

  for (let i = 0; i < parsed.comparisons.length; i += 1) {
    const item: unknown = parsed.comparisons[i];
    if (!isPlainObject(item)) {
      throw new PrReviewValidationError(`comparisons[${i}] must be an object`);
    }
    assertNoUnknownKeys(item, TEST_COMPARISON_KEYS, `comparisons[${i}]`);
    if (typeof item.testId !== 'string' || !TEST_ID_RE.test(item.testId)) {
      throw new PrReviewValidationError(`comparisons[${i}].testId must match ^[a-z0-9-]{1,64}$`);
    }
    if (seenIds.has(item.testId)) {
      throw new PrReviewValidationError(`comparisons contains duplicate testId "${item.testId}"`);
    }
    seenIds.add(item.testId);
    assertSafeText(item.suite, {
      minLength: 1,
      maxEscapedBytes: PR_REVIEW_LIMITS.maxSuiteBytes,
      allowNewlines: false,
      field: `comparisons[${i}].suite`,
    });
    assertBoolean(item.suiteTruncated, `comparisons[${i}].suiteTruncated`);
    assertSafeText(item.name, {
      minLength: 1,
      maxEscapedBytes: PR_REVIEW_LIMITS.maxNameBytes,
      allowNewlines: false,
      field: `comparisons[${i}].name`,
    });
    assertBoolean(item.nameTruncated, `comparisons[${i}].nameTruncated`);
    if (typeof item.baseState !== 'string' || !REDUCED_STATE_SET.has(item.baseState)) {
      throw new PrReviewValidationError(`comparisons[${i}].baseState is invalid`);
    }
    if (typeof item.headState !== 'string' || !REDUCED_STATE_SET.has(item.headState)) {
      throw new PrReviewValidationError(`comparisons[${i}].headState is invalid`);
    }
    if (typeof item.class !== 'string' || !COMPARISON_CLASS_SET.has(item.class)) {
      throw new PrReviewValidationError(`comparisons[${i}].class is invalid`);
    }
    if (
      typeof item.testFileChanged !== 'string' ||
      !TEST_FILE_CHANGED_SET.has(item.testFileChanged)
    ) {
      throw new PrReviewValidationError(`comparisons[${i}].testFileChanged is invalid`);
    }
    if (item.provenance !== 'reported_by_pr_run') {
      throw new PrReviewValidationError(
        `comparisons[${i}].provenance must be "reported_by_pr_run"`,
      );
    }
    comparisonCounts[item.class as ComparisonClass] += 1;
  }

  return {
    sha256,
    bytes,
    evaluationId: parsed.evaluationId,
    comparisonsCount: parsed.comparisons.length,
    comparisonCounts,
  };
}

export interface PrReviewFindingValidationInput {
  findingKey: string;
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
  if (!TEST_ID_RE.test(input.findingKey)) {
    throw new PrReviewValidationError('findingKey must match ^[a-z0-9-]{1,64}$');
  }
  if (!RULE_ID_RE.test(input.ruleId)) {
    throw new PrReviewValidationError('ruleId must match ^[a-z0-9._-]{1,64}$');
  }
  assertSafeText(input.title, {
    minLength: 1,
    maxEscapedBytes: PR_REVIEW_LIMITS.maxTitleBytes,
    allowNewlines: false,
    field: 'title',
  });
  assertSafeText(input.message, {
    minLength: 1,
    maxEscapedBytes: PR_REVIEW_LIMITS.maxMessageBytes,
    allowNewlines: true,
    field: 'message',
  });
  if (!Array.isArray(input.evidence)) {
    throw new PrReviewValidationError('evidence must be an array');
  }
  if (
    input.evidence.length < PR_REVIEW_LIMITS.minEvidencePerFinding ||
    input.evidence.length > PR_REVIEW_LIMITS.maxEvidencePerFinding
  ) {
    throw new PrReviewValidationError('evidence must contain between 1 and 5 items');
  }
  if (!Number.isInteger(input.totalCount) || input.totalCount < input.evidence.length) {
    throw new PrReviewValidationError('totalCount must be >= evidence.length');
  }
  if (input.evidenceTruncated !== input.totalCount > input.evidence.length) {
    throw new PrReviewValidationError(
      'evidenceTruncated must equal (totalCount > evidence.length)',
    );
  }
  return input.evidence.map((item) => validateEvidencePointer(item));
}
