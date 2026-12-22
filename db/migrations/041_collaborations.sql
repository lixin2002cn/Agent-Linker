-- One immutable delegation budget per root. The attempt reference is filled
-- in the same transaction that creates the DAG and queues its synthesis.
CREATE TABLE IF NOT EXISTS task_collaborations (
  project_id uuid NOT NULL,
  root_task_id uuid PRIMARY KEY,
  requester_membership_id uuid NOT NULL,
  max_tasks integer NOT NULL CHECK(max_tasks BETWEEN 1 AND 8),
  roster jsonb NOT NULL CHECK(jsonb_typeof(roster)='array' AND jsonb_array_length(roster) BETWEEN 2 AND 9),
  plan_attempt_id uuid UNIQUE,
  FOREIGN KEY(project_id,root_task_id) REFERENCES tasks(project_id,id),
  FOREIGN KEY(project_id,requester_membership_id) REFERENCES project_memberships(project_id,id),
  FOREIGN KEY(root_task_id,plan_attempt_id) REFERENCES attempts(task_id,id)
);
-- A retry must retain the original phase, ordered choices and budget.
ALTER TABLE attempts ADD COLUMN IF NOT EXISTS collaboration jsonb;
