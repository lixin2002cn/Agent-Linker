import { browseDisk, permitted } from '@linker/contracts/disk'
import {
  fileRef,
  fileSettings,
  id,
  alias,
  sharedDir,
  type Source,
  type FileIndex,
  type FileRef,
  type BrowseRequest,
} from '@linker/contracts'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import {
  ApiError,
  audit,
  check,
  command,
  hash,
  member,
  type Context,
  type Actor,
  type Db,
} from './db.ts'
import { binding, validate, guardLegacySourceChange, repositoryDigest } from './github.ts'
import { configureFeishu } from './feishu.ts'
import { P, params, projectId, requestCommand } from './projects.ts'
import { repository, exact, gitFile, graph } from './git.ts'
import type { RemoteBrowse } from './browse.ts'
import { deliveryFiles, type FileResult } from './delivery-files.ts'
import { serverScopeRoutes } from './server-scope.ts'
import { spaceFile, spaceRoutes, spaceSources } from './spaces.ts'

type Mount = BrowseRequest['mount'] & { share_id?: string }
type Grant = { device: string; work: string | null; mount: Mount }
type Query = Db | Context['pool']
export async function sources(c: Context, db: Query, p: string, actor: Actor) {
  const role = await member(db, actor, p)
  const {
    rows: [project],
  } = await db.query(
    `SELECT allow_html_scripts,allow_file_download,repo_full_name,git_source,server_dirs_json,default_branch,settings_version,
       EXISTS(SELECT FROM tasks t JOIN deliveries d ON d.task_id=t.id WHERE t.project_id=$1) AS delivered
       FROM projects WHERE id=$1`,
    [p],
  )
  check(project, 'not_found')
  const { allow_html_scripts, allow_file_download, git_source, repo_full_name, server_dirs_json } =
    project
  const catalog = c.fileSources?.[p] ?? { git: {}, github: [], server: {} }
  const list: Source[] = []
  const grants = new Map<string, Grant>()
  const repo = git_source ?? repo_full_name
  const active = repo ? await binding(db, p) : undefined
  const readable = active
    ? repo === active.full_name &&
      (await validate(c, db, active, actor).then(
        () => true,
        () => false,
      ))
    : git_source
      ? Object.hasOwn(catalog.git, repo)
      : catalog.github.includes(repo)
  if (repo && readable)
    list.push({
      source_type: 'github',
      source_ref: repo,
      label: repo,
      allow_download: allow_file_download,
      online: true,
    })
  for (const name of server_dirs_json)
    if (Object.hasOwn(catalog.server, name))
      list.push({
        source_type: 'server_dir',
        source_ref: name,
        label: name,
        allow_download: allow_file_download,
        online: true,
      })
  // A name in deployment configuration can be repointed without editing
  // the project. Persist only a digest of that mapping, never the local path.
  if (list.length) {
    const selected = list.map((s) => ({
      kind: s.source_type,
      ref: s.source_ref,
      digest:
        s.source_type === 'github' && active && !git_source
          ? repositoryDigest(active)
          : hash(
              JSON.stringify(
                s.source_type === 'server_dir'
                  ? ['dir', catalog.server[s.source_ref]]
                  : git_source
                    ? ['git', catalog.git[s.source_ref]]
                    : ['github', s.source_ref.toLowerCase()],
              ),
            ),
    }))
    const bindings = await db.query(
      `SELECT x.kind,x.ref,resolve_file_binding($1,x.kind,x.ref,x.digest) binding_id,
         EXISTS (SELECT FROM file_source_bindings h WHERE h.project_id=$1 AND h.source_type=x.kind
           AND h.source_ref=x.ref AND (h.retired_at IS NOT NULL OR h.origin_digest<>x.digest)) reused
       FROM jsonb_to_recordset($2::jsonb) x(kind text,ref text,digest text)`,
      [p, JSON.stringify(selected)],
    )
    for (const row of bindings.rows) {
      const item = list.find((s) => s.source_type === row.kind && s.source_ref === row.ref)
      check(item && row.binding_id, 'forbidden')
      item.binding_id = row.binding_id
      item.reused = row.reused
    }
  }
  const { rows } = await db.query(
    `SELECT a.id,a.device_id,a.name,a.status,u.github_login,pa.shared_dirs_json,pa.auth_version,pa.work_dir_alias
    FROM project_agents pa JOIN agents a ON pa.agent_id=a.id JOIN project_members pm ON pm.project_id=pa.project_id AND pm.user_id=a.owner_id
    JOIN users u ON u.id=a.owner_id
    WHERE pa.project_id=$1 AND pa.enabled AND a.deleted_at IS NULL AND a.mode='connector' ORDER BY a.name,a.id`,
    [p],
  )
  for (const a of rows)
    for (const mount of a.shared_dirs_json as Mount[]) {
      const ref = [a.id, mount.alias, mount.share_id ?? a.auth_version].join(':')
      grants.set(ref, { device: a.device_id, work: a.work_dir_alias, mount })
      list.push({
        source_type: 'agent_dir',
        source_ref: ref,
        binding_id: mount.share_id,
        agent_id: a.id,
        auth_version: a.auth_version,
        label: a.name + ' · @' + a.github_login + ' · ' + a.id.slice(0, 8) + ' / ' + mount.alias,
        allow_download: allow_file_download && mount.allow_download,
        online: a.status === 'online' && !!a.device_id,
      })
    }
  if (project.delivered)
    list.push({
      source_type: 'delivery',
      source_ref: 'deliveries',
      binding_id: p,
      label: '交付证据',
      allow_download: allow_file_download,
      online: true,
    })
  list.push(...(await spaceSources(db, p, actor, allow_file_download)))
  const index: FileIndex = {
    sources: list,
    allow_file_download,
    allow_html_scripts,
    default_branch: project.default_branch,
  }
  if (['owner', 'admin'].includes(role))
    index.settings = {
      settings_version: project.settings_version,
      git_source,
      repo_full_name,
      server_dirs_json,
      git: Object.keys(catalog.git),
      github: catalog.github,
      server: Object.keys(catalog.server),
    }
  return { index, grants, catalog, branch: project.default_branch as string | null }
}
export function authorized(
  index: FileIndex,
  ref: Pick<FileRef, 'source_type' | 'source_ref' | 'binding_id'>,
  download = false,
) {
  const source = index.sources.find(
    (s) => s.source_type === ref.source_type && s.source_ref === ref.source_ref,
  )
  check(source && (ref.binding_id === undefined || ref.binding_id === source.binding_id), 'forbidden')
  if ('file_path' in ref) check(permitted(ref as FileRef), 'forbidden')
  if (download) check(source.allow_download, 'forbidden')
  return source
}
export function queryRef(input: unknown) {
  const { file_path, path, ...rest } = z
    .looseObject({ file_path: z.string().optional(), path: z.string().optional() })
    .parse(input)
  check(!path || !file_path || path === file_path, 'forbidden')
  const ref = fileRef.parse({ ...rest, file_path: file_path ?? path ?? '' })
  check(permitted(ref), 'forbidden')
  return ref
}
export class Files {
  async recheck(p: string, actor: Actor, db: Db, ref: FileRef, download = false) {
    return authorized((await sources(this.c, db, p, actor)).index, ref, download)
  }
  constructor(
    readonly c: Context,
    private remote: RemoteBrowse,
  ) {}
  async probe(p: string, actor: Actor, aid: string, input: unknown) {
    check(!actor.agent && !actor.device, 'forbidden')
    const { mount, work_dir_alias } = z
      .strictObject({ mount: sharedDir, work_dir_alias: alias.nullable() })
      .parse(input)
    const { pool } = this.c
    await member(pool, actor, p)
    const {
      rows: [agent],
    } = await pool.query(
      `SELECT a.device_id,a.status,a.capabilities_json,pa.auth_version FROM agents a
        LEFT JOIN project_agents pa ON pa.agent_id=a.id AND pa.project_id=$1
        WHERE a.id=$2 AND a.owner_id=$3 AND a.mode='connector' AND a.deleted_at IS NULL`,
      [p, aid, actor.user],
    )
    check(agent, 'forbidden')
    if (!agent.device_id || agent.status !== 'online' || !agent.capabilities_json.directory_probe)
      return { status: 'unverified' }
    let status = 'available'
    try {
      await this.remote(agent.device_id, {
        type: 'browse',
        operation: 'list',
        probe: true,
        request_id: crypto.randomUUID(),
        agent_id: aid,
        project_id: p,
        auth_version: agent.auth_version ?? 1,
        file_path: '',
        work_dir_alias,
        mount: { ...mount, allow_download: false },
      })
    } catch (e) {
      if (!(e instanceof ApiError)) throw e
      status = e.code === 'not_found' ? 'missing' : e.code === 'forbidden' ? 'unreadable' : 'unverified'
    }
    await member(pool, actor, p)
    return { status }
  }
  async load(p: string, actor: Actor, ref: FileRef, op: 'list' | 'read' | 'download' = 'read') {
    const { c } = this
    const { index, grants, catalog, branch } = await sources(c, c.pool, p, actor)
    const source = authorized(index, ref, op === 'download')
    const { source_type: type, source_ref: key, file_path: path } = ref
    check(op === 'list' || path)
    check(type === 'github' || !ref.commit_sha)
    let commit_sha: string | null = null
    let result: FileResult
    if (type === 'github') {
      const dir = await repository(c, p, key)
      if (!ref.commit_sha && branch) {
        const selected = (await graph(dir, 1, 1)).branches.find((b) => b.name === branch)
        check(selected, 'file_not_in_commit')
        commit_sha = await exact(dir, selected.sha)
      } else commit_sha = await exact(dir, ref.commit_sha)
      result = await gitFile(dir, commit_sha, path, op)
    } else if (type === 'space') {
      result = await spaceFile(c.pool, p, key, path, op === 'list')
    } else if (type === 'delivery') {
      result = await deliveryFiles(c, p, path, op)
    } else if (type === 'server_dir') {
      try {
        result = await browseDisk(catalog.server[key], path, op)
      } catch (e) {
        throw new ApiError((e as { statusCode: number }).statusCode === 413 ? 'too_large' : 'forbidden')
      }
    } else {
      const grant = grants.get(key)!
      check(source.online && grant.device, 'unavailable')
      result = await this.remote(grant.device, {
        type: 'browse',
        operation: op,
        request_id: crypto.randomUUID(),
        agent_id: source.agent_id!,
        auth_version: source.auth_version!,
        project_id: p,
        work_dir_alias: grant.work,
        mount: grant.mount,
        file_path: path,
      })
    }
    // Also filter listings from older paired Connectors and preserve delivery ordinals.
    if (result.entries)
      result.entries = result.entries.filter(({ name }) =>
        permitted({ source_type: type, file_path: path ? path + '/' + name : name }),
      )
    // A grant or device can be withdrawn while Git, disk or a remote read is pending.
    const now = await sources(c, c.pool, p, actor)
    const live = authorized(now.index, ref, op === 'download')
    check(
      live.binding_id === source.binding_id &&
        live.auth_version === source.auth_version &&
        now.grants.get(key)?.device === grants.get(key)?.device,
      'forbidden',
    )
    if (type === 'space' && op!=='list') check((await c.pool.query(
      'SELECT FROM space_files WHERE project_id=$1 AND space_id=$2 AND file_path=$3 AND content_sha256=$4 AND withdrawn_at IS NULL',
      [p,key,path,result.content_sha256])).rowCount,'not_found')
    if (type === 'agent_dir') check(live.online, 'unavailable')
    if (type === 'github' && !ref.commit_sha) check(now.branch === branch, 'file_changed')
    if (ref.content_sha256) check(ref.content_sha256 === result.content_sha256, 'file_changed')
    return {
      result,
      ref: { ...ref, commit_sha, binding_id: source.binding_id, content_sha256: result.content_sha256 },
      source: live,
      index: now.index,
    }
  }
}
export function sourceRoutes(app: FastifyInstance, files: Files) {
  spaceRoutes(app, files)
  serverScopeRoutes(app,files)
  const { c } = files
  app.post(P + '/agents/:id/directory-check', (req) =>
    files.probe(projectId(req), req.actor, id.parse(params(req).id), req.body),
  )
  app.patch(P, async (req) => {
    const p = projectId(req)
    check(['owner', 'admin'].includes(await member(c.pool, req.actor, p)), 'forbidden')
    const cmd = requestCommand(req, p)
    return command(c, cmd, async (db, role) => {
      check(['owner', 'admin'].includes(role), 'forbidden')
      const input = fileSettings.parse(req.body)
      await configureFeishu(c, db, p, input)
      const { index, catalog } = await sources(c, db, p, req.actor)
      const settings = index.settings!
      if (cmd.version !== undefined)
        check(settings.settings_version === cmd.version, 'stale_version', settings.settings_version)
      const git =
        input.git_source === undefined
          ? input.repo_full_name
            ? null
            : settings.git_source
          : input.git_source
      const remote =
        input.repo_full_name === undefined
          ? input.git_source
            ? null
            : settings.repo_full_name
          : input.repo_full_name
      check(!git || !remote)
      if (git && input.git_source) check(Object.hasOwn(catalog.git, git), 'forbidden')
      if (remote && input.repo_full_name) check(catalog.github.includes(remote), 'forbidden')
      if (input.git_source !== undefined || input.repo_full_name !== undefined) {
        check(cmd.version === settings.settings_version, 'stale_version', settings.settings_version)
        if (git !== settings.git_source || remote !== settings.repo_full_name) {
          check(!(await binding(db, p)), 'forbidden')
          await guardLegacySourceChange(db, p)
        }
      }
      const dirs = input.server_dirs_json ?? settings.server_dirs_json
      check(
        new Set(dirs).size === dirs.length && dirs.every((k) => Object.hasOwn(catalog.server, k)),
        'forbidden',
      )
      const {
        rows: [out],
      } = await db.query(
        `UPDATE projects SET git_source=$2,repo_full_name=$3,server_dirs_json=$4,
        allow_html_scripts=coalesce($5,allow_html_scripts),allow_file_download=coalesce($6,allow_file_download) WHERE id=$1
        RETURNING id,git_source,repo_full_name,server_dirs_json,allow_html_scripts,allow_file_download,feishu_enabled,feishu_webhook_url IS NOT NULL feishu_configured,feishu_signing_secret IS NOT NULL feishu_signed`,
        [p, git, remote, JSON.stringify(dirs), input.allow_html_scripts, input.allow_file_download],
      )
      await db.query(
        "INSERT INTO task_events(project_id,event_type,actor_user_id) VALUES($1,'files.changed',$2)",
        [p, req.actor.user],
      )
      await audit(db, req.actor, p, 'files.changed', 'project', p)
      return out
    })
  })
  app.get(P + '/files', async (req) => {
    const p = projectId(req)
    const { index } = await sources(c, c.pool, p, req.actor)
    if (!Object.keys(req.query as object).length) return index
    const ref = queryRef(req.query)
    const view = await files.load(p, req.actor, ref, 'list')
    const entries = view.result.entries!
    if (ref.source_type !== 'delivery')
      entries.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name, 'zh-CN'))
    return { ...view.index, entries, commit_sha: view.ref.commit_sha, delivery: view.result.delivery }
  })
  app.get(P + '/git/graph', async (req) => {
    const p = projectId(req)
    const { index } = await sources(c, c.pool, p, req.actor)
    const q = z
      .object({
        page: z.coerce.number().int().positive().max(100000).default(1),
        limit: z.coerce.number().int().positive().max(100).default(30),
        file_path: z.string().max(2048).optional(),
        source_ref: z.string().optional(),
        binding_id: id.optional(),
        refresh: z.enum(['1', '0', 'true', 'false']).optional(),
      })
      .parse(req.query)
    const source = index.sources.find((s) => s.source_type === 'github')
    check(source && (!q.source_ref || q.source_ref === source.source_ref), 'not_found')
    check(!q.binding_id || q.binding_id === source.binding_id, 'forbidden')
    const dir = await repository(c, p, source.source_ref, q.refresh === '1' || q.refresh === 'true')
    const data = await graph(dir, q.page, q.limit, q.file_path)
    authorized((await sources(c, c.pool, p, req.actor)).index, source)
    return data
  })
}
