-- A declaration labels an existing share. It does not authorize an endpoint
-- or grant any new operation. Freshness is checked against the live grant.
CREATE TABLE IF NOT EXISTS agent_server_scopes (
  project_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  share_id uuid NOT NULL,
  owner_membership_id uuid NOT NULL REFERENCES project_memberships,
  auth_version integer NOT NULL,
  device_id uuid,
  version integer NOT NULL DEFAULT 1,
  declared boolean NOT NULL DEFAULT true,
  status text NOT NULL DEFAULT 'unverified' CHECK(status IN ('available','missing','unreadable','unverified')),
  checked_at timestamptz,
  PRIMARY KEY(project_id,agent_id,share_id),
  FOREIGN KEY(project_id,agent_id) REFERENCES project_agents
);
