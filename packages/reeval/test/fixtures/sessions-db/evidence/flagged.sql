-- An evidence.db corpus entry (flagged turns from failing calls), written by reeval 0.35.1 at e38aa53ff.
-- Don't regenerate it: pnpm schema:check opens it to prove databases of this shape still load.
CREATE TABLE evidence (
  session_id TEXT NOT NULL,
  repo_root TEXT NOT NULL,
  turn INTEGER NOT NULL,
  reasons TEXT NOT NULL,
  transcript_path TEXT,
  entry_ref TEXT,
  prompt TEXT,
  reply TEXT,
  calls TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  ended_at TEXT NOT NULL,
  PRIMARY KEY (session_id, turn)
);
CREATE INDEX evidence_repo_ended ON evidence (repo_root, ended_at);
INSERT INTO "evidence" ("session_id", "repo_root", "turn", "reasons", "transcript_path", "entry_ref", "prompt", "reply", "calls", "bytes", "ended_at") VALUES ('qa-today-edit-loop', '/corpus/repo', 1, '["failure:check_failed","thrash"]', '/corpus/home/.claude/projects/-corpus-repo/qa-today-edit-loop.jsonl', 'line:1', 'fix the login bug', 'Done.', '[{"tool":"Bash","command":"pnpm test","error":"Exit code 1\nError: it failed","failureKind":"check_failed","entryRef":"qa-today-edit-loop-t3","agentId":null},{"tool":"Bash","command":"pnpm test","error":"Exit code 1\nError: it failed","failureKind":"check_failed","entryRef":"qa-today-edit-loop-t5","agentId":null},{"tool":"Bash","command":"pnpm test","error":"Exit code 1\nError: it failed","failureKind":"check_failed","entryRef":"qa-today-edit-loop-t7","agentId":null}]', 494, '2026-12-15T11:56:15.000Z');
INSERT INTO "evidence" ("session_id", "repo_root", "turn", "reasons", "transcript_path", "entry_ref", "prompt", "reply", "calls", "bytes", "ended_at") VALUES ('cursor-corpus', '/corpus/repo', 1, '["failure:check_failed"]', '/corpus/home/Library/Application Support/Cursor/User/globalStorage/state.vscdb', 'b1', NULL, NULL, '[{"tool":"Shell","command":"pnpm test","error":null,"failureKind":"check_failed","entryRef":"b3","agentId":null}]', 113, '2026-12-15T11:00:12.000Z');
