-- Existing credentials keep the task API they were issued for. Workspace access
-- requires the owner to issue a replacement with an explicit scope.
ALTER TABLE agents ADD COLUMN IF NOT EXISTS mcp_access text NOT NULL DEFAULT 'legacy'
  CHECK (mcp_access IN ('legacy','read','collaborate'));
