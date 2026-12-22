import type { Session } from './harness.ts'

// Exercise the same revision and preview flow as the project settings dialog.
export async function grantChange(
  user: Session,
  project: string,
  input: { agent_id: string; work_dir_alias?: string; shared_dirs_json?: object[] },
  revoke = false,
) {
  const path = project + '/agents'
  const endpoint = path + '/' + input.agent_id
  const { auth_version, enabled, grant_revision } = await user.get(endpoint + '/grant')
  const intent = revoke ? 'revoke' : enabled ? 'edit' : auth_version ? 'reauthorize' : 'join'
  const body = { ...input, grant_revision, intent }
  const { impact_hash } = await user.post(path + '/preview', body, auth_version)
  return user.request(
    revoke ? 'DELETE' : 'POST',
    revoke ? endpoint : path,
    { ...body, impact_hash },
    auth_version,
  )
}
