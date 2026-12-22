import type { Agent, Member } from '@linker/contracts'

export function memberLabel(member: Pick<Member, 'display_name' | 'github_login'>) {
  return member.display_name + ' · @' + member.github_login
}

type AgentIdentity = Pick<Agent, 'name' | 'id' | 'github_login' | 'owner_id'>

export function agentLabel(agent: AgentIdentity, roster: AgentIdentity[]) {
  const name = agent.name + (agent.github_login ? ' · @' + agent.github_login : '')
  const similar = roster.filter(
    (a) => a.id !== agent.id && a.name === agent.name && a.github_login === agent.github_login,
  )
  if (!similar.length) return name
  let digits = 6
  while (digits < agent.id.length && similar.some((a) => a.id.startsWith(agent.id.slice(0, digits))))
    digits++
  return name + ' · #' + agent.id.slice(0, digits)
}
