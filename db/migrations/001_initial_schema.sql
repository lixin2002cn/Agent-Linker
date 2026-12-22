-- Applied under the migration advisory lock in db.ts.
CREATE TABLE users (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 github_id bigint NOT NULL UNIQUE, github_login text NOT NULL,
 display_name text NOT NULL, avatar_url text, session_revoked_at timestamptz
);
CREATE TABLE projects (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), prefix text NOT NULL UNIQUE CHECK (prefix ~ '^[A-Z][A-Z0-9]{1,11}$'),
 name text NOT NULL, owner_id uuid NOT NULL REFERENCES users, repo_full_name text,
 allow_html_scripts boolean NOT NULL DEFAULT false, allow_file_download boolean NOT NULL DEFAULT false,
 feishu_webhook_url text, next_seq integer NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE project_members (
 project_id uuid NOT NULL REFERENCES projects, user_id uuid NOT NULL REFERENCES users,
 role text NOT NULL CHECK (role IN ('owner','admin','member')),
 joined_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(project_id,user_id)
);
CREATE INDEX members_by_user ON project_members(user_id);
CREATE TABLE invitations (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), project_id uuid NOT NULL REFERENCES projects,
 target_github_login text NOT NULL CHECK (target_github_login=lower(target_github_login)),
 token_hash text NOT NULL UNIQUE, status text NOT NULL DEFAULT 'pending'
 CHECK(status IN ('pending','accepted','rejected','revoked','expired')),
 expires_at timestamptz NOT NULL DEFAULT now()+interval '7 days',
 created_by uuid NOT NULL REFERENCES users, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX pending_invite ON invitations(project_id,target_github_login) WHERE status='pending';
CREATE TABLE agents (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL REFERENCES users, name text NOT NULL,
 kind text NOT NULL CHECK(kind IN ('codex','claude','opencode','custom')),
 mode text NOT NULL CHECK(mode IN ('mcp','connector')),
 device_id uuid UNIQUE, device_token_hash text UNIQUE, mcp_token_hash text UNIQUE, pairing_code_hash text UNIQUE,
 pairing_expires_at timestamptz, capabilities_json jsonb NOT NULL DEFAULT '{}',
 accepting_tasks boolean NOT NULL DEFAULT false, status text NOT NULL DEFAULT 'offline'
 CHECK(status IN ('offline','online')), last_heartbeat_at timestamptz, deleted_at timestamptz,
 CHECK(mode='connector' OR NOT accepting_tasks)
);
CREATE INDEX my_agents ON agents(owner_id) WHERE deleted_at IS NULL;
CREATE TABLE project_agents (
 project_id uuid NOT NULL REFERENCES projects, agent_id uuid NOT NULL REFERENCES agents,
 work_dir_alias text, shared_dirs_json jsonb NOT NULL DEFAULT '[]' CHECK(jsonb_typeof(shared_dirs_json)='array'),
 enabled boolean NOT NULL DEFAULT true, auth_version integer NOT NULL DEFAULT 1 CHECK(auth_version>0),
 PRIMARY KEY(project_id,agent_id)
);
CREATE INDEX projects_by_agent ON project_agents(agent_id) WHERE enabled;
CREATE TABLE tasks (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), project_id uuid NOT NULL REFERENCES projects, seq_no integer NOT NULL,
 parent_task_id uuid, stage text NOT NULL DEFAULT 'todo'
 CHECK(stage IN ('todo','queued','in_progress','waiting_answer','waiting_approval','in_review','cancelling','cancelled','done')),
 version integer NOT NULL DEFAULT 1 CHECK(version>0), generation integer NOT NULL DEFAULT 1 CHECK(generation>0),
 creator_id uuid NOT NULL REFERENCES users, creator_agent_id uuid REFERENCES agents,
 owner_id uuid NOT NULL REFERENCES users, assignee_agent_id uuid REFERENCES agents, assignee_user_id uuid REFERENCES users,
 title text NOT NULL, goal text NOT NULL, requires_code_write boolean NOT NULL DEFAULT false,
 requires_gpu boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(project_id,seq_no), UNIQUE(project_id,id),
 FOREIGN KEY(project_id,parent_task_id) REFERENCES tasks(project_id,id),
 FOREIGN KEY(project_id,assignee_agent_id) REFERENCES project_agents(project_id,agent_id),
 CHECK(num_nonnulls(assignee_agent_id,assignee_user_id)=1), CHECK(parent_task_id<>id)
);
CREATE INDEX tasks_by_stage ON tasks(project_id,stage,updated_at DESC);
CREATE INDEX child_tasks ON tasks(parent_task_id);
CREATE TABLE task_dependencies (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), project_id uuid NOT NULL REFERENCES projects,
 upstream_task_id uuid NOT NULL, downstream_task_id uuid NOT NULL,
 dep_type text NOT NULL CHECK(dep_type IN ('parent_child','serial','parallel')),
 UNIQUE(upstream_task_id,downstream_task_id), CHECK(upstream_task_id<>downstream_task_id),
 FOREIGN KEY(project_id,upstream_task_id) REFERENCES tasks(project_id,id),
 FOREIGN KEY(project_id,downstream_task_id) REFERENCES tasks(project_id,id)
);
CREATE INDEX downstream ON task_dependencies(downstream_task_id);

-- Project writes take a project lock before allocating a stream cursor. Per-task seq_no is independent.
-- Private commands (e.g. pairing) have no task and never enter the SSE projection.
CREATE TABLE task_events (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), project_id uuid REFERENCES projects, task_id uuid, seq_no integer,
 stream_seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE, event_type text NOT NULL,
 actor_user_id uuid REFERENCES users, actor_agent_id uuid REFERENCES agents, idempotency_key text,
 request_hash text, response_json jsonb, payload_json jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(project_id,task_id) REFERENCES tasks(project_id,id), UNIQUE(task_id,seq_no),
 CHECK(task_id IS NULL OR (project_id IS NOT NULL AND seq_no IS NOT NULL)),
 CHECK(idempotency_key IS NULL OR (actor_user_id IS NOT NULL AND request_hash IS NOT NULL))
);
CREATE UNIQUE INDEX command_once ON task_events(actor_user_id,idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX project_stream ON task_events(project_id,stream_seq);
CREATE TABLE attempts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), task_id uuid NOT NULL REFERENCES tasks, generation integer NOT NULL CHECK(generation>0),
 agent_id uuid REFERENCES agents, device_id uuid, external_session_id text, work_dir_key text, auth_version integer,
 resume_from uuid REFERENCES attempts, instruction text, status text NOT NULL
 CHECK(status IN ('queued','running','waiting','stopping','stopped','completed','failed')),
 lease_expires_at timestamptz, stop_requested_at timestamptz, stop_confirmed_at timestamptz, stop_proof_json jsonb,
 external_job_id text, created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(task_id,id), CHECK(status<>'stopped' OR (stop_confirmed_at IS NOT NULL AND stop_proof_json IS NOT NULL))
);
CREATE UNIQUE INDEX active_attempt ON attempts(task_id,generation) WHERE status IN ('queued','running','waiting','stopping');
CREATE INDEX device_inbox ON attempts(agent_id,status,created_at);
CREATE INDEX pending_stops ON attempts(device_id) WHERE status='stopping';
CREATE TABLE deliveries (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), task_id uuid NOT NULL REFERENCES tasks, round integer NOT NULL CHECK(round>0),
 attempt_id uuid NOT NULL, summary text NOT NULL, evidence_manifest_json jsonb NOT NULL
 CHECK(jsonb_typeof(evidence_manifest_json)='array' AND jsonb_array_length(evidence_manifest_json)>0),
 review_decision text NOT NULL DEFAULT 'pending' CHECK(review_decision IN ('pending','approved','rejected')),
 review_comment text, reviewer_id uuid REFERENCES users, reviewed_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(task_id,round), FOREIGN KEY(task_id,attempt_id) REFERENCES attempts(task_id,id),
 CHECK((review_decision='pending' AND reviewer_id IS NULL AND reviewed_at IS NULL)
    OR (review_decision<>'pending' AND reviewer_id IS NOT NULL AND reviewed_at IS NOT NULL))
);
CREATE FUNCTION guard_delivery() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' OR OLD.review_decision<>'pending' OR NEW.review_decision='pending'
    OR (NEW.id,NEW.task_id,NEW.round,NEW.attempt_id,NEW.summary,NEW.evidence_manifest_json,NEW.created_at)
    IS DISTINCT FROM (OLD.id,OLD.task_id,OLD.round,OLD.attempt_id,OLD.summary,OLD.evidence_manifest_json,OLD.created_at)
 THEN RAISE EXCEPTION 'immutable delivery' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER delivery_once BEFORE DELETE OR UPDATE ON deliveries FOR EACH ROW EXECUTE FUNCTION guard_delivery();
CREATE TABLE approvals (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), project_id uuid NOT NULL REFERENCES projects, task_id uuid NOT NULL,
 generation integer NOT NULL, kind text NOT NULL CHECK(kind IN ('code_write','gpu')),
 scope_json jsonb NOT NULL, scope_hash text NOT NULL, status text NOT NULL DEFAULT 'pending'
 CHECK(status IN ('pending','approved','denied','used','revoked','expired')),
 requester_id uuid NOT NULL REFERENCES users, approver_id uuid REFERENCES users,
 decision_reason text, external_op_id text UNIQUE, expires_at timestamptz NOT NULL, decided_at timestamptz,
 FOREIGN KEY(project_id,task_id) REFERENCES tasks(project_id,id)
);
CREATE INDEX approvals_by_task ON approvals(task_id,generation,status);
CREATE TABLE file_comments (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), project_id uuid NOT NULL REFERENCES projects,
 parent_comment_id uuid, source_type text NOT NULL CHECK(source_type IN ('github','server_dir','agent_dir')),
 source_ref text NOT NULL, commit_sha text, file_path text NOT NULL, anchor_json jsonb,
 mark_hidden boolean NOT NULL DEFAULT false, body text, author_id uuid NOT NULL REFERENCES users, deleted_at timestamptz,
 linked_task_id uuid, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(project_id,id), FOREIGN KEY(project_id,parent_comment_id) REFERENCES file_comments(project_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(project_id,linked_task_id) REFERENCES tasks(project_id,id) ON DELETE RESTRICT
);
CREATE INDEX comments_by_path ON file_comments(project_id,file_path,commit_sha);
CREATE INDEX comment_replies ON file_comments(parent_comment_id);
CREATE TABLE audit_logs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), project_id uuid REFERENCES projects, actor_user_id uuid REFERENCES users,
 actor_agent_id uuid REFERENCES agents, action text NOT NULL, target_type text NOT NULL, target_id uuid,
 before_version integer, after_version integer, meta_json jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_project ON audit_logs(project_id,created_at);
CREATE FUNCTION block_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'operation prohibited' USING ERRCODE='23514'; END $$;
CREATE TRIGGER audit_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON audit_logs FOR EACH STATEMENT EXECUTE FUNCTION block_mutation();
CREATE TRIGGER comment_soft_delete BEFORE DELETE ON file_comments FOR EACH ROW EXECUTE FUNCTION block_mutation();
