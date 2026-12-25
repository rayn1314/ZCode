// 0012 跨会话统筹（session-coordination）九张表。发布后 SQL 冻结不改，后续变更新增迁移。
// 时间统一 epoch ms INTEGER；所有表落在 tasks-index.sqlite，唯一写者是 CoordinationRepo。
export const COORDINATION_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS coord_groups (
  group_id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  workspace_key TEXT NOT NULL,
  workspace_path TEXT NOT NULL,
  workspace_identity TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  leader_session_id TEXT,
  policy_json TEXT NOT NULL DEFAULT '{}',
  exec_owner_token TEXT,
  exec_heartbeat_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_coord_groups_leader
  ON coord_groups(leader_session_id)
  WHERE leader_session_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS coord_members (
  group_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  batch_label TEXT,
  branch_name TEXT,
  worktree_path TEXT,
  owned_paths_json TEXT,
  notify_on_complete INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_phase TEXT,
  last_outcome TEXT,
  last_pending_summary_json TEXT,
  last_event_sequence INTEGER NOT NULL DEFAULT 0,
  send_window_start_at INTEGER,
  send_window_count INTEGER NOT NULL DEFAULT 0,
  guide_window_count INTEGER NOT NULL DEFAULT 0,
  last_coord_sent_at INTEGER,
  last_seen_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(group_id, session_id)
);

CREATE TABLE IF NOT EXISTS coord_recipes (
  recipe_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  workspace_key TEXT NOT NULL,
  display_name TEXT NOT NULL,
  argv_template_json TEXT NOT NULL,
  artifact_steps_json TEXT,
  cwd_template TEXT NOT NULL,
  param_schema_json TEXT NOT NULL DEFAULT '{}',
  timeout_ms INTEGER NOT NULL,
  env_json TEXT,
  result_parser TEXT NOT NULL DEFAULT 'exit_code',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL DEFAULT 'human',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_coord_recipes_workspace
  ON coord_recipes(workspace_key, enabled);

CREATE TABLE IF NOT EXISTS coord_inbox (
  inbox_id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'info',
  fingerprint TEXT,
  occurrence_count INTEGER NOT NULL DEFAULT 1,
  session_id TEXT,
  title TEXT NOT NULL,
  body_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'unread',
  delivered_at INTEGER,
  delivered_to_session_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_coord_inbox_group_status
  ON coord_inbox(group_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_coord_inbox_fingerprint
  ON coord_inbox(group_id, fingerprint, created_at);

CREATE TABLE IF NOT EXISTS coord_requests (
  request_id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT 'leader',
  kind TEXT NOT NULL,
  category TEXT,
  severity TEXT NOT NULL DEFAULT 'warn',
  dedupe_open_key TEXT,
  fingerprint TEXT,
  occurrence_count INTEGER NOT NULL DEFAULT 1,
  session_id TEXT,
  title TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'open',
  resolution_kind TEXT,
  resolution_note TEXT,
  defer_expires_at INTEGER,
  delivery_status TEXT NOT NULL DEFAULT 'pending',
  batch_key TEXT,
  command_id TEXT,
  batch_message_text TEXT,
  reminder_command_id TEXT,
  reminder_message_text TEXT,
  dispatch_attempts INTEGER NOT NULL DEFAULT 0,
  reminder_count INTEGER NOT NULL DEFAULT 0,
  first_dispatched_at INTEGER,
  dispatched_at INTEGER,
  last_turn_completed_at INTEGER,
  acked_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_coord_requests_dedupe_open
  ON coord_requests(group_id, dedupe_open_key)
  WHERE dedupe_open_key IS NOT NULL AND status IN ('open','deferred');
CREATE INDEX IF NOT EXISTS idx_coord_requests_target_status
  ON coord_requests(target, status, delivery_status);
CREATE INDEX IF NOT EXISTS idx_coord_requests_batch
  ON coord_requests(batch_key);

CREATE TABLE IF NOT EXISTS coord_resources (
  resource_key TEXT PRIMARY KEY,
  owner_token TEXT,
  work_order_id TEXT,
  group_id TEXT NOT NULL,
  fencing_token INTEGER NOT NULL DEFAULT 0,
  acquired_at INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS coord_work_orders (
  work_order_id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  recipe_id TEXT NOT NULL,
  status TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  params_json TEXT NOT NULL DEFAULT '{}',
  files_by_member_json TEXT,
  owner_token TEXT,
  fencing_token INTEGER,
  failure_routing TEXT,
  result_json TEXT,
  rationale TEXT,
  created_by_input_id TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_coord_work_orders_idempotency
  ON coord_work_orders(idempotency_key);

CREATE TABLE IF NOT EXISTS coord_work_order_runs (
  run_id TEXT PRIMARY KEY,
  work_order_id TEXT NOT NULL,
  step_index INTEGER NOT NULL,
  label TEXT,
  session_id TEXT,
  cwd TEXT,
  argv_json TEXT NOT NULL,
  owner_token TEXT,
  pid INTEGER,
  pgid INTEGER,
  log_path TEXT,
  status TEXT NOT NULL,
  exit_code INTEGER,
  summary_json TEXT,
  started_at INTEGER,
  finished_at INTEGER,
  UNIQUE(work_order_id, step_index)
);
CREATE INDEX IF NOT EXISTS idx_coord_work_order_runs_work_order
  ON coord_work_order_runs(work_order_id, step_index);

CREATE TABLE IF NOT EXISTS coord_decisions (
  decision_id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  actor_kind TEXT NOT NULL,
  actor_session_id TEXT,
  tool_name TEXT NOT NULL,
  args_json TEXT NOT NULL DEFAULT '{}',
  rationale TEXT NOT NULL DEFAULT '',
  result_code TEXT NOT NULL,
  result_summary TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_coord_decisions_group_created
  ON coord_decisions(group_id, created_at);
`;
