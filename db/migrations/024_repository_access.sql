-- A GitHub authorization is independent of both OAuth sign-in and code writes.
-- Credentials live only in the deployment. Retiring a binding never deletes a repo.
CREATE TABLE IF NOT EXISTS repository_bindings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects,
  generation integer NOT NULL,
  repo_id bigint NOT NULL CHECK(repo_id>0),
  full_name text NOT NULL,
  principal bigint NOT NULL REFERENCES users(github_id),
  membership_id uuid NOT NULL REFERENCES project_memberships,
  created_here boolean NOT NULL DEFAULT false,
  private boolean NOT NULL,
  admin boolean NOT NULL,
  default_branch text NOT NULL,
  checked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  retired_at timestamptz,
  last_error text,
  UNIQUE(project_id,generation)
);
CREATE UNIQUE INDEX IF NOT EXISTS current_repository ON repository_bindings(project_id) WHERE retired_at IS NULL;

CREATE TABLE IF NOT EXISTS repository_collaborators (
  binding_id uuid NOT NULL REFERENCES repository_bindings,
  account_id bigint NOT NULL,
  login text NOT NULL,
  invitation_id bigint,
  status text NOT NULL CHECK(status IN ('pending','granted','external','revoked','failed','review')),
  owned boolean NOT NULL DEFAULT false,
  last_error text,
  checked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(binding_id,account_id)
);
-- Before issuing a GitHub write, record its intent on an independent
-- connection. No FK to the locked project row or uncommitted binding.
CREATE TABLE IF NOT EXISTS repository_operations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL,
  binding_id uuid,
  actor_id uuid NOT NULL REFERENCES users,
  operation text NOT NULL,
  target text NOT NULL,
  state text NOT NULL DEFAULT 'review' CHECK(state IN ('review','completed','failed','checked')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  checked_at timestamptz
);
