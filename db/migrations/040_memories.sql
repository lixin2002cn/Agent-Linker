-- A saved excerpt is bound to one immutable source version. No source text is
-- copied to command receipts, audit records or execution history.
CREATE TABLE IF NOT EXISTS memories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects,
  creator uuid NOT NULL,
  scope text NOT NULL CHECK(scope IN ('project','room','task','private')),
  task_id uuid, chat_id uuid REFERENCES chat_messages(id) ON DELETE CASCADE,
  event_id uuid REFERENCES task_events(id) ON DELETE CASCADE,
  source_version integer CHECK(source_version>0),
  room_members uuid[], room_grants uuid[],
  body text NOT NULL CHECK(length(body) BETWEEN 1 AND 1500),
  version integer NOT NULL DEFAULT 1 CHECK(version>0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(project_id,creator) REFERENCES project_memberships(project_id,id),
  FOREIGN KEY(project_id,task_id) REFERENCES tasks(project_id,id) ON DELETE CASCADE,
  CHECK((scope='task')=(task_id IS NOT NULL)),
  CHECK((scope='room')=(room_members IS NOT NULL AND room_grants IS NOT NULL)),
  CHECK(chat_id IS NULL OR scope IN ('room','private')),
  CHECK(event_id IS NULL OR scope='task'),
  CHECK((source_version IS NULL)=(chat_id IS NULL AND event_id IS NULL))
);
ALTER TABLE memories ADD COLUMN IF NOT EXISTS enabled boolean NOT NULL DEFAULT true;
CREATE INDEX IF NOT EXISTS memories_scope ON memories(project_id,scope,updated_at DESC);
CREATE INDEX IF NOT EXISTS memories_chat ON memories(chat_id) WHERE chat_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS memories_event ON memories(event_id) WHERE event_id IS NOT NULL;

-- Freeze selection on the first offer. An edited/deleted entry revokes old
-- packets, including a previous turn still available to native CLI resume.
ALTER TABLE answer_runs ADD COLUMN IF NOT EXISTS memory_ids uuid[] NOT NULL DEFAULT '{}';
ALTER TABLE attempts ADD COLUMN IF NOT EXISTS memory_ids uuid[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS memory_stale boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS memory_attempts ON attempts USING gin(memory_ids);
CREATE INDEX IF NOT EXISTS memory_answers ON answer_runs USING gin(memory_ids)
  WHERE status IN ('queued','running');

CREATE OR REPLACE FUNCTION invalidate_memory_packets() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE answer_runs SET status='stopping',question='',context='',lease_expires_at=NULL,
    stop_requested_at=clock_timestamp()
    WHERE status IN ('queued','running') AND memory_ids @> ARRAY[OLD.id];
  UPDATE attempts SET memory_stale=true WHERE memory_ids @> ARRAY[OLD.id];
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER changed_memory AFTER UPDATE OR DELETE ON memories
  FOR EACH ROW EXECUTE FUNCTION invalidate_memory_packets();

CREATE OR REPLACE FUNCTION forget_edited_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='chat_messages' THEN
    DELETE FROM memories WHERE chat_id=OLD.id;
  ELSE
    DELETE FROM memories WHERE event_id=OLD.id;
  END IF;
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER forget_chat_memory AFTER UPDATE OF version,body,deleted_at ON chat_messages
  FOR EACH ROW EXECUTE FUNCTION forget_edited_source();
CREATE OR REPLACE TRIGGER forget_task_memory AFTER UPDATE OF payload_json ON task_events
  FOR EACH ROW WHEN (OLD.event_type='message' AND OLD.payload_json IS DISTINCT FROM NEW.payload_json)
  EXECUTE FUNCTION forget_edited_source();

-- The audience of a public reply has grown. No previously offered packet
-- containing group-only history can still be published to the whole room.
CREATE OR REPLACE FUNCTION restrict_room_memories() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE answer_runs x SET status='stopping',question='',context='',lease_expires_at=NULL,
    stop_requested_at=clock_timestamp()
    WHERE x.project_id=NEW.project_id AND x.status IN ('queued','running')
      AND EXISTS (SELECT FROM memories m WHERE m.id=ANY(x.memory_ids) AND m.scope='room');
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER restrict_memories_on_join AFTER INSERT ON project_members
  FOR EACH ROW EXECUTE FUNCTION restrict_room_memories();

-- Shared by the human and dispatch read paths. A stale reference fails closed
-- even if its invalidation trigger did not run (for instance after a restore).
CREATE OR REPLACE VIEW live_memories AS
  SELECT m.id,m.project_id,m.creator,m.scope,m.task_id,m.chat_id,m.event_id,m.source_version,
    m.room_members,m.room_grants,m.body,m.version,m.created_at,m.updated_at,
    c.room_id, coalesce(c.seq,e.seq_no)::float8 source_seq,
    coalesce(c.author_label,e.actor_label) source_author,
    coalesce(c.body,e.payload_json->>'message',d.summary) source_body,m.enabled
  FROM memories m JOIN projects p ON p.id=m.project_id AND p.archived_at IS NULL
  LEFT JOIN chat_messages c ON c.id=m.chat_id AND c.project_id=m.project_id
    AND c.version=m.source_version AND c.deleted_at IS NULL
  LEFT JOIN task_events e ON e.id=m.event_id AND e.project_id=m.project_id AND e.task_id=m.task_id
    AND e.event_type IN ('message','delivered') AND NOT (e.payload_json ? 'deleted')
    AND coalesce(e.payload_json->>'revision','1')=m.source_version::text
  LEFT JOIN deliveries d ON d.task_id=e.task_id AND e.event_type='delivered'
    AND d.round::text=e.payload_json->>'round'
  WHERE (m.event_id IS NULL OR e.id IS NOT NULL)
    AND (m.chat_id IS NULL OR
      (m.scope='room' AND EXISTS (SELECT FROM project_rooms r WHERE r.project_id=m.project_id AND r.id=c.room_id))
      OR (m.scope='private' AND EXISTS (SELECT FROM private_threads h WHERE h.project_id=m.project_id
        AND h.id=c.room_id AND h.membership_id=m.creator)));
