-- Do not copy file contents into task events, activity views or MCP receipts.
CREATE TABLE IF NOT EXISTS code_proposals (
  approval_id uuid PRIMARY KEY REFERENCES approvals,
  proposal_sha256 text NOT NULL CHECK(proposal_sha256 ~ '^[0-9a-f]{64}$'),
  diff_sha256 text NOT NULL CHECK(diff_sha256 ~ '^[0-9a-f]{64}$'),
  changes jsonb NOT NULL CHECK(jsonb_typeof(changes)='array'),
  patches jsonb NOT NULL CHECK(jsonb_typeof(patches)='array'),
  requester_membership_id uuid NOT NULL REFERENCES project_memberships,
  requester_agent_id uuid REFERENCES agents
);
ALTER TABLE code_proposals ADD COLUMN IF NOT EXISTS agent_auth_version integer;
CREATE OR REPLACE TRIGGER proposal_immutable BEFORE UPDATE OR DELETE ON code_proposals
 FOR EACH ROW EXECUTE FUNCTION block_mutation();
CREATE OR REPLACE TRIGGER proposal_no_truncate BEFORE TRUNCATE ON code_proposals
 FOR EACH STATEMENT EXECUTE FUNCTION block_mutation();
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS proposal_sha256 text CHECK(proposal_sha256 ~ '^[0-9a-f]{64}$');
CREATE OR REPLACE TRIGGER approval_proposal_immutable BEFORE UPDATE OF proposal_sha256 ON approvals
 FOR EACH ROW WHEN (NEW.proposal_sha256 IS DISTINCT FROM OLD.proposal_sha256) EXECUTE FUNCTION block_mutation();
