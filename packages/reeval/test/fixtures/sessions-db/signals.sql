-- A sessions database corpus entry (with failure signals and turn reactions), written by reeval 0.35.1 at e38aa53ff.
-- Don't regenerate it: pnpm schema:check opens it to prove databases of this shape still load.
CREATE TABLE context_files (
  repo_root TEXT NOT NULL,
  snapshot_hash TEXT NOT NULL,
  path TEXT NOT NULL,
  kind TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  lines INTEGER NOT NULL,
  eager_tokens_claude INTEGER NOT NULL,
  eager_tokens_cursor INTEGER NOT NULL,
  lazy_tokens INTEGER NOT NULL,
  always_apply INTEGER,
  globs TEXT,
  skill_name TEXT,
  PRIMARY KEY (repo_root, snapshot_hash, path)
);
CREATE TABLE context_snapshots (
  hash TEXT NOT NULL,
  repo_root TEXT NOT NULL,
  git_sha TEXT,
  git_branch TEXT,
  eager_tokens_claude INTEGER NOT NULL,
  eager_tokens_cursor INTEGER NOT NULL,
  lazy_tokens INTEGER NOT NULL,
  file_count INTEGER NOT NULL,
  captured_at TEXT NOT NULL,
  PRIMARY KEY (repo_root, hash)
);
CREATE TABLE cursor_usage_ranges (start TEXT NOT NULL, end TEXT NOT NULL);
CREATE TABLE cursor_usage_rows (
  ts TEXT NOT NULL,
  kind TEXT NOT NULL,
  model TEXT NOT NULL,
  max_mode TEXT NOT NULL,
  input_tokens INTEGER NOT NULL,
  cache_write_tokens INTEGER NOT NULL,
  cache_read_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cost_usd REAL,
  cost_label TEXT
);
CREATE TABLE cursor_usage_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  repo_root TEXT NOT NULL,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  ts TEXT NOT NULL,
  turn INTEGER,
  path TEXT,
  tool TEXT,
  command TEXT,
  program TEXT,
  detail TEXT,
  exit_code INTEGER,
  ok INTEGER,
  skill_name TEXT,
  load_reason TEXT,
  line_offset INTEGER,
  line_limit INTEGER,
  est_tokens INTEGER,
  is_lazy_doc INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER,
  agent_id TEXT,
  error_sig TEXT,
  failure_kind TEXT,
  cwd TEXT,
  entry_ref TEXT
);
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE scan_sources (
  path TEXT NOT NULL,
  harness TEXT NOT NULL,
  session_id TEXT NOT NULL,
  repo_root TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  scanned_at TEXT NOT NULL,
  PRIMARY KEY (repo_root, path)
);
CREATE TABLE session_agents (
  session_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  repo_root TEXT NOT NULL,
  parent_agent_id TEXT,
  spawn_tool_use_id TEXT,
  agent_type TEXT,
  description TEXT,
  model TEXT,
  depth INTEGER NOT NULL DEFAULT 1,
  background INTEGER NOT NULL DEFAULT 0,
  finished INTEGER NOT NULL DEFAULT 0,
  started_at TEXT,
  ended_at TEXT,
  duration_ms INTEGER,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  tool_errors INTEGER NOT NULL DEFAULT 0,
  lazy_tokens_read INTEGER NOT NULL DEFAULT 0,
  -- 0 when the harness didn't report the subagent's tokens: its token columns are 0, not counts.
  tokens_reported INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (session_id, agent_id)
);
CREATE TABLE session_turns (
  session_id TEXT NOT NULL,
  repo_root TEXT NOT NULL,
  turn INTEGER NOT NULL,
  started_at TEXT,
  active_ms INTEGER,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  interrupted INTEGER,
  rejected_calls INTEGER,
  corrected INTEGER,
  corrected_rule TEXT,
  prompt_length TEXT,
  prompt_names_path INTEGER,
  prompt_links_issue INTEGER,
  entry_ref TEXT,
  PRIMARY KEY (session_id, turn)
);
CREATE TABLE sessions (
  session_id TEXT PRIMARY KEY,
  repo_root TEXT NOT NULL,
  worktree_path TEXT,
  harness TEXT NOT NULL,
  model TEXT,
  title TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  duration_ms INTEGER,
  git_sha TEXT,
  git_branch TEXT,
  turns INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  turn1_input_tokens INTEGER,
  cost_usd REAL,
  -- 'recorded' (the harness reported it); NULL with no cost. Estimates are priced when sessions
  -- are read and never stored, so a row with 'estimated' is read as having no cost.
  cost_source TEXT,
  -- JSON array of the session's tokens by model and speed, to price it when it's read.
  model_usage TEXT,
  bundle_hash_start TEXT,
  bundle_hash_end TEXT,
  bundle_modified INTEGER NOT NULL DEFAULT 0,
  eager_tokens INTEGER NOT NULL DEFAULT 0,
  lazy_tokens_available INTEGER NOT NULL DEFAULT 0,
  lazy_tokens_read INTEGER NOT NULL DEFAULT 0,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  tool_errors INTEGER NOT NULL DEFAULT 0,
  pre_compacts INTEGER NOT NULL DEFAULT 0,
  subagent_count INTEGER NOT NULL DEFAULT 0,
  subagent_usage TEXT,
  updated_at TEXT NOT NULL,
  -- The SESSION_TIME_RULES its times were measured by; NULL when an older reeval measured them.
  time_rules INTEGER,
  -- 'transcript' when read from the harness's files on disk; NULL when hooks recorded it.
  source TEXT,
  -- 'usage_export' or 'none' (see SessionUsageSource); NULL when the harness recorded them.
  usage_source TEXT
);
CREATE INDEX idx_cursor_usage_rows_ts ON cursor_usage_rows (ts);
CREATE INDEX idx_events_repo_type ON events (repo_root, type);
CREATE INDEX idx_events_session_seq ON events (session_id, seq);
CREATE INDEX idx_sessions_repo_started ON sessions (repo_root, started_at);
INSERT INTO "context_files" ("repo_root", "snapshot_hash", "path", "kind", "sha256", "bytes", "lines", "eager_tokens_claude", "eager_tokens_cursor", "lazy_tokens", "always_apply", "globs", "skill_name") VALUES ('/corpus/repo', '3ffa7b44e5162493a44ab9d80170b27af4f887a415a8d184f805afaa0fe2579c', 'AGENTS.md', 'rules', 'fcb02e38f6665e22e18ff1d7681f6ad7f5953219a49eb0891787cccff0f8d254', 45, 3, 12, 12, 0, NULL, NULL, NULL);
INSERT INTO "context_snapshots" ("hash", "repo_root", "git_sha", "git_branch", "eager_tokens_claude", "eager_tokens_cursor", "lazy_tokens", "file_count", "captured_at") VALUES ('3ffa7b44e5162493a44ab9d80170b27af4f887a415a8d184f805afaa0fe2579c', '/corpus/repo', 'be2495605cc08df7549d394c1fba108d1aa89ab2', NULL, 12, 12, 0, 1, '2026-11-25T12:00:00.000Z');
INSERT INTO "cursor_usage_ranges" ("start", "end") VALUES ('2026-11-01T00:00:00.000Z', '2026-11-30T23:59:59.999Z');
INSERT INTO "cursor_usage_rows" ("ts", "kind", "model", "max_mode", "input_tokens", "cache_write_tokens", "cache_read_tokens", "output_tokens", "cost_usd", "cost_label") VALUES ('2026-11-03T10:00:00.000Z', 'Usage-based', 'claude-sonnet-5-5-thinking', 'No', 2000, 1000, 30000, 500, 0.42, NULL);
INSERT INTO "cursor_usage_rows" ("ts", "kind", "model", "max_mode", "input_tokens", "cache_write_tokens", "cache_read_tokens", "output_tokens", "cost_usd", "cost_label") VALUES ('2026-11-03T10:05:00.000Z', 'Included', 'composer-2.5', 'No', 4000, 0, 20000, 800, NULL, 'Included');
INSERT INTO "cursor_usage_rows" ("ts", "kind", "model", "max_mode", "input_tokens", "cache_write_tokens", "cache_read_tokens", "output_tokens", "cost_usd", "cost_label") VALUES ('2026-11-04T09:00:00.000Z', 'Usage-based', 'gpt-5', 'Yes', 1500, 200, 0, 300, 0.08, NULL);
INSERT INTO "cursor_usage_rows" ("ts", "kind", "model", "max_mode", "input_tokens", "cache_write_tokens", "cache_read_tokens", "output_tokens", "cost_usd", "cost_label") VALUES ('2026-11-05T12:00:00.000Z', 'Free', 'gemini-3-flash', 'No', 100, 0, 0, 50, NULL, 'Free');
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms", "agent_id", "error_sig", "failure_kind", "cwd", "entry_ref") VALUES (1, 'qa-20d-unpriced', '/corpus/repo', 0, 'session_start', '2026-11-25T12:00:00.000Z', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms", "agent_id", "error_sig", "failure_kind", "cwd", "entry_ref") VALUES (2, 'qa-20d-unpriced', '/corpus/repo', 1, 'turn_start', '2026-11-25T12:00:00.000Z', 1, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms", "agent_id", "error_sig", "failure_kind", "cwd", "entry_ref") VALUES (3, 'qa-20d-unpriced', '/corpus/repo', 2, 'file_edit', '2026-11-25T12:00:02.000Z', 1, 'src/utils.ts', 'Edit', NULL, NULL, NULL, NULL, 1, NULL, NULL, NULL, NULL, NULL, 0, 3000, NULL, NULL, NULL, NULL, 'qa-20d-unpriced-t1');
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms", "agent_id", "error_sig", "failure_kind", "cwd", "entry_ref") VALUES (4, 'qa-3d-wide-title', '/corpus/repo', 0, 'session_start', '2026-12-12T12:00:00.000Z', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms", "agent_id", "error_sig", "failure_kind", "cwd", "entry_ref") VALUES (5, 'qa-3d-wide-title', '/corpus/repo', 1, 'turn_start', '2026-12-12T12:00:00.000Z', 1, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms", "agent_id", "error_sig", "failure_kind", "cwd", "entry_ref") VALUES (6, 'qa-3d-wide-title', '/corpus/repo', 2, 'shell_exec', '2026-12-12T12:00:02.000Z', 1, NULL, 'Bash', 'gh pr view 12 --repo acme/thing', 'gh', NULL, 1, 0, NULL, NULL, NULL, NULL, NULL, 0, 3000, NULL, 'GraphQL: Could not resolve to a <value>', 'other', '.', 'qa-3d-wide-title-t1');
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms", "agent_id", "error_sig", "failure_kind", "cwd", "entry_ref") VALUES (7, 'qa-3d-wide-title', '/corpus/repo', 3, 'file_edit', '2026-12-12T12:00:06.000Z', 1, 'src/a.ts', 'Edit', NULL, NULL, NULL, NULL, 1, NULL, NULL, NULL, NULL, NULL, 0, 3000, NULL, NULL, NULL, NULL, 'qa-3d-wide-title-t2');
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms", "agent_id", "error_sig", "failure_kind", "cwd", "entry_ref") VALUES (8, 'qa-3d-wide-title', '/corpus/repo', 4, 'shell_exec', '2026-12-12T12:00:10.000Z', 1, NULL, 'Bash', 'pnpm test', 'pnpm test', NULL, NULL, 1, NULL, NULL, NULL, NULL, NULL, 0, 3000, NULL, NULL, NULL, '.', 'qa-3d-wide-title-t3');
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms", "agent_id", "error_sig", "failure_kind", "cwd", "entry_ref") VALUES (9, 'qa-3d-wide-title', '/corpus/repo', 5, 'turn_start', '2026-12-12T12:00:45.000Z', 2, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms", "agent_id", "error_sig", "failure_kind", "cwd", "entry_ref") VALUES (10, 'qa-3d-wide-title', '/corpus/repo', 6, 'shell_exec', '2026-12-12T12:00:47.000Z', 2, NULL, 'Bash', 'gh run view 99 --log', 'gh', NULL, NULL, 1, NULL, NULL, NULL, NULL, NULL, 0, 3000, NULL, NULL, NULL, '.', 'qa-3d-wide-title-t4');
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms", "agent_id", "error_sig", "failure_kind", "cwd", "entry_ref") VALUES (11, 'qa-45d-idle-gap', '/corpus/repo', 0, 'session_start', '2026-10-31T12:00:00.000Z', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms", "agent_id", "error_sig", "failure_kind", "cwd", "entry_ref") VALUES (12, 'qa-45d-idle-gap', '/corpus/repo', 1, 'turn_start', '2026-10-31T12:00:00.000Z', 1, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms", "agent_id", "error_sig", "failure_kind", "cwd", "entry_ref") VALUES (13, 'qa-45d-idle-gap', '/corpus/repo', 2, 'shell_exec', '2026-10-31T12:00:02.000Z', 1, NULL, 'Bash', 'pnpm migrate', 'pnpm migrate', NULL, NULL, 1, NULL, NULL, NULL, NULL, NULL, 0, 200000, NULL, NULL, NULL, '.', 'qa-45d-idle-gap-t1');
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms", "agent_id", "error_sig", "failure_kind", "cwd", "entry_ref") VALUES (14, 'qa-45d-idle-gap', '/corpus/repo', 3, 'shell_exec', '2026-10-31T21:03:23.000Z', 1, NULL, 'Bash', 'pnpm migrate --verify', 'pnpm migrate', NULL, NULL, 1, NULL, NULL, NULL, NULL, NULL, 0, 30000, NULL, NULL, NULL, '.', 'qa-45d-idle-gap-t2');
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms", "agent_id", "error_sig", "failure_kind", "cwd", "entry_ref") VALUES (15, 'qa-today-edit-loop', '/corpus/repo', 0, 'session_start', '2026-12-15T11:55:00.000Z', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms", "agent_id", "error_sig", "failure_kind", "cwd", "entry_ref") VALUES (16, 'qa-today-edit-loop', '/corpus/repo', 1, 'turn_start', '2026-12-15T11:55:00.000Z', 1, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms", "agent_id", "error_sig", "failure_kind", "cwd", "entry_ref") VALUES (17, 'qa-today-edit-loop', '/corpus/repo', 2, 'file_read', '2026-12-15T11:55:02.000Z', 1, 'src/login.ts', 'Read', NULL, NULL, NULL, NULL, 1, NULL, 'tool_read', NULL, NULL, NULL, 0, 3000, NULL, NULL, NULL, NULL, 'qa-today-edit-loop-t1');
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms", "agent_id", "error_sig", "failure_kind", "cwd", "entry_ref") VALUES (18, 'qa-today-edit-loop', '/corpus/repo', 3, 'file_edit', '2026-12-15T11:55:06.000Z', 1, 'src/login.ts', 'Edit', NULL, NULL, NULL, NULL, 1, NULL, NULL, NULL, NULL, NULL, 0, 3000, NULL, NULL, NULL, NULL, 'qa-today-edit-loop-t2');
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms", "agent_id", "error_sig", "failure_kind", "cwd", "entry_ref") VALUES (19, 'qa-today-edit-loop', '/corpus/repo', 4, 'shell_exec', '2026-12-15T11:55:10.000Z', 1, NULL, 'Bash', 'pnpm test', 'pnpm test', NULL, 1, 0, NULL, NULL, NULL, NULL, NULL, 0, 3000, NULL, 'Error: it failed', 'check_failed', '.', 'qa-today-edit-loop-t3');
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms", "agent_id", "error_sig", "failure_kind", "cwd", "entry_ref") VALUES (20, 'qa-today-edit-loop', '/corpus/repo', 5, 'file_edit', '2026-12-15T11:55:14.000Z', 1, 'src/login.ts', 'Edit', NULL, NULL, NULL, NULL, 1, NULL, NULL, NULL, NULL, NULL, 0, 3000, NULL, NULL, NULL, NULL, 'qa-today-edit-loop-t4');
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms", "agent_id", "error_sig", "failure_kind", "cwd", "entry_ref") VALUES (21, 'qa-today-edit-loop', '/corpus/repo', 6, 'shell_exec', '2026-12-15T11:55:18.000Z', 1, NULL, 'Bash', 'pnpm test', 'pnpm test', NULL, 1, 0, NULL, NULL, NULL, NULL, NULL, 0, 3000, NULL, 'Error: it failed', 'check_failed', '.', 'qa-today-edit-loop-t5');
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms", "agent_id", "error_sig", "failure_kind", "cwd", "entry_ref") VALUES (22, 'qa-today-edit-loop', '/corpus/repo', 7, 'file_edit', '2026-12-15T11:55:22.000Z', 1, 'src/login.ts', 'Edit', NULL, NULL, NULL, NULL, 1, NULL, NULL, NULL, NULL, NULL, 0, 3000, NULL, NULL, NULL, NULL, 'qa-today-edit-loop-t6');
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms", "agent_id", "error_sig", "failure_kind", "cwd", "entry_ref") VALUES (23, 'qa-today-edit-loop', '/corpus/repo', 8, 'shell_exec', '2026-12-15T11:55:26.000Z', 1, NULL, 'Bash', 'pnpm test', 'pnpm test', NULL, 1, 0, NULL, NULL, NULL, NULL, NULL, 0, 3000, NULL, 'Error: it failed', 'check_failed', '.', 'qa-today-edit-loop-t7');
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms", "agent_id", "error_sig", "failure_kind", "cwd", "entry_ref") VALUES (24, 'qa-today-edit-loop', '/corpus/repo', 9, 'file_edit', '2026-12-15T11:55:30.000Z', 1, 'src/login.ts', 'Edit', NULL, NULL, NULL, NULL, 1, NULL, NULL, NULL, NULL, NULL, 0, 3000, NULL, NULL, NULL, NULL, 'qa-today-edit-loop-t8');
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms", "agent_id", "error_sig", "failure_kind", "cwd", "entry_ref") VALUES (25, 'qa-today-edit-loop', '/corpus/repo', 10, 'shell_exec', '2026-12-15T11:55:34.000Z', 1, NULL, 'Bash', 'pnpm test', 'pnpm test', NULL, NULL, 1, NULL, NULL, NULL, NULL, NULL, 0, 3000, NULL, NULL, NULL, '.', 'qa-today-edit-loop-t9');
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms", "agent_id", "error_sig", "failure_kind", "cwd", "entry_ref") VALUES (26, 'qa-today-edit-loop', '/corpus/repo', 11, 'turn_start', '2026-12-15T11:56:09.000Z', 2, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms", "agent_id", "error_sig", "failure_kind", "cwd", "entry_ref") VALUES (27, 'qa-today-edit-loop', '/corpus/repo', 12, 'shell_exec', '2026-12-15T11:56:11.000Z', 2, NULL, 'Bash', 'gh pr view 12 --repo acme/thing', 'gh', NULL, 1, 0, NULL, NULL, NULL, NULL, NULL, 0, 3000, NULL, 'GraphQL: Could not resolve to a <value>', 'other', '.', 'qa-today-edit-loop-t10');
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms", "agent_id", "error_sig", "failure_kind", "cwd", "entry_ref") VALUES (28, 'cursor-corpus', '/corpus/repo', 0, 'session_start', '2026-12-15T11:00:00.000Z', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms", "agent_id", "error_sig", "failure_kind", "cwd", "entry_ref") VALUES (29, 'cursor-corpus', '/corpus/repo', 1, 'turn_start', '2026-12-15T11:00:00.000Z', 1, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms", "agent_id", "error_sig", "failure_kind", "cwd", "entry_ref") VALUES (30, 'cursor-corpus', '/corpus/repo', 2, 'file_read', '2026-12-15T11:00:02.000Z', 1, 'src/app.ts', 'Read', NULL, NULL, NULL, NULL, 1, NULL, 'tool_read', 1, 20, NULL, 0, 2000, NULL, NULL, NULL, NULL, 'b2');
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms", "agent_id", "error_sig", "failure_kind", "cwd", "entry_ref") VALUES (31, 'cursor-corpus', '/corpus/repo', 3, 'shell_exec', '2026-12-15T11:00:05.000Z', 1, NULL, 'Shell', 'pnpm test', 'pnpm test', NULL, 1, 0, NULL, NULL, NULL, NULL, NULL, 0, 4000, NULL, NULL, 'check_failed', '.', 'b3');
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms", "agent_id", "error_sig", "failure_kind", "cwd", "entry_ref") VALUES (32, 'cursor-corpus', '/corpus/repo', 4, 'tool_call', '2026-12-15T11:00:10.000Z', 1, NULL, 'Task', NULL, NULL, 'explore: Explore tests', NULL, 1, NULL, NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, NULL, 'b4');
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms", "agent_id", "error_sig", "failure_kind", "cwd", "entry_ref") VALUES (33, 'cursor-corpus', '/corpus/repo', 5, 'tool_call', '2026-12-15T11:00:12.000Z', 1, NULL, 'Grep', NULL, NULL, '"describe" test', NULL, 1, NULL, NULL, NULL, NULL, NULL, 0, NULL, 'cursor-corpus-sub', NULL, NULL, NULL, 's2');
INSERT INTO "meta" ("key", "value") VALUES ('schema_version', '1');
INSERT INTO "scan_sources" ("path", "harness", "session_id", "repo_root", "fingerprint", "scanned_at") VALUES ('/corpus/home/.claude/projects/-corpus-repo/qa-20d-unpriced.jsonl', 'claude-code', 'qa-20d-unpriced', '/corpus/repo', 'r5|eflagged|1550:1797328119037', '2026-12-15T09:48:39.085Z');
INSERT INTO "scan_sources" ("path", "harness", "session_id", "repo_root", "fingerprint", "scanned_at") VALUES ('/corpus/home/.claude/projects/-corpus-repo/qa-3d-wide-title.jsonl', 'claude-code', 'qa-3d-wide-title', '/corpus/repo', 'r5|eflagged|4747:1797328119037', '2026-12-15T09:48:39.104Z');
INSERT INTO "scan_sources" ("path", "harness", "session_id", "repo_root", "fingerprint", "scanned_at") VALUES ('/corpus/home/.claude/projects/-corpus-repo/qa-45d-idle-gap.jsonl', 'claude-code', 'qa-45d-idle-gap', '/corpus/repo', 'r5|eflagged|2238:1797328119037', '2026-12-15T09:48:39.119Z');
INSERT INTO "scan_sources" ("path", "harness", "session_id", "repo_root", "fingerprint", "scanned_at") VALUES ('/corpus/home/.claude/projects/-corpus-repo/qa-today-edit-loop.jsonl', 'claude-code', 'qa-today-edit-loop', '/corpus/repo', 'r5|eflagged|10197:1797328119037', '2026-12-15T09:48:39.139Z');
INSERT INTO "scan_sources" ("path", "harness", "session_id", "repo_root", "fingerprint", "scanned_at") VALUES ('cursor:cursor-corpus', 'cursor', 'cursor-corpus', '/corpus/repo', 'r5|eflagged|1797332460000|1797332420000|0:ztntfp', '2026-12-15T09:48:39.158Z');
INSERT INTO "session_agents" ("session_id", "agent_id", "repo_root", "parent_agent_id", "spawn_tool_use_id", "agent_type", "description", "model", "depth", "background", "finished", "started_at", "ended_at", "duration_ms", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "tool_calls", "tool_errors", "lazy_tokens_read", "tokens_reported") VALUES ('cursor-corpus', 'cursor-corpus-sub', '/corpus/repo', NULL, 'call-task', 'explore', 'Explore tests', NULL, 1, 0, 1, '2026-12-15T11:00:11.000Z', '2026-12-15T11:00:12.000Z', 1000, 0, 0, 0, 0, 1, 0, 0, 0);
INSERT INTO "session_turns" ("session_id", "repo_root", "turn", "started_at", "active_ms", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "interrupted", "rejected_calls", "corrected", "corrected_rule", "prompt_length", "prompt_names_path", "prompt_links_issue", "entry_ref") VALUES ('qa-20d-unpriced', '/corpus/repo', 1, '2026-11-25T12:00:00.000Z', 6000, 2000, 400, 10000, 0, 0, 0, NULL, NULL, 'xs', 0, 0, 'line:1');
INSERT INTO "session_turns" ("session_id", "repo_root", "turn", "started_at", "active_ms", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "interrupted", "rejected_calls", "corrected", "corrected_rule", "prompt_length", "prompt_names_path", "prompt_links_issue", "entry_ref") VALUES ('qa-3d-wide-title', '/corpus/repo', 1, '2026-12-12T12:00:00.000Z', 14000, 4000, 800, 20000, 0, 0, 0, 0, NULL, 's', 0, 0, 'line:1');
INSERT INTO "session_turns" ("session_id", "repo_root", "turn", "started_at", "active_ms", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "interrupted", "rejected_calls", "corrected", "corrected_rule", "prompt_length", "prompt_names_path", "prompt_links_issue", "entry_ref") VALUES ('qa-3d-wide-title', '/corpus/repo', 2, '2026-12-12T12:00:45.000Z', 6000, 2000, 400, 10000, 0, 0, 0, NULL, NULL, 'xs', 0, 0, 'line:9');
INSERT INTO "session_turns" ("session_id", "repo_root", "turn", "started_at", "active_ms", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "interrupted", "rejected_calls", "corrected", "corrected_rule", "prompt_length", "prompt_names_path", "prompt_links_issue", "entry_ref") VALUES ('qa-45d-idle-gap', '/corpus/repo', 1, '2026-10-31T12:00:00.000Z', 233000, 3000, 600, 15000, 0, 0, 0, NULL, NULL, 'xs', 0, 0, 'line:1');
INSERT INTO "session_turns" ("session_id", "repo_root", "turn", "started_at", "active_ms", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "interrupted", "rejected_calls", "corrected", "corrected_rule", "prompt_length", "prompt_names_path", "prompt_links_issue", "entry_ref") VALUES ('qa-today-edit-loop', '/corpus/repo', 1, '2026-12-15T11:55:00.000Z', 38000, 10000, 2000, 50000, 0, 0, 0, 0, NULL, 'xs', 0, 0, 'line:1');
INSERT INTO "session_turns" ("session_id", "repo_root", "turn", "started_at", "active_ms", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "interrupted", "rejected_calls", "corrected", "corrected_rule", "prompt_length", "prompt_names_path", "prompt_links_issue", "entry_ref") VALUES ('qa-today-edit-loop', '/corpus/repo', 2, '2026-12-15T11:56:09.000Z', 6000, 2000, 400, 10000, 0, 0, 0, NULL, NULL, 'xs', 0, 0, 'line:21');
INSERT INTO "session_turns" ("session_id", "repo_root", "turn", "started_at", "active_ms", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "interrupted", "rejected_calls", "corrected", "corrected_rule", "prompt_length", "prompt_names_path", "prompt_links_issue", "entry_ref") VALUES ('cursor-corpus', '/corpus/repo', 1, '2026-12-15T11:00:00.000Z', 10000, 0, 0, 0, 0, 0, 0, NULL, NULL, NULL, NULL, NULL, 'b1');
INSERT INTO "sessions" ("session_id", "repo_root", "worktree_path", "harness", "model", "title", "started_at", "ended_at", "duration_ms", "git_sha", "git_branch", "turns", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "turn1_input_tokens", "cost_usd", "cost_source", "model_usage", "bundle_hash_start", "bundle_hash_end", "bundle_modified", "eager_tokens", "lazy_tokens_available", "lazy_tokens_read", "tool_calls", "tool_errors", "pre_compacts", "subagent_count", "subagent_usage", "updated_at", "time_rules", "source", "usage_source") VALUES ('qa-20d-unpriced', '/corpus/repo', '/corpus/repo', 'claude-code', 'acme-unknown-model-1', 'refactor utils', '2026-11-25T12:00:00.000Z', '2026-11-25T12:00:06.000Z', 6000, 'be2495605cc08df7549d394c1fba108d1aa89ab2', NULL, 1, 2000, 400, 10000, 0, 6000, NULL, NULL, '[{"model":"acme-unknown-model-1","fast":false,"input":2000,"output":400,"cacheRead":10000,"cacheWrite":0,"cacheWrite1h":0}]', '3ffa7b44e5162493a44ab9d80170b27af4f887a415a8d184f805afaa0fe2579c', '3ffa7b44e5162493a44ab9d80170b27af4f887a415a8d184f805afaa0fe2579c', 0, 12, 0, 0, 1, 0, 0, 0, NULL, '2026-11-25T12:00:06.000Z', 1, 'transcript', NULL);
INSERT INTO "sessions" ("session_id", "repo_root", "worktree_path", "harness", "model", "title", "started_at", "ended_at", "duration_ms", "git_sha", "git_branch", "turns", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "turn1_input_tokens", "cost_usd", "cost_source", "model_usage", "bundle_hash_start", "bundle_hash_end", "bundle_modified", "eager_tokens", "lazy_tokens_available", "lazy_tokens_read", "tool_calls", "tool_errors", "pre_compacts", "subagent_count", "subagent_usage", "updated_at", "time_rules", "source", "usage_source") VALUES ('qa-3d-wide-title', '/corpus/repo', '/corpus/repo', 'claude-code', 'claude-opus-5-5', '修复登录页面的错误 🚀 and 👨‍👩‍👧 family emoji in the title', '2026-12-12T12:00:00.000Z', '2026-12-12T12:00:51.000Z', 20000, 'be2495605cc08df7549d394c1fba108d1aa89ab2', NULL, 2, 6000, 1200, 30000, 0, 6000, NULL, NULL, '[{"model":"claude-opus-5-5","fast":false,"input":6000,"output":1200,"cacheRead":30000,"cacheWrite":0,"cacheWrite1h":0}]', '3ffa7b44e5162493a44ab9d80170b27af4f887a415a8d184f805afaa0fe2579c', '3ffa7b44e5162493a44ab9d80170b27af4f887a415a8d184f805afaa0fe2579c', 0, 12, 0, 0, 4, 1, 0, 0, NULL, '2026-12-12T12:00:51.000Z', 1, 'transcript', NULL);
INSERT INTO "sessions" ("session_id", "repo_root", "worktree_path", "harness", "model", "title", "started_at", "ended_at", "duration_ms", "git_sha", "git_branch", "turns", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "turn1_input_tokens", "cost_usd", "cost_source", "model_usage", "bundle_hash_start", "bundle_hash_end", "bundle_modified", "eager_tokens", "lazy_tokens_available", "lazy_tokens_read", "tool_calls", "tool_errors", "pre_compacts", "subagent_count", "subagent_usage", "updated_at", "time_rules", "source", "usage_source") VALUES ('qa-45d-idle-gap', '/corpus/repo', '/corpus/repo', 'claude-code', 'claude-opus-5-5', 'run the slow migration', '2026-10-31T12:00:00.000Z', '2026-10-31T21:03:54.000Z', 233000, 'be2495605cc08df7549d394c1fba108d1aa89ab2', NULL, 1, 3000, 600, 15000, 0, 6000, NULL, NULL, '[{"model":"claude-opus-5-5","fast":false,"input":3000,"output":600,"cacheRead":15000,"cacheWrite":0,"cacheWrite1h":0}]', '3ffa7b44e5162493a44ab9d80170b27af4f887a415a8d184f805afaa0fe2579c', '3ffa7b44e5162493a44ab9d80170b27af4f887a415a8d184f805afaa0fe2579c', 0, 12, 0, 0, 2, 0, 0, 0, NULL, '2026-10-31T21:03:54.000Z', 1, 'transcript', NULL);
INSERT INTO "sessions" ("session_id", "repo_root", "worktree_path", "harness", "model", "title", "started_at", "ended_at", "duration_ms", "git_sha", "git_branch", "turns", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "turn1_input_tokens", "cost_usd", "cost_source", "model_usage", "bundle_hash_start", "bundle_hash_end", "bundle_modified", "eager_tokens", "lazy_tokens_available", "lazy_tokens_read", "tool_calls", "tool_errors", "pre_compacts", "subagent_count", "subagent_usage", "updated_at", "time_rules", "source", "usage_source") VALUES ('qa-today-edit-loop', '/corpus/repo', '/corpus/repo', 'claude-code', 'claude-opus-5-5', 'fix the login bug', '2026-12-15T11:55:00.000Z', '2026-12-15T11:56:15.000Z', 44000, 'be2495605cc08df7549d394c1fba108d1aa89ab2', NULL, 2, 12000, 2400, 60000, 0, 6000, 1.25, 'recorded', '[{"model":"claude-opus-5-5","fast":false,"input":12000,"output":2400,"cacheRead":60000,"cacheWrite":0,"cacheWrite1h":0}]', '3ffa7b44e5162493a44ab9d80170b27af4f887a415a8d184f805afaa0fe2579c', '3ffa7b44e5162493a44ab9d80170b27af4f887a415a8d184f805afaa0fe2579c', 0, 12, 0, 0, 10, 4, 0, 0, NULL, '2026-12-15T11:56:15.000Z', 1, 'transcript', NULL);
INSERT INTO "sessions" ("session_id", "repo_root", "worktree_path", "harness", "model", "title", "started_at", "ended_at", "duration_ms", "git_sha", "git_branch", "turns", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "turn1_input_tokens", "cost_usd", "cost_source", "model_usage", "bundle_hash_start", "bundle_hash_end", "bundle_modified", "eager_tokens", "lazy_tokens_available", "lazy_tokens_read", "tool_calls", "tool_errors", "pre_compacts", "subagent_count", "subagent_usage", "updated_at", "time_rules", "source", "usage_source") VALUES ('cursor-corpus', '/corpus/repo', '/corpus/repo', 'cursor', 'claude-opus-5-5', 'Fix the build', '2026-12-15T11:00:00.000Z', '2026-12-15T11:00:12.000Z', 10000, 'be2495605cc08df7549d394c1fba108d1aa89ab2', 'main', 1, 0, 0, 0, 0, NULL, NULL, NULL, NULL, '3ffa7b44e5162493a44ab9d80170b27af4f887a415a8d184f805afaa0fe2579c', '3ffa7b44e5162493a44ab9d80170b27af4f887a415a8d184f805afaa0fe2579c', 0, 12, 0, 0, 4, 1, 0, 1, 'unknown', '2026-12-15T11:00:12.000Z', 1, 'transcript', 'none');
