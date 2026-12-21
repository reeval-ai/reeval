-- A sessions database corpus entry (the first global sessions.db, recorded by hooks), in the shape
-- reeval wrote at af91f98a6: no turns, subagents, cost source or model usage. Built by hand from that
-- commit's SCHEMA_SQL. Don't regenerate it: pnpm schema:check opens it to prove databases of this shape still load.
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
  duration_ms INTEGER
);
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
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
  bundle_hash_start TEXT,
  bundle_hash_end TEXT,
  bundle_modified INTEGER NOT NULL DEFAULT 0,
  eager_tokens INTEGER NOT NULL DEFAULT 0,
  lazy_tokens_available INTEGER NOT NULL DEFAULT 0,
  lazy_tokens_read INTEGER NOT NULL DEFAULT 0,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  tool_errors INTEGER NOT NULL DEFAULT 0,
  pre_compacts INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_events_repo_type ON events (repo_root, type);
CREATE INDEX idx_events_session_seq ON events (session_id, seq);
CREATE INDEX idx_sessions_repo_started ON sessions (repo_root, started_at);
INSERT INTO "context_files" ("repo_root", "snapshot_hash", "path", "kind", "sha256", "bytes", "lines", "eager_tokens_claude", "eager_tokens_cursor", "lazy_tokens", "always_apply", "globs", "skill_name") VALUES ('/corpus/repo', 'ctx1', 'AGENTS.md', 'rules', 'f00d', 480, 12, 120, 110, 0, 1, NULL, NULL);
INSERT INTO "context_files" ("repo_root", "snapshot_hash", "path", "kind", "sha256", "bytes", "lines", "eager_tokens_claude", "eager_tokens_cursor", "lazy_tokens", "always_apply", "globs", "skill_name") VALUES ('/corpus/repo', 'ctx1', '.claude/skills/review/SKILL.md', 'skill', 'beef', 3600, 90, 0, 0, 900, NULL, '["src/**"]', 'review');
INSERT INTO "context_snapshots" ("hash", "repo_root", "git_sha", "git_branch", "eager_tokens_claude", "eager_tokens_cursor", "lazy_tokens", "file_count", "captured_at") VALUES ('ctx1', '/corpus/repo', 'abc1234', 'main', 120, 110, 900, 2, '2026-12-04T09:00:00.000Z');
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms") VALUES (1, 'hook-claude-1', '/corpus/repo', 1, 'session_start', '2026-12-04T09:00:00.000Z', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 0, NULL);
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms") VALUES (2, 'hook-claude-1', '/corpus/repo', 2, 'file_read', '2026-12-04T09:01:00.000Z', 1, 'src/app.ts', 'Read', NULL, NULL, NULL, NULL, 1, NULL, NULL, 1, 40, 300, 0, 15);
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms") VALUES (3, 'hook-claude-1', '/corpus/repo', 3, 'shell_exec', '2026-12-04T09:02:00.000Z', 1, NULL, 'Bash', 'pnpm test', 'pnpm', NULL, 1, 0, NULL, NULL, NULL, NULL, NULL, 0, 4200);
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms") VALUES (4, 'hook-claude-1', '/corpus/repo', 4, 'skill_load', '2026-12-04T09:03:00.000Z', 2, '.claude/skills/review/SKILL.md', 'Skill', NULL, NULL, NULL, NULL, 1, 'review', 'invoked', NULL, NULL, 900, 1, NULL);
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms") VALUES (5, 'hook-claude-1', '/corpus/repo', 5, 'session_end', '2026-12-04T09:20:00.000Z', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 0, NULL);
INSERT INTO "events" ("id", "session_id", "repo_root", "seq", "type", "ts", "turn", "path", "tool", "command", "program", "detail", "exit_code", "ok", "skill_name", "load_reason", "line_offset", "line_limit", "est_tokens", "is_lazy_doc", "duration_ms") VALUES (6, 'hook-cursor-1', '/corpus/repo', 1, 'file_edit', '2026-12-04T10:00:30.000Z', 1, 'src/app.ts', 'edit_file', NULL, NULL, NULL, NULL, 1, NULL, NULL, NULL, NULL, NULL, 0, NULL);
INSERT INTO "meta" ("key", "value") VALUES ('schema_version', '1');
INSERT INTO "sessions" ("session_id", "repo_root", "worktree_path", "harness", "model", "title", "started_at", "ended_at", "duration_ms", "git_sha", "git_branch", "turns", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "turn1_input_tokens", "cost_usd", "bundle_hash_start", "bundle_hash_end", "bundle_modified", "eager_tokens", "lazy_tokens_available", "lazy_tokens_read", "tool_calls", "tool_errors", "pre_compacts", "updated_at") VALUES ('hook-claude-1', '/corpus/repo', '/corpus/repo', 'claude-code', 'claude-opus-4-5', 'Fix the flaky test', '2026-12-04T09:00:00.000Z', '2026-12-04T09:20:00.000Z', 1200000, 'abc1234', 'main', 2, 42000, 3100, 180000, 9000, 21000, 1.37, 'ctx1', 'ctx1', 0, 120, 900, 300, 3, 1, 0, '2026-12-04T09:20:00.000Z');
INSERT INTO "sessions" ("session_id", "repo_root", "worktree_path", "harness", "model", "title", "started_at", "ended_at", "duration_ms", "git_sha", "git_branch", "turns", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "turn1_input_tokens", "cost_usd", "bundle_hash_start", "bundle_hash_end", "bundle_modified", "eager_tokens", "lazy_tokens_available", "lazy_tokens_read", "tool_calls", "tool_errors", "pre_compacts", "updated_at") VALUES ('hook-cursor-1', '/corpus/repo', NULL, 'cursor', NULL, NULL, '2026-12-04T10:00:00.000Z', NULL, NULL, NULL, NULL, 1, 0, 0, 0, 0, NULL, NULL, 'ctx1', NULL, 0, 110, 0, 0, 1, 0, 0, '2026-12-04T10:01:00.000Z');
