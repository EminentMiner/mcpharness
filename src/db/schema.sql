PRAGMA busy_timeout = 5000;
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA recursive_triggers = ON;
PRAGMA temp_store = MEMORY;
PRAGMA trusted_schema = OFF;

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_name TEXT NOT NULL,
  redirect_uris_json TEXT NOT NULL,
  auth_method TEXT NOT NULL CHECK (auth_method IN ('none','client_secret_post','client_secret_basic')),
  secret_hash TEXT,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS oauth_auth_tx (
  tx_id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id),
  redirect_uri TEXT NOT NULL,
  state TEXT,
  scope TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  code_challenge_method TEXT NOT NULL DEFAULT 'S256',
  status TEXT NOT NULL CHECK (status IN ('pending','completed','denied','expired')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS oauth_families (
  family_id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id),
  subject TEXT NOT NULL,
  scope TEXT NOT NULL,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash TEXT PRIMARY KEY,
  tx_id TEXT NOT NULL REFERENCES oauth_auth_tx(tx_id),
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id),
  family_id TEXT NOT NULL REFERENCES oauth_families(family_id),
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  scope TEXT NOT NULL,
  used_at INTEGER,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  token_type TEXT NOT NULL CHECK (token_type IN ('access','refresh')),
  family_id TEXT NOT NULL REFERENCES oauth_families(family_id),
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id),
  scope TEXT NOT NULL,
  parent_hash TEXT,
  revoked_at INTEGER,
  used_at INTEGER,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS auth_guard (
  guard_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('tx','ip')),
  failures INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS mcp_sessions (
  session_id TEXT PRIMARY KEY,
  family_id TEXT NOT NULL REFERENCES oauth_families(family_id),
  protocol_version TEXT NOT NULL,
  cwd TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  closed_at INTEGER
) STRICT;

CREATE TABLE IF NOT EXISTS mcp_streams (
  stream_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES mcp_sessions(session_id),
  call_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('open','closed','interrupted')),
  next_seq INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  closed_at INTEGER
) STRICT;

CREATE TABLE IF NOT EXISTS sse_events (
  stream_id TEXT NOT NULL REFERENCES mcp_streams(stream_id),
  seq INTEGER NOT NULL,
  event_type TEXT NOT NULL DEFAULT 'message',
  data_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (stream_id, seq)
) STRICT;

CREATE TRIGGER IF NOT EXISTS trg_sse_events_no_update
BEFORE UPDATE ON sse_events
BEGIN
  SELECT RAISE(ABORT, 'sse_events is append-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_sse_events_guarded_delete
BEFORE DELETE ON sse_events
WHEN EXISTS (SELECT 1 FROM mcp_streams s WHERE s.stream_id = OLD.stream_id AND s.status = 'open')
  OR OLD.created_at > (CAST(unixepoch('subsec') * 1000 AS INTEGER) - 86400000)
BEGIN
  SELECT RAISE(ABORT, 'sse_events cannot be deleted while stream is open or within 24h retention');
END;

CREATE TABLE IF NOT EXISTS calls (
  call_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES mcp_sessions(session_id),
  stream_id TEXT REFERENCES mcp_streams(stream_id),
  tool_name TEXT NOT NULL,
  idempotency_key TEXT,
  args_digest TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('running','ok','error','cancelled','interrupted')),
  error_code TEXT,
  result_json TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER
) STRICT;

CREATE INDEX IF NOT EXISTS idx_calls_dedup ON calls (session_id, tool_name, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_calls_outcome ON calls (outcome);

CREATE TABLE IF NOT EXISTS fs_observations (
  obs_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES mcp_sessions(session_id),
  path TEXT NOT NULL,
  version TEXT NOT NULL,
  mtime_ms INTEGER NOT NULL,
  size_bytes INTEGER NOT NULL,
  observed_at INTEGER NOT NULL,
  transport_id TEXT
) STRICT;

CREATE INDEX IF NOT EXISTS idx_fs_obs_lookup ON fs_observations (session_id, path, observed_at DESC);

CREATE TABLE IF NOT EXISTS patch_journal (
  patch_id TEXT PRIMARY KEY,
  call_id TEXT NOT NULL REFERENCES calls(call_id),
  session_id TEXT NOT NULL REFERENCES mcp_sessions(session_id),
  status TEXT NOT NULL CHECK (status IN ('planning','committing','committed','rolled_back','interrupted','failed')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS patch_files (
  patch_id TEXT NOT NULL REFERENCES patch_journal(patch_id),
  file_path TEXT NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('create','modify','delete')),
  pre_exists INTEGER NOT NULL,
  pre_version TEXT,
  pre_content BLOB,
  post_version TEXT,
  post_exists INTEGER NOT NULL,
  conflict_reason TEXT,
  PRIMARY KEY (patch_id, file_path)
) STRICT;

CREATE TABLE IF NOT EXISTS jobs (
  job_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES mcp_sessions(session_id),
  shell TEXT NOT NULL CHECK (shell IN ('powershell','cmd','bash')),
  command_preview TEXT NOT NULL,
  cwd TEXT NOT NULL,
  wrapper_pid INTEGER,
  pgid INTEGER,
  status TEXT NOT NULL CHECK (status IN ('running','exited','killed','timeout','lost')),
  exit_code INTEGER,
  total_bytes INTEGER NOT NULL DEFAULT 0,
  model_cursor INTEGER NOT NULL DEFAULT 0,
  spill_path TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER
) STRICT;

CREATE TABLE IF NOT EXISTS approvals (
  approval_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES mcp_sessions(session_id),
  call_id TEXT REFERENCES calls(call_id),
  tool_name TEXT NOT NULL,
  tier TEXT NOT NULL CHECK (tier IN ('T0','T1','T2','T3')),
  plan_digest TEXT NOT NULL,
  summary TEXT NOT NULL,
  consequences_json TEXT,
  target_versions_json TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending','approved','denied','expired','consumed')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  decided_at INTEGER
) STRICT;

CREATE TABLE IF NOT EXISTS audit (
  audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  session_id TEXT,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT,
  outcome TEXT NOT NULL,
  detail_json TEXT
) STRICT;

CREATE TRIGGER IF NOT EXISTS trg_audit_no_update
BEFORE UPDATE ON audit
BEGIN
  SELECT RAISE(ABORT, 'audit is append-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_audit_no_early_delete
BEFORE DELETE ON audit
WHEN OLD.ts > (CAST(unixepoch('subsec') * 1000 AS INTEGER) - 7776000000)
BEGIN
  SELECT RAISE(ABORT, 'audit records under 90 days cannot be deleted');
END;

CREATE TABLE IF NOT EXISTS session_workflow (
  session_id TEXT PRIMARY KEY,
  plan_mode INTEGER NOT NULL DEFAULT 0,
  focus TEXT,
  plan_markdown TEXT,
  steps_json TEXT,
  updated_at INTEGER NOT NULL
) STRICT;

-- Latest plan/steps/note per workspace, shared by every OAuth grant (the owner's PC), so a new
-- chat or Google account can resume. Keyed by canonical workspace path.
CREATE TABLE IF NOT EXISTS workspace_handoff (
  workspace TEXT PRIMARY KEY,
  family_id TEXT,
  client_id TEXT,
  focus TEXT,
  plan_markdown TEXT,
  steps_json TEXT,
  note TEXT,
  activity_json TEXT,
  updated_at INTEGER NOT NULL
) STRICT;

-- Per-task lanes inside one workspace (task '' lives in workspace_handoff).
CREATE TABLE IF NOT EXISTS workspace_tasks (
  workspace TEXT NOT NULL,
  task TEXT NOT NULL,
  family_id TEXT,
  client_id TEXT,
  focus TEXT,
  plan_markdown TEXT,
  steps_json TEXT,
  note TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (workspace, task)
) STRICT;
