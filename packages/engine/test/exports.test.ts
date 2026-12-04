import { describe, expect, it } from 'vitest';

/**
 * The engine's runtime exports, pinned. A task that adds or removes an export updates this
 * list in the same commit. Type-only exports (interfaces, types) do not exist at runtime and are not listed.
 */
const EXPORTS = [
  'ACCEPT_HMAC_UNTIL', 'AGENT_OUT_OF_BUDGET', 'AGENT_TOOLS', 'AI_OFF_FIRST_RUN', 'AI_POLICY_VALUES', 'ALLOWED_INVALID', 'ALLOW_HOST', 'ALLOW_METHODS', 'ALLOW_PATH', 'ALSO_CHANGED',
  'AgentTools', 'BROWSER_CERT_NOT_TRUSTED', 'BROWSER_CERT_NOT_TRUSTED_CDP', 'BROWSER_FINGERPRINT_INVALID',
  'BROWSER_FINGERPRINT_MISMATCH', 'BROWSER_FINGERPRINT_NEEDS_WSS', 'BrowserUnavailableError', 'CANCELLED',
  'CHOICES_NOT_STEPS', 'CHOICES_PRESET', 'CIRCLE_NUDGE_TEXT', 'CLOCK_SKEW_SECONDS', 'CODE_WORKFLOW_REJECTED_TWICE',
  'CODE_WORKFLOW_SAME_CODE', 'CONDITION_NOT_MET', 'CONNECT_TIMEOUT_MS', 'CONTROL_ERRORS', 'CONTROL_FAILURE_KINDS', 'CONTROL_HEADERS',
  'CONTROL_PATHS', 'CONTROL_PROTOCOL', 'CONTROL_QUEUE_ITEM_STATUSES', 'CONTROL_QUEUE_LIMITS', 'CONTROL_QUEUE_NEXT',
  'CONTROL_QUEUE_OUTCOMES', 'CONTROL_WORKER_LIMITS', 'CompileError', 'ControlConnectError', 'ControlProtocolError',
  'DEFAULT_BUDGET_MS', 'DEFAULT_CODE_TIMEOUT_MS', 'DEFAULT_CONTROL_LEASE_MS', 'DEFAULT_LEASE_MS', 'DEFAULT_MAX_ACTIONS', 'DEFAULT_MAX_BYTES',
  'DEFAULT_MAX_TOKENS', 'DEFAULT_MIME', 'DEFAULT_RUNNER_PORT', 'DENYLIST', 'DESKTOP_CHANGES_MISMATCH',
  'DESKTOP_EVIDENCE_INVALID', 'DESKTOP_FLAGS_INCOMPLETE', 'DESKTOP_NEEDS_FIRST_VERSION', 'DESKTOP_PROOF_INVALID',
  'DESKTOP_REPAIR_AFTER_WRITE', 'DESKTOP_REPAIR_FILE_CHECK', 'DESKTOP_REPAIR_NEEDS_SIGNED',
  'DESKTOP_REPAIR_NOT_RESPONDING', 'DESKTOP_REPAIR_VERSION', 'DESKTOP_REPAIR_WITHHELD', 'DESKTOP_VERBS',
  'DESKTOP_WRITES_PRESET', 'DESKTOP_WRITE_RULES_CHANGED', 'DETECTED_PREFIX', 'DOWNLOAD_NEEDS_BROWSER_SERVER',
  'DesktopUnavailableError', 'ENVELOPE_PREFIX', 'EXPORT_DIR_TOKEN', 'EXTRACT_FIELDS_DROPPED', 'ElementCannotActError',
  'ElementNotFoundError', 'ElementNotUniqueError', 'ExpectedFileMissingError', 'FIELDS_UNSUPPORTED', 'FILE_AGENT_TOOLS',
  'FILE_CHECK_FAILED_PREFIX', 'FingerprintMismatchError', 'GROUPS_INVALID', 'GROUP_VAR_INVALID_WORDS', 'IGNORED_CODE_POINT_RANGES', 'IMPORT_EMPTY',
  'IMPORT_NEEDS_SITE_LOGIN', 'IMPORT_NOT_ADOPTABLE', 'IMPORT_PROOF_FAILED', 'IMPORT_REFUSES_WRITES',
  'IMPORT_ROWS_NEED_ID', 'IMPORT_UNSUPPORTED_TARGET', 'INVALID_PARAMS', 'InvalidPolicyError', 'KeyInputError',
  'MAC_DOMAIN', 'MAX_AGENT_ACTIONS', 'MAX_AGENT_TOKENS', 'MAX_ALLOW_PER_STEP', 'MAX_APPROVAL_DAYS', 'MAX_BLOCKED',
  'MAX_BUDGET_MS', 'MAX_CANDIDATE_KEYS', 'MAX_CAPTURE_BYTES', 'MAX_ENVELOPE_LENGTH', 'MAX_EXPECTED_FILE_BYTES',
  'MAX_FOUND', 'MAX_KEY_TEXT', 'MAX_KID', 'MAX_LITERAL_LOAD', 'MAX_LITERAL_PROPOSAL', 'MAX_RENDERED', 'MAX_ROWS',
  'MAX_RUN_BINARY_BYTES', 'MAX_SCREENSHOT_HEIGHT', 'MAX_SECONDS', 'MAX_SELECT_TOTAL', 'MAX_SELECT_VALUES',
  'MAX_STATEMENT_BYTES', 'MAX_STEP_TIMEOUT_MS', 'MAX_TEXT_BYTES', 'MAX_TRACE_BYTES', 'MAX_TRUSTED_KEYS', 'MAX_TYPED', 'METHOD_NOT_FOUND',
  'MIME', 'MIN_PROVE_MS', 'MIN_TOTP_SECRET_LENGTH', 'NO_REVIEW_DIGEST', 'NoFreeSessionError', 'NoRunError', 'OLDEST_RUNNER_VERSION', 'ONE_SESSION_NO_FILES',
  'PAGINATE_MAX', 'PAGINATE_NEXT_WAIT_MS', 'PICTURES_REFUSED_NOTE', 'PICTURE_OMITTED', 'PLAYWRIGHT_VERSION',
  'PROTOCOL_VERSION', 'PROVE_RESERVE_MS', 'PW3_WITHOUT_VERIFY', 'PolicyError', 'PolicyRefusedError', 'PrivateNetworkError', 'REF_ATTR',
  'RUNNER_0_3', 'RUNNER_CONNECT_TIMEOUT_MS', 'RUNNER_ERROR_CODES', 'RUNNER_LIMIT', 'RUNNER_PATH', 'RUNNER_ROW', 'RowHiddenRefusedError',
  'RowNotFoundError', 'RowsNotUniqueError', 'RunnerBusyError', 'RunnerClient',
  'RunnerConnectError', 'RunnerDisconnectedError', 'RunnerError', 'RunnerLimitError', 'RunnerTimeoutError', 'RunnerTokenRefusedError',
  'SECRET_FILL_VALUE', 'SECRET_ROW_VALUE', 'SESSION_WAIT_MS', 'SHOWN_PREFIXES', 'STATEMENT_DOMAIN', 'STEPS_HASH_MISMATCH', 'STEP_VERBS',
  'ScriptShapeError', 'SignInPolicyError', 'StatementError', 'StepKeyError', 'StepSigningKey', 'TOTP_CODE_REFUSED',
  'TOTP_SECRET_NOT_BASE32', 'TOTP_SECRET_TOO_SHORT', 'TRACE_TOO_LARGE', 'TraceTooLargeError', 'UNVERIFIED_COUNT_FLAG', 'USE_CASE_WORDS', 'VALUE_NOT_TAKEN',
  'WENT_IN_CIRCLES', 'WORKFLOW_CODE', 'WRITE_STEPS_INVALID', 'absoluteHttpUrl', 'adoptDraft', 'agentSystemPrompt',
  'allowableFound', 'applyChoices', 'approvalAi', 'approvalFromElsewhere', 'approvalRefused', 'binaryName', 'blockedActionAddress', 'browserPolicyRequired', 'build', 'buildProposal', 'candidatesFor',
  'candidatesOf', 'canonicalize', 'changeListMatches', 'checkDesktopTrust', 'checkDocument', 'checkFile',
  'checkRequest', 'checkTrust', 'clampBudget', 'classifyFailure', 'codeWorkflowFailed', 'compileProposal',
  'connectRunner', 'controlConnectRequest', 'controlReconnectAction', 'controlReconnectDelayMs', 'costSentence',
  'countingModel', 'createAddressGuard', 'createMasker', 'currentIdentity', 'declareWrites', 'defaultResolveHost',
  'describeCheck', 'describeDesktopStep', 'describeInterrupt', 'describeLocator', 'describeRowCond', 'describeStep', 'desktopBinding',
  'desktopProofProblem', 'desktopProposal', 'desktopSafetyFlags', 'desktopVerbOf', 'desktopWriteCandidates',
  'desktopWriteRulesChanged',  'detectImportSource', 'detectTotal', 'documentStart', 'downloadTemplateIssues', 'downloadTemplateOf',
  'driveAgentLoop', 'effectiveAi', 'effectivePolicy', 'effectiveWriteMode', 'elideOldPages', 'extractsFields', 'fileFacts',
  'filesEvidenceProblem', 'filesEvidenceText', 'fingerprintOf', 'firstPresent', 'firstUserMessage', 'flattenSteps',
  'foundTogether', 'groupValue', 'groupVarInvalid', 'hasChangePassword', 'hasChoices', 'hasSecretFill', 'hasSignature', 'hmacDeprecated', 'hmacNoLongerAccepted',
  'hostnameOf', 'imageTokenEstimate', 'importCannotProve', 'importSource', 'installInterrupts', 'isDesktopDocument',
  'isDestructive', 'isEmptySteps', 'isKeyPairSignature', 'isLoginPage', 'isPrivateAddress', 'isVisibleNow', 'itemPath', 'keptTrace', 'keyFingerprintOf', 'laneFailure',
  'laneMasker', 'latestPictureOnly', 'localLaunchArgs', 'loginBlockEnd', 'maskLog', 'maskedName', 'matchingReadPost',
  'mayBePictureRefusal', 'modelErrorText', 'modelMessageText', 'msUntilNextWindow', 'nameAndVersion',
  'needsApprovalAsWritten', 'networkSentence', 'neutralize', 'newRunState', 'noWritePolicy', 'normalizeFingerprint',
  'normalizeForDenylist', 'notHttp', 'notReplayedFlags', 'notReplayedProposal', 'oneSessionRefusal', 'openLaneRuntime', 'openSession',
  'optionalGroups', 'pageOf', 'parseAllowedRequests', 'parseControlErrorAnswer', 'parseControlWorkerMessage',
  'parseDesktopScript', 'parseKeyFingerprint', 'parseKeyId', 'parseOptionalGroups', 'parseQueueAdd', 'parseQueueAddAnswer',
  'parseQueueClaim', 'parseQueueClaimAnswer', 'parseQueueComplete', 'parseQueueDefer', 'parseQueueExtend', 'parseQueueItemAnswer',
  'parseScript',
  'parseStepPrivateKey', 'parseStepPublicKey', 'parseWriteSteps', 'partlyReplayedProposal', 'portableHash',
  'probeRunner', 'promptVars', 'proposalDigest', 'proveScript', 'queuePath', 'readPathMatches', 'readPathTooBroad', 'readPostLabel',
  'readPostsProblem', 'renderSnapshot', 'renderVars', 'repairKind', 'repairPrecondition', 'requestFrame', 'resolveGoto',
  'resolveUnique', 'responseText', 'reviewDesktopLocator', 'reviewLocator', 'rowTargetWords', 'runAgentLoop', 'runDesktopSession', 'runDesktopTask',
  'runSteps', 'runTask', 'runnerAddress', 'runnerConnected', 'runnerError', 'runnerVersionBelow', 'runnerVersionTooOld', 'sanitizeFileName', 'screenshotMasks',
  'scriptHash', 'scrubTrace', 'settle', 'shownFailure', 'shownUrl', 'signApproval', 'signDesktopSteps', 'signScript', 'signStatement',
  'signStepStatement', 'signSteps', 'snapshot', 'sniffMime', 'startHostOf', 'statedIdPattern', 'statementFor',
  'stepChanges', 'stopTrace', 'stripShownPrefix', 'substituteVars', 'toErrorCode', 'toModelMessage', 'totp',
  'totpSecretProblem', 'tryDraft', 'tryableUpTo', 'unsignedWrites', 'validateScript', 'valueNotTaken', 'verbOf', 'verifyApproval',
  'verifyRows', 'verifyScript', 'verifySignedSteps', 'verifyStatement', 'versionRevoked', 'violationMessage', 'wantTrace',
  'withoutLearning',
];

describe('engine exports', () => {
  it('index.ts exports exactly the pinned runtime names', async () => {
    expect(Object.keys(await import('../src/index.js')).sort()).toEqual(EXPORTS);
  });
  it('the pinned list is sorted and has no duplicates', () => {
    expect([...EXPORTS].sort()).toEqual(EXPORTS);
    expect(new Set(EXPORTS).size).toBe(EXPORTS.length);
  });
});
