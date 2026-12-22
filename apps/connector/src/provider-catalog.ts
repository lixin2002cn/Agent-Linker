import { modelId, reasoningEffort, type Capabilities, type ModelCatalog } from '@linker/contracts'
import { agySettings } from './antigravity.ts'
import { piKeys } from './pi.ts'

export type Option = ModelCatalog['models'][number] & { image?: boolean; primary?: boolean }
type Kind = Capabilities['kind']

// Use only the isolated, offline catalogs. Provider placeholders select the
// installed model tables without giving the listing process any credentials.
export function providerOptions(
  kind: Kind,
  version: string,
  help: string,
  list: (args: string[], placeholders: string[]) => string,
): Option[] {
  const options: Option[] = []
  function add(id: string, image: boolean, efforts: string[] = []) {
    if (
      options.length >= 100 ||
      !modelId.safeParse(id).success ||
      /\.\.|\/\//.test(id) ||
      options.some((m) => m.id === id)
    )
      return
    options.push({ id, label: id.slice(0, 120), efforts, default_effort: null, image })
  }
  if (!/--model\b/.test(help)) return options
  if (
    kind === 'claude' &&
    /^2\.1\.\d+ \(Claude Code\)$/.test(version) &&
    /--input-format\b/.test(help) &&
    help.includes('stream-json')
  ) {
    // Claude's print interface has no account model listing. Only the named
    // vision families supported by this interface; never infer custom aliases.
    for (const id of [
      'sonnet',
      'opus',
      'haiku',
      'claude-sonnet-4-6',
      'claude-opus-4-6',
      'claude-haiku-4-5',
    ])
      add(id, true)
  }
  if (
    kind === 'gemini' &&
    /^0\.74\.\d+$/.test(version) &&
    help.includes('--list-models') &&
    /--acp\b/.test(help)
  ) {
    for (const line of list(['--list-models'], ['GEMINI_API_KEY']).split('\n')) {
      const id = /^(gemini-[\w.-]+) \(/.exec(line)?.[1]
      if (id)
        add(
          id,
          /^gemini-(?:2\.5|3(?:\.\d+)?)-(?:pro|flash)(?:-lite)?(?:-preview)?(?:-customtools)?$/.test(id),
        )
    }
  }
  if (
    kind === 'pi' &&
    /^1\.(?:1\d|[2-9]\d)\.\d+$/.test(version) &&
    help.includes('--list-models') &&
    help.includes('@image.png')
  ) {
    const keys = piKeys.filter((k) => process.env[k]?.trim())
    const rows = list(
      [
        '--offline',
        '--no-approve',
        '--no-tools',
        '--no-mcp',
        '--no-extensions',
        '--no-skills',
        '--no-context-files',
        '--no-prompt-templates',
        '--no-themes',
        '--list-models',
      ],
      keys,
    )
    if (!/^provider\s+model\s+context\s+max-out\s+thinking\s+images\s*$/m.test(rows)) return []
    for (const line of rows.split('\n')) {
      const parts = line.trim().split(/\s+/)
      if (parts.length !== 6 || !['yes', 'no'].includes(parts[5])) continue
      // Pi's table indicates thinking availability, not the supported levels.
      add(parts[0] + '/' + parts[1], parts[5] === 'yes')
    }
  }
  if (kind === 'opencode' && /^1\.(?:19|[2-9]\d)\.\d+$/.test(version) && /--file\b/.test(help)) {
    const rows = list(['models', 'openai', '--verbose'], ['OPENAI_API_KEY'])
    for (const [, id, json] of rows.matchAll(/^(openai\/[\w.-]+)\r?\n(\{[\s\S]*?^\})/gm)) {
      const row = JSON.parse(json)
      const caps = row?.capabilities
      if (
        row?.providerID !== 'openai' ||
        id !== 'openai/' + row.id ||
        row.status !== 'active' ||
        !caps?.input?.text ||
        !caps.output?.text
      )
        continue
      const efforts =
        help.includes('--variant') && caps.reasoning === true
          ? Object.keys(row.variants ?? {})
              .filter(
                (k) => reasoningEffort.safeParse(k).success && row.variants[k]?.reasoningEffort === k,
              )
              .slice(0, 16)
          : []
      add(id, caps.attachment === true && caps.input.image === true, efforts)
    }
  }
  // agy 1.6's stream-json protocol rejects non-text blocks. Its ACP host
  // also forwards images to a different model for automatic title generation.
  if (kind === 'antigravity' && /^1\.6\.\d+$/.test(version) && /\bmodels\s+List/.test(help)) {
    const rows = list(['--settings', agySettings, 'models'], ['GEMINI_API_KEY'])
    const byModel = new Map<string, Set<string>>()
    for (const line of rows.split('\n')) {
      const id = /^(gemini-[\w.-]+)\s+Gemini /.exec(line)?.[1]
      if (!id) continue
      const mode = help.includes('--effort') && /^(.*)-(low|medium|high|xhigh|max)$/.exec(id)
      if (!mode) add(id, false)
      else {
        const levels = byModel.get(mode[1]) ?? new Set<string>()
        levels.add(mode[2])
        byModel.set(mode[1], levels)
      }
    }
    for (const [id, modes] of byModel)
      add(
        id,
        false,
        ['low', 'medium', 'high', 'xhigh', 'max'].filter((k) => modes.has(k)),
      )
  }
  return options
}
