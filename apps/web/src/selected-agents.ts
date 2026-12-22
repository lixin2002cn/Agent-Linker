import type { Agent } from '@linker/contracts'
import { agentLabel } from './identity-labels'

// This snapshot belongs to the local draft. Only the range is sent in ask/mentions.
type Binding = Pick<Agent, 'auth_version' | 'pairing_fingerprint'> & { roomRevision?: string | null }
export type Selection = { id: string; start: number; end: number; binding?: Binding }

export function bindRecipient(agent?: Agent, roomRevision?: string | null): Binding | undefined {
  if (!agent) return
  const { auth_version, pairing_fingerprint } = agent
  return { auth_version, pairing_fingerprint, roomRevision }
}

export function sameRecipient(pick: Selection, agent?: Agent, roomRevision?: string | null) {
  const saved = pick.binding
  return (
    !!saved &&
    !!agent &&
    pick.id === agent.id &&
    saved.auth_version === agent.auth_version &&
    saved.pairing_fingerprint === agent.pairing_fingerprint &&
    saved.roomRevision === roomRevision
  )
}

export function changedRecipients(picks: Selection[], agents: Agent[]) {
  return picks.filter(
    (t) =>
      !sameRecipient(
        t,
        agents.find((a) => a.id === t.id),
      ),
  )
}

export function modelBindings(ids: string[], agents: Agent[]) {
  return [...new Set(ids)].sort().map((id) => {
    const a = agents.find((agent) => agent.id === id)
    return { id, auth_version: a?.auth_version, pairing_fingerprint: a?.pairing_fingerprint }
  })
}

export function canAnswer(agent?: Agent) {
  return (
    !!agent &&
    agent.mode === 'connector' &&
    agent.paired === true &&
    agent.capabilities_json.answers === true &&
    agent.capabilities_json.reliable_receipts === true
  )
}

export function replyStatus(agent: Agent) {
  if (!canAnswer(agent)) return '仅提及'
  if (!agent.accepting_tasks) return '暂停接单 · 可排队'
  return agent.status === 'online' ? '可回答' : '离线 · 可排队'
}

export function unavailableTarget(targets: Selection[], agents: Agent[]) {
  const names = targets.flatMap(({ id }) => {
    const a = agents.find((a) => a.id === id)
    return canAnswer(a) ? [] : [a ? agentLabel(a, agents) : '已移除的 Agent']
  })
  return names.length ? names.join('、') + ' 仅可提及。请移除后再提问，或仅发送留言。' : ''
}
function atBoundary(body: string, t: Selection, names: string[]) {
  if (/^[\p{L}\p{N}_-]/u.test(body.slice(t.end))) return false
  // Names can contain punctuation, e.g. Calc and Calc.v2. A completed longer
  // name must not retain the shorter recipient, or silently select a new one.
  return !names.some(
    (name) =>
      name.length + 1 > t.end - t.start &&
      body.startsWith('@' + name, t.start) &&
      !/^[\p{L}\p{N}_-]/u.test(body.slice(t.start + name.length + 1)),
  )
}

export function matchesPick(body: string, t: Selection, name?: string, names: string[] = []) {
  return (
    !!name &&
    Number.isInteger(t.start) &&
    Number.isInteger(t.end) &&
    t.start >= 0 &&
    t.end <= body.length &&
    body.slice(t.start, t.end) === '@' + name &&
    atBoundary(body, t, names)
  )
}

// Different owners can have identically named Agents. For a repeated substring
// use the actual post-edit caret, otherwise discard ambiguous bindings.
export function translatePicks<T extends Selection>(
  before: string,
  after: string,
  tags: T[],
  caret?: number,
  names: string[] = [],
): T[] {
  if (!tags.length || before === after) return tags
  let left = 0,
    right = 0
  const n = Math.min(before.length, after.length)
  while (left < n && before[left] === after[left]) left++
  while (right < n && before.at(-1 - right) === after.at(-1 - right)) right++
  const delta = after.length - before.length
  if (left + right > n) {
    const cut = caret === undefined ? -1 : caret - Math.max(0, delta)
    if (cut >= n - right && cut <= left) {
      left = cut
      right = n - cut
    } else {
      const earliest = n - right
      right = n - left
      left = earliest
    }
  }
  return tags
    .flatMap((t) =>
      t.end <= left
        ? [t]
        : t.start >= before.length - right
          ? [{ ...t, start: t.start + delta, end: t.end + delta }]
          : [],
    )
    .filter((t) => atBoundary(after, t, names))
}

export function pickAgent(
  before: string,
  after: string,
  tags: Selection[],
  id: string,
  start: number,
  end: number,
  agent?: Agent,
) {
  const retained = translatePicks(before, after, tags, end + 1).filter(
    (t) => t.end <= start || t.start >= end,
  )
  return [...retained, { id, start, end, binding: bindRecipient(agent) }]
}

export function recipients(body: string, tags: Selection[], mentions: { id: string }[]) {
  const trim = body.length - body.trimStart().length
  const endOfText = body.trimEnd().length
  const pending = new Set(mentions.map((m) => m.id))
  return tags.flatMap(({ id, start, end }) =>
    body[start] === '@' && end <= endOfText && pending.delete(id)
      ? [{ id, start: start - trim, end: end - trim }]
      : [],
  )
}

export function keptMentions<T extends { id: string }>(
  mentions: T[],
  before: Selection[],
  after: Selection[],
) {
  return mentions.filter((m) => !before.some((t) => t.id === m.id) || after.some((t) => t.id === m.id))
}
