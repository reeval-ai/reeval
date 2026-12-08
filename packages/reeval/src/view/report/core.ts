// The report's zod-free surface: `reeval/view` re-exports this, and `reeval/view/report` adds the
// schema (`./schema.ts`, the one module here that imports zod).

export {
  allTrialsCrashedNote,
  type CellDiagnosticInput,
  cellDiagnosticNotes,
  DEFAULT_PASS_ESTIMATOR,
  DEFAULT_PASS_K,
  partialCrashNote,
  SINGLE_VALID_TRIAL_NOTE,
  unbiasedPassKWarning,
} from '../../stats.ts'
export { buildRunReport, type ReportLinks, type RunReportOptions } from './build.ts'
export {
  countFigure,
  countOf,
  diffLinesText,
  durationFigure,
  figure,
  gateColumnHeader,
  judgeScoreText,
  medianWithDelta,
  pctDelta,
  ptsDelta,
  ptsInterval,
  rateOf,
  scorePercent,
  shareFigure,
  spreadOf,
  tokensFigure,
  tokensText,
  usdFigure,
} from './format.ts'
export {
  idOf,
  selectedEvals,
  type TrialIdMap,
  trialAnchor,
  trialAnchorId,
  trialIds,
} from './ids.ts'
export {
  COMPARE_STATUS_LABEL,
  compareStatusLabel,
  contrastMeasureLabel,
  DISCOVERY_SOURCE_LABEL,
  discoverySourceLabel,
  MEASURE_LABEL,
  measurePhrase,
  PASS_RATE_OUTCOME_LABEL,
  type PassRateOutcome,
  passRateOutcomeFromMatchers,
  VERDICT_LABEL,
  verdictLabel,
} from './labels.ts'
export {
  captureHref,
  evalAnchorHref,
  gfmAnchor,
  questionHref,
  recordHref,
  trialHref,
  trialRef,
  withBase,
  worktreePatchLink,
} from './links.ts'
export { REPORT_POLICY, type ReportPolicy } from './policy.ts'
export { provenanceState, stateRows, warnings } from './provenance.ts'
export {
  type EvalDetail,
  type EvalSummary,
  joinRunReport,
  REPORT_VERSION,
  type RunReportIndex,
  type SplitRunReport,
  splitRunReport,
} from './split.ts'
export type * from './types.ts'
