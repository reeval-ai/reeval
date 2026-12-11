// `reeval/sessions`: `defineSessionSpec`, what a repository expects of its recorded coding
// sessions, for an `evals/**/*.session.ts` file, and helpers for its checks. The checks' own
// matchers are `reeval/graders/match`'s.
export {
  defineSessionSpec,
  ranAfterLastEdit,
  type SessionCheck,
  type SessionCheckContext,
  type SessionCheckKind,
  type SessionInfo,
  type SessionSpec,
  type SessionSpecInput,
  type SessionSpecSlice,
  type SessionSpecThresholds,
  script,
} from './sessions/define.ts'
