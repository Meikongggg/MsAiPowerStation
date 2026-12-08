-- =============================================================================
-- 0001_init.sql — MsAiPowerStation 全量核心表结构（严格对齐 sdd/01 DB-010~070）
-- 共 19 张业务/系统表（含 memory_fts 虚表）+ schema_migrations = 20 张表
-- =============================================================================

-- DB-010: 系统状态与离线 Outbox
CREATE TABLE IF NOT EXISTS system_kv (
  key           TEXT PRIMARY KEY,
  value_json    TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS outbox_messages (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  channel       TEXT NOT NULL CHECK (channel IN (
                  'dingtalk_card','dingtalk_md','feishu_card','wecom_card','channel_message','webhook_ack'
                )),
  dedup_key     TEXT UNIQUE,
  payload_json  TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('PENDING','SENT','FAILED')) DEFAULT 'PENDING',
  retry_count   INTEGER NOT NULL DEFAULT 0,
  next_retry_ms INTEGER NOT NULL,
  last_error    TEXT,
  created_at_ms INTEGER NOT NULL,
  sent_at_ms    INTEGER
);

CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox_messages(status, next_retry_ms);

-- DB-020: 会话、多渠道路由绑定与运行实例
CREATE TABLE IF NOT EXISTS sessions (
  session_id             TEXT PRIMARY KEY,
  short_id               INTEGER UNIQUE,
  session_key            TEXT NOT NULL UNIQUE,
  scope_type             TEXT NOT NULL CHECK (scope_type IN ('global','project','task')),
  project_id             TEXT,
  title                  TEXT NOT NULL,
  status                 TEXT NOT NULL CHECK (status IN (
                           'ACTIVE','PAUSED','WAITING_APPROVAL','ARCHIVED'
                         )) DEFAULT 'ACTIVE',
  model_override         TEXT,
  active_cli_engine      TEXT CHECK (active_cli_engine IN ('codex_cli','gemini_cli')),
  cli_session_ref        TEXT,
  cli_session_updated_ms INTEGER,
  dingtalk_space_type    TEXT CHECK (dingtalk_space_type IN ('IM_ROBOT','IM_GROUP')),
  dingtalk_space_id      TEXT,
  dingtalk_card_track_id TEXT,
  created_at_ms          INTEGER NOT NULL,
  updated_at_ms          INTEGER NOT NULL,
  archived_at_ms         INTEGER
);

CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status, updated_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id, status);

CREATE TABLE IF NOT EXISTS session_bindings (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id         TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  channel_id         TEXT NOT NULL CHECK (channel_id IN ('dingtalk','feishu','wecom','web')),
  space_type         TEXT NOT NULL CHECK (space_type IN ('dm','group','thread')),
  space_id           TEXT NOT NULL,
  external_msg_id    TEXT,
  external_card_id   TEXT,
  external_thread_id TEXT,
  created_at_ms      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bindings_session ON session_bindings(session_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_bindings_ext_msg
  ON session_bindings(channel_id, external_msg_id) WHERE external_msg_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_bindings_ext_card
  ON session_bindings(channel_id, external_card_id) WHERE external_card_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_bindings_thread
  ON session_bindings(channel_id, space_id, external_thread_id) WHERE external_thread_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS task_runs (
  run_id            TEXT PRIMARY KEY,
  session_id        TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  trigger_source    TEXT NOT NULL CHECK (trigger_source IN (
                      'dingtalk_chat','dingtalk_card','channel_chat','channel_card',
                      'webhook','cron','heartbeat','admin_ui'
                    )),
  status            TEXT NOT NULL CHECK (status IN (
                      'QUEUED','RUNNING','WAITING_APPROVAL','INTERRUPTED',
                      'COMPLETED','FAILED','CANCELLED','EXPIRED'
                    )),
  starting_tier     TEXT CHECK (starting_tier IN ('L0','L1','L2','L3')),
  current_tier      TEXT CHECK (current_tier IN ('L0','L1','L2','L3')),
  escalation_count  INTEGER NOT NULL DEFAULT 0,
  fallback_count    INTEGER NOT NULL DEFAULT 0,
  tainted           INTEGER NOT NULL DEFAULT 0 CHECK (tainted IN (0, 1)),
  owner_pid         INTEGER,
  last_heartbeat_ms INTEGER,
  error_code        TEXT,
  error_message     TEXT,
  started_at_ms     INTEGER NOT NULL,
  ended_at_ms       INTEGER
);

CREATE INDEX IF NOT EXISTS idx_runs_session ON task_runs(session_id, started_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_runs_status  ON task_runs(status, started_at_ms DESC);

-- DB-030: Canonical IR 消息与 L3 结构化工作态
CREATE TABLE IF NOT EXISTS messages (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id       TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  run_id           TEXT REFERENCES task_runs(run_id) ON DELETE SET NULL,
  turn_index       INTEGER NOT NULL,
  role             TEXT NOT NULL CHECK (role IN ('system','user','assistant','tool')),
  blocks_json      TEXT NOT NULL,
  token_estimate   INTEGER NOT NULL DEFAULT 0,
  is_compacted     INTEGER NOT NULL DEFAULT 0 CHECK (is_compacted IN (0, 1)),
  summary_chunk_id TEXT,
  created_at_ms    INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_session_turn ON messages(session_id, is_compacted, turn_index);
CREATE INDEX IF NOT EXISTS idx_messages_run          ON messages(run_id);

CREATE TABLE IF NOT EXISTS working_states (
  session_id                  TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
  goal                        TEXT NOT NULL DEFAULT '',
  user_constraints_json       TEXT NOT NULL DEFAULT '[]',
  completed_actions_json      TEXT NOT NULL DEFAULT '[]',
  modified_files_json         TEXT NOT NULL DEFAULT '[]',
  ruled_out_hypotheses_json   TEXT NOT NULL DEFAULT '[]',
  open_blockers_and_next_json TEXT NOT NULL DEFAULT '[]',
  artifact_index_json         TEXT NOT NULL DEFAULT '[]',
  active_skills_json          TEXT NOT NULL DEFAULT '[]',
  summary_chunks_json         TEXT NOT NULL DEFAULT '[]',
  updated_at_ms               INTEGER NOT NULL
);

-- DB-040: 万能 Webhook 原始事件与 Teambition 字典缓存
CREATE TABLE IF NOT EXISTS raw_events (
  event_id             TEXT PRIMARY KEY,
  source               TEXT NOT NULL,
  dedup_key            TEXT NOT NULL,
  entity_key           TEXT,
  event_type           TEXT NOT NULL,
  payload_json         TEXT NOT NULL,
  pipeline_stage       TEXT NOT NULL CHECK (pipeline_stage IN (
                         'INGESTED','PREFILTERED','DEBOUNCED',
                         'L1_ARCHIVED','DISPATCHED','FAILED'
                       )),
  drop_reason          TEXT,
  merged_into_event_id TEXT,
  routing_action       TEXT CHECK (routing_action IN (
                         'ARCHIVE_SILENT','NOTIFY_ONLY','INVOKE_AGENT','REQUIRE_APPROVAL'
                       )),
  matched_rule         TEXT,
  session_key          TEXT,
  received_at_ms       INTEGER NOT NULL,
  processed_at_ms      INTEGER,
  UNIQUE (source, dedup_key)
);

CREATE INDEX IF NOT EXISTS idx_raw_events_funnel ON raw_events(received_at_ms DESC, source, pipeline_stage);
CREATE INDEX IF NOT EXISTS idx_raw_events_entity ON raw_events(entity_key, received_at_ms DESC);

CREATE TABLE IF NOT EXISTS tb_dictionary_cache (
  entity_type   TEXT NOT NULL CHECK (entity_type IN (
                  'user','project','stage','priority','sprint','custom_field'
                )),
  scope_id      TEXT NOT NULL DEFAULT 'global',
  entity_id     TEXT NOT NULL,
  name          TEXT NOT NULL,
  meta_json     TEXT,
  is_negative   INTEGER NOT NULL DEFAULT 0 CHECK (is_negative IN (0, 1)),
  expires_at_ms INTEGER,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (entity_type, scope_id, entity_id)
);

CREATE INDEX IF NOT EXISTS idx_tb_dict_updated ON tb_dictionary_cache(entity_type, updated_at_ms);

-- DB-050: 双 Pro 额度监控与原厂 API 账本
CREATE TABLE IF NOT EXISTS model_usage_ledger (
  id                           INTEGER PRIMARY KEY AUTOINCREMENT,
  ts_ms                        INTEGER NOT NULL,
  run_id                       TEXT REFERENCES task_runs(run_id) ON DELETE SET NULL,
  session_id                   TEXT REFERENCES sessions(session_id) ON DELETE SET NULL,
  channel                      TEXT NOT NULL CHECK (channel IN (
                                 'openai_api','gemini_api','codex_cli','gemini_cli','ollama_local'
                               )),
  tier                         TEXT NOT NULL CHECK (tier IN ('L0','L1','L2','L3')),
  provider                     TEXT NOT NULL,
  model                        TEXT NOT NULL,
  input_tokens                 INTEGER NOT NULL DEFAULT 0,
  cached_input_tokens          INTEGER NOT NULL DEFAULT 0,
  output_tokens                INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens             INTEGER NOT NULL DEFAULT 0,
  cost_usd                     REAL NOT NULL DEFAULT 0.0,
  cache_saved_usd              REAL NOT NULL DEFAULT 0.0,
  estimated_api_equivalent_usd REAL NOT NULL DEFAULT 0.0,
  is_escalation                INTEGER NOT NULL DEFAULT 0 CHECK (is_escalation IN (0, 1)),
  escalation_reason            TEXT,
  is_fallback                  INTEGER NOT NULL DEFAULT 0 CHECK (is_fallback IN (0, 1)),
  fallback_reason              TEXT,
  latency_ms                   INTEGER NOT NULL DEFAULT 0,
  status                       TEXT NOT NULL CHECK (status IN ('OK','RATE_LIMITED','ERROR','TIMEOUT'))
);

CREATE INDEX IF NOT EXISTS idx_ledger_ts_channel ON model_usage_ledger(ts_ms DESC, channel, tier);
CREATE INDEX IF NOT EXISTS idx_ledger_session    ON model_usage_ledger(session_id, ts_ms DESC);

CREATE TABLE IF NOT EXISTS cli_quota_snapshots (
  provider           TEXT NOT NULL CHECK (provider IN ('codex_cli','gemini_cli')),
  window_type        TEXT NOT NULL CHECK (window_type IN ('5h_rolling','daily','weekly')),
  used_requests      INTEGER NOT NULL DEFAULT 0,
  estimated_tokens   INTEGER NOT NULL DEFAULT 0,
  quota_pct          REAL,
  window_reset_at_ms INTEGER,
  cooldown_until_ms  INTEGER,
  last_probe_at_ms   INTEGER NOT NULL,
  raw_status_text    TEXT,
  PRIMARY KEY (provider, window_type)
);

CREATE TABLE IF NOT EXISTS cli_quota_events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  ts_ms         INTEGER NOT NULL,
  provider      TEXT NOT NULL CHECK (provider IN ('codex_cli','gemini_cli')),
  event_type    TEXT NOT NULL CHECK (event_type IN (
                  'RATE_LIMIT_429','COOLDOWN_START','COOLDOWN_END','FAILOVER_TO_PEER','PROBE_FAILED'
                )),
  peer_provider TEXT,
  detail        TEXT
);

CREATE INDEX IF NOT EXISTS idx_cli_events_ts ON cli_quota_events(ts_ms DESC, provider);

-- DB-060: 安全护栏、审批、Worktree 与链式审计
CREATE TABLE IF NOT EXISTS approval_requests (
  approval_id           TEXT PRIMARY KEY,
  run_id                TEXT NOT NULL REFERENCES task_runs(run_id) ON DELETE CASCADE,
  session_id            TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  step_index            INTEGER NOT NULL,
  tool_name             TEXT NOT NULL,
  tool_call_id          TEXT NOT NULL,
  canonical_args_json   TEXT NOT NULL,
  args_sha256           TEXT NOT NULL,
  risk_level            TEXT NOT NULL CHECK (risk_level IN ('MEDIUM','HIGH','CRITICAL')),
  policy_rule_id        TEXT NOT NULL,
  summary_markdown      TEXT NOT NULL,
  channel_cards_json    TEXT NOT NULL DEFAULT '[]',
  status                TEXT NOT NULL CHECK (status IN (
                          'PENDING','APPROVED_EXECUTING','EXECUTED',
                          'FAILED','REJECTED','REVISED_REPLANNING',
                          'EXPIRED','CANCELLED'
                        )),
  approver_channel_id   TEXT,
  approver_staff_id     TEXT,
  user_instruction      TEXT,
  created_at_ms         INTEGER NOT NULL,
  expires_at_ms         INTEGER NOT NULL,
  decided_at_ms         INTEGER
);

CREATE INDEX IF NOT EXISTS idx_apr_pending_exp ON approval_requests(status, expires_at_ms);
CREATE INDEX IF NOT EXISTS idx_apr_session     ON approval_requests(session_id, created_at_ms DESC);

CREATE TABLE IF NOT EXISTS worktree_registry (
  run_id          TEXT PRIMARY KEY REFERENCES task_runs(run_id) ON DELETE CASCADE,
  session_id      TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  repo_slug       TEXT NOT NULL,
  repo_root       TEXT NOT NULL,
  worktree_path   TEXT NOT NULL UNIQUE,
  git_meta_dir    TEXT NOT NULL,
  branch_name     TEXT NOT NULL,
  base_ref        TEXT NOT NULL,
  base_commit     TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN (
                    'CREATING','ACTIVE','PENDING_MERGE','PR_OPENED',
                    'MERGED','ORPHANED_DIRTY','CLEANUP_PENDING','REMOVED'
                  )),
  owner_pid       INTEGER,
  dep_strategy    TEXT CHECK (dep_strategy IN ('apfs_clone','pnpm_offline','uv_venv','none')),
  created_at_ms   INTEGER NOT NULL,
  last_active_ms  INTEGER NOT NULL,
  removed_at_ms   INTEGER
);

CREATE INDEX IF NOT EXISTS idx_wt_status_active ON worktree_registry(status, last_active_ms);

CREATE TABLE IF NOT EXISTS security_audit_log (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  ts_ms                INTEGER NOT NULL,
  event_type           TEXT NOT NULL CHECK (event_type IN (
                         'POLICY_ALLOW','POLICY_APPROVAL_REQ','POLICY_DENY',
                         'APPROVAL_DECISION','SANDBOX_EXEC','SANDBOX_VIOLATION',
                         'WORKTREE_OP','SECRET_REDACTED','KEYCHAIN_ACCESS','CONFIG_CHANGED'
                       )),
  run_id               TEXT,
  session_id           TEXT,
  session_key          TEXT,
  actor                TEXT NOT NULL,
  tool_name            TEXT,
  action_summary       TEXT NOT NULL,
  args_redacted_json   TEXT,
  args_sha256          TEXT,
  policy_tier          INTEGER CHECK (policy_tier IN (0, 1, 2)),
  policy_rule_id       TEXT,
  decision             TEXT NOT NULL CHECK (decision IN (
                         'ALLOW','ASK','DENY','APPROVED','REJECTED','EXPIRED','REDACTED','ERROR'
                       )),
  approval_id          TEXT,
  approver_staff_id    TEXT,
  worktree_path        TEXT,
  sandbox_profile      TEXT,
  exit_code            INTEGER,
  duration_ms          INTEGER,
  redaction_count      INTEGER NOT NULL DEFAULT 0,
  redaction_rules_json TEXT,
  prev_hash            TEXT NOT NULL,
  entry_hash           TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_ts       ON security_audit_log(ts_ms DESC);
CREATE INDEX IF NOT EXISTS idx_audit_run      ON security_audit_log(run_id, ts_ms);
CREATE INDEX IF NOT EXISTS idx_audit_decision ON security_audit_log(decision, ts_ms DESC);

-- DB-070: 定时巡检、Skills 运行指标与 L2 全文经验记忆库
CREATE TABLE IF NOT EXISTS cron_jobs (
  job_id           TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  job_type         TEXT NOT NULL CHECK (job_type IN ('cron','heartbeat')),
  cron_expr        TEXT NOT NULL,
  project_id       TEXT,
  prompt_or_check  TEXT NOT NULL,
  enabled          INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  last_run_at_ms   INTEGER,
  last_status      TEXT CHECK (last_status IN ('OK','SKIPPED_NO_ANOMALY','ERROR')),
  last_summary     TEXT,
  next_run_at_ms   INTEGER,
  created_at_ms    INTEGER NOT NULL,
  updated_at_ms    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS skill_metrics (
  skill_id        TEXT PRIMARY KEY,
  scope           TEXT NOT NULL CHECK (scope IN ('global','project')),
  project_id      TEXT,
  hit_count       INTEGER NOT NULL DEFAULT 0,
  fail_count      INTEGER NOT NULL DEFAULT 0,
  last_used_at_ms INTEGER,
  status          TEXT NOT NULL CHECK (status IN ('ACTIVE','STALE')) DEFAULT 'ACTIVE',
  updated_at_ms   INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_skill_metrics_status ON skill_metrics(status, last_used_at_ms);

CREATE TABLE IF NOT EXISTS memory_entries (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  scope         TEXT NOT NULL CHECK (scope IN ('global','project')),
  project_id    TEXT,
  source_type   TEXT NOT NULL CHECK (source_type IN (
                  'user_preference','verified_root_cause','architecture_constraint'
                )),
  category      TEXT NOT NULL CHECK (category IN ('lesson','pitfall','convention','fact','preference')),
  title         TEXT NOT NULL,
  content       TEXT NOT NULL,
  tags_json     TEXT NOT NULL DEFAULT '[]',
  source_ref    TEXT,
  confidence    REAL NOT NULL DEFAULT 1.0,
  decay_weight  REAL NOT NULL DEFAULT 1.0,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mem_scope ON memory_entries(scope, project_id, updated_at_ms DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  title,
  content,
  tags,
  content='memory_entries',
  content_rowid='id',
  tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS trg_memory_ai AFTER INSERT ON memory_entries BEGIN
  INSERT INTO memory_fts(rowid, title, content, tags)
  VALUES (new.id, new.title, new.content, new.tags_json);
END;

CREATE TRIGGER IF NOT EXISTS trg_memory_ad AFTER DELETE ON memory_entries BEGIN
  INSERT INTO memory_fts(memory_fts, rowid, title, content, tags)
  VALUES ('delete', old.id, old.title, old.content, old.tags_json);
END;

CREATE TRIGGER IF NOT EXISTS trg_memory_au AFTER UPDATE ON memory_entries BEGIN
  INSERT INTO memory_fts(memory_fts, rowid, title, content, tags)
  VALUES ('delete', old.id, old.title, old.content, old.tags_json);
  INSERT INTO memory_fts(rowid, title, content, tags)
  VALUES (new.id, new.title, new.content, new.tags_json);
END;
