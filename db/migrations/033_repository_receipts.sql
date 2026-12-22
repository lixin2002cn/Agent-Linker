-- The independent intent survives failure of the enclosing command. Preserve
-- numeric identities even if the site invitation/member is later removed.
ALTER TABLE repository_operations
  ADD COLUMN IF NOT EXISTS repo_id bigint,
  ADD COLUMN IF NOT EXISTS account_id bigint,
  ADD COLUMN IF NOT EXISTS invitation_id bigint,
  ADD COLUMN IF NOT EXISTS evidence jsonb,
  ADD COLUMN IF NOT EXISTS checked_by uuid REFERENCES users;
ALTER TABLE repository_collaborators
  ADD COLUMN IF NOT EXISTS observed_invitation_id bigint,
  ADD COLUMN IF NOT EXISTS observed_access text,
  ADD COLUMN IF NOT EXISTS review_hash text;
CREATE INDEX IF NOT EXISTS pending_repository_reviews ON repository_operations(project_id) WHERE state='review';

-- Older ledgers did not store numeric identities. Retain only unique evidence
-- from the same binding. Never infer an invite receipt from a login.
UPDATE repository_operations o SET repo_id=b.repo_id
 FROM repository_bindings b
 WHERE o.state='review' AND o.repo_id IS NULL AND o.operation<>'create'
   AND o.binding_id=b.id AND o.project_id=b.project_id;
UPDATE repository_operations o SET account_id=c.account_id
 FROM repository_collaborators c
 WHERE o.state='review' AND o.account_id IS NULL AND o.operation IN ('invite','revoke')
   AND o.binding_id=c.binding_id AND lower(o.target)=lower(c.login)
   AND NOT EXISTS (SELECT FROM repository_collaborators x WHERE x.binding_id=c.binding_id
                   AND lower(x.login)=lower(c.login) AND x.account_id<>c.account_id);

-- A pre-upgrade write permission was attributed by login alone. It needs a
-- fresh comparison before any further action, even when the old ID survives.
UPDATE repository_collaborators SET owned=false,status='review',
  last_error='请先核对当前 GitHub 权限及邀请来源。'
 WHERE owned AND status='granted' AND observed_access IS NULL;
