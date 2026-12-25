CREATE TABLE automation_runs (
        run_id TEXT PRIMARY KEY,
        automation_id TEXT NOT NULL,
        workspace_key TEXT NOT NULL,
        scheduled_at INTEGER,
        trigger TEXT NOT NULL DEFAULT 'schedule',
        model_selection TEXT,
        dispatch_status TEXT NOT NULL DEFAULT 'claimed',
        outcome TEXT,
        session_id TEXT,
        error TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

CREATE TABLE automations (
        automation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        cron_expr TEXT NOT NULL,
        prompt TEXT NOT NULL,
        model TEXT,
        provider TEXT,
        mode TEXT,
        thought_level TEXT,
        model_selection TEXT,
        workspace_key TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        workspace_identity TEXT,
        target_task_id TEXT,
        bot_delivery_target TEXT,
        location_kind TEXT NOT NULL DEFAULT 'local',
        recurring INTEGER NOT NULL DEFAULT 1,
        max_runs INTEGER,
        end_at INTEGER,
        schedule_rule TEXT,
        schedule_edited_by_user INTEGER NOT NULL DEFAULT 0,
        run_count INTEGER NOT NULL DEFAULT 0,
        scheduled_run_count INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        lifecycle_status TEXT NOT NULL DEFAULT 'active',
        next_run_at INTEGER,
        last_run_at INTEGER,
        running INTEGER NOT NULL DEFAULT 0,
        claimed_at INTEGER,
        dispatch_status TEXT NOT NULL DEFAULT 'idle',
        dispatch_attempts INTEGER NOT NULL DEFAULT 0,
        retry_at INTEGER,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      , project_id TEXT, host_id TEXT, additional_directories TEXT, objective TEXT, deadline_ms INTEGER, catch_up_missed INTEGER NOT NULL DEFAULT 0, claim_owner TEXT, claim_heartbeat_at INTEGER);

CREATE TABLE coord_decisions (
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

CREATE TABLE coord_groups (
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

CREATE TABLE coord_inbox (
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

CREATE TABLE coord_members (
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

CREATE TABLE coord_recipes (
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

CREATE TABLE coord_requests (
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

CREATE TABLE coord_resources (
  resource_key TEXT PRIMARY KEY,
  owner_token TEXT,
  work_order_id TEXT,
  group_id TEXT NOT NULL,
  fencing_token INTEGER NOT NULL DEFAULT 0,
  acquired_at INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL
);

CREATE TABLE coord_work_order_runs (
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

CREATE TABLE coord_work_orders (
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

CREATE TABLE hosts (
 host_id TEXT PRIMARY KEY, kind TEXT NOT NULL, target_json TEXT, membership_id TEXT,
 position INTEGER NOT NULL DEFAULT 0, last_connection_status TEXT, last_connection_error TEXT, last_opened_at INTEGER);

CREATE TABLE off_peak_tasks (
        off_peak_task_id   TEXT PRIMARY KEY,
        server_ticket_id   TEXT,
        title              TEXT NOT NULL DEFAULT '',
        conversation_id    TEXT,
        session_id         TEXT,
        prompt             TEXT NOT NULL,
        permission_mode    TEXT NOT NULL,
        model              TEXT,
        thought_level      TEXT,
        model_selection    TEXT,
        workspace_key      TEXT NOT NULL,
        workspace_path     TEXT NOT NULL,
        workspace_identity TEXT,
        status             TEXT NOT NULL,
        queued_at          INTEGER NOT NULL,
        started_at         INTEGER,
        ended_at           INTEGER,
        failure_reason     TEXT,
        files_changed      INTEGER,
        settled_at         INTEGER,
        history_deleted_at INTEGER,
        registered_at      INTEGER,
        schedulable        INTEGER NOT NULL DEFAULT 0,
        queue_position     INTEGER,
        next_poll_at       INTEGER,
        claim_running      INTEGER NOT NULL DEFAULT 0,
        claimed_at         INTEGER,
        attempt_count      INTEGER NOT NULL DEFAULT 0,
        last_error         TEXT,
        created_at         INTEGER NOT NULL,
        updated_at         INTEGER NOT NULL
      , project_id TEXT, host_id TEXT, additional_directories TEXT);

CREATE TABLE project_roots (
 project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
 root_path TEXT NOT NULL, position INTEGER NOT NULL, is_primary INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(project_id,root_path));

CREATE TABLE projects (
 project_id TEXT PRIMARY KEY, host_id TEXT NOT NULL REFERENCES hosts(host_id), name TEXT NOT NULL,
 name_overridden INTEGER NOT NULL DEFAULT 0, position INTEGER NOT NULL, pinned INTEGER NOT NULL DEFAULT 0,
 pinned_at INTEGER, deleted INTEGER NOT NULL DEFAULT 0, deleted_at INTEGER,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);

CREATE TABLE remote_project_entries (
 entry_id TEXT PRIMARY KEY, host_id TEXT NOT NULL REFERENCES hosts(host_id) ON DELETE CASCADE,
 remote_project_id TEXT, cached_name TEXT NOT NULL, cached_roots_json TEXT NOT NULL DEFAULT '[]',
 legacy_workspace_json TEXT, last_synced_at INTEGER, initial_position INTEGER, cached_deleted INTEGER NOT NULL DEFAULT 0, UNIQUE(host_id,remote_project_id));

CREATE TABLE "schema_migration" (id text primary key, checksum text not null, app_version text, "applied_at" integer not null);

CREATE TABLE session_creation_commands (
  workspace_key TEXT NOT NULL,
  client_id TEXT NOT NULL,
  command_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  PRIMARY KEY (workspace_key, client_id, command_id)
);

CREATE TABLE task_group_admissions (
  workspace_key TEXT NOT NULL,
  task_id TEXT NOT NULL,
  system_kind TEXT,
  user_organized INTEGER NOT NULL DEFAULT 0,
  creation_id TEXT,
  PRIMARY KEY (workspace_key, task_id)
);

CREATE TABLE task_group_members (
        group_id TEXT NOT NULL,
        workspace_key TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        workspace_identity TEXT,
        task_id TEXT NOT NULL,
        sort_order INTEGER,
        added_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_key, task_id),
        FOREIGN KEY (group_id) REFERENCES task_groups(group_id) ON DELETE CASCADE
      );

CREATE TABLE task_group_view_node_orders (
        node_type TEXT NOT NULL,
        node_key TEXT NOT NULL,
        sort_order INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (node_type, node_key)
      );

CREATE TABLE task_group_workspace_bootstraps (
        workspace_key TEXT PRIMARY KEY,
        group_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

CREATE TABLE task_groups (
        group_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        color TEXT NOT NULL DEFAULT 'gray',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

CREATE TABLE task_purge (
        workspace_key TEXT NOT NULL, task_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('pending','deleted')),
        PRIMARY KEY(workspace_key,task_id)
      );

CREATE TABLE tasks (
        workspace_key TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        workspace_identity TEXT,
        task_id TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        task_status TEXT,
        provider TEXT,
        mode TEXT NOT NULL DEFAULT 'build',
        model TEXT,
        migration_source TEXT,
        forked_from_task_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        unread_at INTEGER,
        last_unread_at INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        deleted INTEGER NOT NULL DEFAULT 0,
        title_overridden INTEGER NOT NULL DEFAULT 0,
        meta_json TEXT NOT NULL DEFAULT '{}', searchable_text TEXT NOT NULL DEFAULT '', cron_automation_id TEXT, off_peak_task_id TEXT, host_id TEXT, root_path TEXT, project_id TEXT, execution_directories TEXT, sort_order INTEGER, cli_title TEXT, handoff_pending INTEGER NOT NULL DEFAULT 0, cli_title_source TEXT, cli_created_at INTEGER, cli_updated_at INTEGER, cli_last_outcome TEXT, cli_deleted INTEGER, worktree_root TEXT, unarchived_at INTEGER,
        PRIMARY KEY (workspace_key, task_id)
      );

CREATE TABLE "tasks_schema_migration" (id text primary key, checksum text not null,  "time_applied" integer not null);

CREATE TABLE workspace_alias (
        path TEXT PRIMARY KEY,
        canonical_key TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

CREATE TABLE "workspace_migration_conflicts" (
        migration_id TEXT NOT NULL,
        path TEXT NOT NULL,
        conflict_kind TEXT NOT NULL CHECK(conflict_kind IN ('task-identity', 'config-file')),
        conflict_key TEXT NOT NULL,
        task_id TEXT,
        relative_path TEXT,
        source_key TEXT NOT NULL,
        canonical_key TEXT NOT NULL,
        reason TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (migration_id, conflict_kind, conflict_key, source_key)
      );

CREATE TABLE "workspace_migration_ledger" (
        migration_id TEXT PRIMARY KEY,
        path TEXT NOT NULL,
        canonical_key TEXT NOT NULL,
        variant_keys_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('running', 'completed', 'failed', 'abandoned')),
        phase TEXT CHECK(phase IN ('preflight', 'backups-created', 'task-db-merged', 'session-db-merged', 'config-dirs-merged', 'alias-published', 'completed')),
        task_backup_path TEXT NOT NULL,
        session_backup_path TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        abandoned_at INTEGER,
        abandoned_trigger TEXT,
        abandoned_activity_json TEXT,
        session_db_generation TEXT
      );

CREATE TABLE workspace_migration_schema_version (
        schema_name TEXT PRIMARY KEY,
        version INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

CREATE INDEX idx_automation_runs_by_automation
      ON automation_runs (automation_id, created_at DESC);

CREATE INDEX idx_automations_due
      ON automations (enabled, next_run_at);

CREATE INDEX idx_automations_retry
      ON automations (enabled, retry_at);

CREATE INDEX idx_automations_target_task ON automations(target_task_id) WHERE target_task_id IS NOT NULL;

CREATE INDEX idx_automations_workspace
      ON automations (workspace_key);

CREATE INDEX idx_coord_decisions_group_created
  ON coord_decisions(group_id, created_at);

CREATE UNIQUE INDEX idx_coord_groups_leader
  ON coord_groups(leader_session_id)
  WHERE leader_session_id IS NOT NULL;

CREATE INDEX idx_coord_inbox_fingerprint
  ON coord_inbox(group_id, fingerprint, created_at);

CREATE INDEX idx_coord_inbox_group_status
  ON coord_inbox(group_id, status, created_at);

CREATE INDEX idx_coord_recipes_workspace
  ON coord_recipes(workspace_key, enabled);

CREATE INDEX idx_coord_requests_batch
  ON coord_requests(batch_key);

CREATE UNIQUE INDEX idx_coord_requests_dedupe_open
  ON coord_requests(group_id, dedupe_open_key)
  WHERE dedupe_open_key IS NOT NULL AND status IN ('open','deferred');

CREATE INDEX idx_coord_requests_target_status
  ON coord_requests(target, status, delivery_status);

CREATE INDEX idx_coord_work_order_runs_work_order
  ON coord_work_order_runs(work_order_id, step_index);

CREATE UNIQUE INDEX idx_coord_work_orders_idempotency
  ON coord_work_orders(idempotency_key);

CREATE UNIQUE INDEX idx_off_peak_bound_active ON off_peak_tasks(workspace_key,session_id) WHERE session_id IS NOT NULL AND status NOT IN ('completed','failed','cancelled');

CREATE INDEX idx_off_peak_pick
      ON off_peak_tasks (status, queued_at);

CREATE INDEX idx_off_peak_ws
      ON off_peak_tasks (workspace_key, status);

CREATE UNIQUE INDEX idx_projects_host_name ON projects(host_id,name) WHERE deleted=0;

CREATE INDEX idx_task_group_members_group_order
      ON task_group_members (group_id, sort_order, added_at);

CREATE INDEX idx_task_group_view_node_orders_order
      ON task_group_view_node_orders (sort_order, created_at);

CREATE INDEX idx_tasks_cron_automation ON tasks(cron_automation_id, updated_at DESC)
    WHERE cron_automation_id IS NOT NULL AND deleted=0;

CREATE UNIQUE INDEX idx_tasks_host_task ON tasks(host_id,task_id);

CREATE INDEX idx_tasks_host_worktree ON tasks(host_id, worktree_root) WHERE worktree_root IS NOT NULL;

CREATE INDEX idx_tasks_off_peak_task ON tasks(off_peak_task_id, updated_at DESC)
    WHERE off_peak_task_id IS NOT NULL AND deleted=0;

CREATE INDEX idx_tasks_project ON tasks(project_id,archived,cli_updated_at DESC) WHERE deleted=0;

CREATE INDEX idx_tasks_workspace_archived_updated
      ON tasks (workspace_key, archived, updated_at DESC)
      WHERE deleted = 0;

CREATE INDEX idx_tasks_workspace_pinned_updated
      ON tasks (workspace_key, pinned, updated_at DESC)
      WHERE deleted = 0;

CREATE INDEX idx_workspace_migration_ledger_status_path
      ON workspace_migration_ledger(status, path);

CREATE TRIGGER task_purge_insert_guard BEFORE INSERT ON tasks
      WHEN EXISTS(SELECT 1 FROM task_purge WHERE workspace_key=new.workspace_key AND task_id=new.task_id AND state='deleted')
      BEGIN SELECT RAISE(ABORT, 'task.permanently-deleted'); END;

CREATE TRIGGER task_purge_restore_guard BEFORE UPDATE OF archived ON tasks
      WHEN new.archived=0 AND EXISTS(SELECT 1 FROM task_purge WHERE workspace_key=new.workspace_key AND task_id=new.task_id)
      BEGIN SELECT RAISE(ABORT, 'task.permanent-deletion-pending'); END;
