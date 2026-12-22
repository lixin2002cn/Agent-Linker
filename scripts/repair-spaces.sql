-- Run with psql -X -v ON_ERROR_STOP=1 -f scripts/repair-spaces.sql on a restored copy first.
BEGIN;
SELECT pg_advisory_xact_lock(114731001);
SELECT * FROM workspace_gaps ORDER BY project_id, membership_id;
SELECT prepare_member_space(project_id,membership_id) FROM workspace_gaps
  WHERE reason='missing_entry' ORDER BY project_id,membership_id;
SELECT * FROM workspace_gaps ORDER BY project_id, membership_id;
COMMIT;
