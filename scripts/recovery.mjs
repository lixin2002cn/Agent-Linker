// Trusted backups only. Each verification creates a new private database.
// Restores are kept offline and never replace, migrate or restart a service.
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, constants } from 'node:fs'
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  rm,
  rmdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  writeFile,
} from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { catalogSql, reconcile } from './backup-catalog.mjs'
import { captureSql, restrictSql } from './recovery-boundary.mjs'
process.umask(0o077)
const mode = process.env.BACKUP_MODE || 'compose'
const stamp = () => new Date().toISOString()
const ensure = (v, message) => {
  if (!v) throw Error(message)
}
const json = (v) => JSON.stringify(v, null, 2) + '\n'
const save = (file, v) => writeFile(file, json(v), { mode: 0o600, flag: 'wx' })
const digest = (s) => createHash('sha256').update(s).digest('hex')
const sha = /^[a-f0-9]{64}$/
async function regular(file) {
  const s = await lstat(file)
  ensure(s.isFile(), 'Not a regular file: ' + basename(file))
  return s
}
async function checksum(file) {
  const h = createHash('sha256')
  for await (const block of createReadStream(file, { flags: constants.O_RDONLY | constants.O_NOFOLLOW }))
    h.update(block)
  return h.digest('hex')
}
async function absolute(path) {
  ensure(path && isAbsolute(path), 'An absolute path is required')
  const info = await lstat(path)
  ensure(info.isDirectory(), 'An existing real directory is required')
  return realpath(path)
}
async function destination(path, backup) {
  ensure(path && isAbsolute(path), 'Choose a new absolute destination')
  const full = join(await realpath(dirname(path)), basename(path))
  ensure(!full.startsWith(backup + sep) && full !== backup, 'Keep the backup immutable')
  return full
}

function run(tool, args, input, fd) {
  ensure(mode === 'native' || mode === 'compose', 'Choose compose or native')
  const compose = mode === 'compose'
  const argv = compose ? ['compose', 'exec', '-T', 'postgres', tool, '-U', 'linker', ...args] : args
  return new Promise((ok, fail) => {
    const p = spawn(compose ? 'docker' : tool, argv, { stdio: [fd ?? 'pipe', 'pipe', 'pipe'] })
    const out = []
    let reason = ''
    p.stdout.on('data', (x) => out.push(x))
    p.stderr.on('data', (x) => {
      if (reason.length < 2000) reason += x
    })
    p.once('error', fail)
    p.once('close', (code) =>
      code === 0
        ? ok(Buffer.concat(out).toString('utf8').trim())
        : fail(Error(tool + ' failed (' + code + '): ' + reason.split('\n')[0].slice(0, 300))),
    )
    if (p.stdin) {
      p.stdin.on('error', fail)
      p.stdin.end(input)
    }
  })
}
const sql = (database, statement) =>
  run(
    'psql',
    [
      '-X',
      '-qAt',
      '-v',
      'ON_ERROR_STOP=1',
      ...(database ? ['-d', database] : mode === 'compose' ? ['-d', 'linker'] : []),
    ],
    "SET TIME ZONE 'UTC';\n" + statement,
  )
const query = async (db, statement) => JSON.parse(await sql(db, statement))

async function walk(directory, prefix = '') {
  const entries = []
  for (const s of await readdir(directory, { withFileTypes: true })) {
    const name = prefix + s.name
    ensure(s.isDirectory() || s.isFile(), 'Unsupported backup object: ' + name)
    if (s.isDirectory()) entries.push(...(await walk(join(directory, s.name), name + '/')))
    else entries.push(name)
  }
  return entries
}

async function inventory(root) {
  const paths = await walk(root)
  const manifest = paths.includes('manifest.json')
    ? JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'))
    : null
  if (manifest)
    ensure(
      manifest.format === 2 &&
        manifest.batch === basename(root) &&
        manifest.state === 'generated' &&
        Number.isInteger(manifest.retention_days) &&
        manifest.retention_days > 0 &&
        Number.isFinite(Date.parse(manifest.generated_at)),
      'Invalid batch metadata',
    )
  else ensure(!basename(root).includes('.partial'), 'Unfinished backup')
  const list = await readFile(join(root, 'SHA256SUMS'), 'utf8')
  const expected = new Map()
  for (const line of list.trimEnd().split('\n')) {
    const m = /^([a-f0-9]{64}) [ *]\.\/(.+)$/.exec(line)
    ensure(m && !expected.has(m[2]), 'Invalid or duplicate checksum')
    expected.set(m[2], m[1])
  }
  const files = new Map(),
    issues = []
  for (const name of paths) {
    if (name === 'SHA256SUMS') continue
    const path = join(root, name)
    const info = await regular(path)
    const hash = await checksum(path)
    if (expected.get(name) !== hash)
      issues.push({ kind: expected.has(name) ? 'checksum_mismatch' : 'unlisted', path: name })
    if (name.startsWith('evidence/') && info.mode & 0o222)
      issues.push({ kind: 'writable_original', path: name })
    files.set(name, { size: info.size, sha256: hash })
    expected.delete(name)
  }
  for (const path of expected.keys()) issues.push({ kind: 'missing_from_batch', path })
  ensure(
    files.has('linker.dump') && !issues.some((x) => x.path === 'linker.dump'),
    'Missing or corrupted database dump',
  )
  const dependencies = files.has('external.json')
    ? JSON.parse(await readFile(join(root, 'external.json'), 'utf8'))
    : []
  ensure(Array.isArray(dependencies), 'Invalid external source inventory')
  return {
    batch: basename(root),
    generated: manifest,
    digest: digest(list),
    issues,
    files,
    dependencies,
  }
}

async function schemaNames(database) {
  return query(
    database,
    `SELECT jsonb_agg(name) FROM (SELECT tablename name FROM pg_tables WHERE schemaname='public'
     UNION ALL SELECT table_name||'.'||column_name FROM information_schema.columns
       WHERE table_schema='public' AND table_name IN
         ('space_files','discussion_files','discussion_preparations','discussion_file_runs')) all_names`,
  )
}
async function readCatalog(database, legacy) {
  return query(database, catalogSql(await schemaNames(database), legacy))
}

async function isolated(root, callback) {
  const db = 'linker_recovery_' + randomUUID().replaceAll('-', '')
  let created = false,
    keep = false
  try {
    await sql(null, 'CREATE DATABASE ' + db + ' TEMPLATE template0;')
    created = true
    await sql(null, 'REVOKE CONNECT ON DATABASE ' + db + ' FROM PUBLIC;')
    const dump = await open(join(root, 'linker.dump'), constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      await run(
        'pg_restore',
        ['--no-owner', '--no-privileges', '--exit-on-error', '--single-transaction', '--dbname=' + db],
        undefined,
        dump.fd,
      )
    } finally {
      await dump.close()
    }
    const result = await callback(db)
    keep = !!result.database
    return result
  } finally {
    if (created && !keep) await sql(null, 'DROP DATABASE ' + db + ';')
  }
}

async function cutover(root, batch, output) {
  ensure(batch.generated && !batch.issues.length, 'Cannot bind changes to an incomplete or legacy batch')
  const changes = await query(null, captureSql(await schemaNames(null)))
  ensure(
    Date.parse(changes.captured_at) >= Date.parse(batch.generated.generated_at),
    'Invalid cutover time',
  )
  const plan = { batch: batch.batch, digest: batch.digest, changes }
  await save(await destination(output, root), { ...plan, checksum: digest(JSON.stringify(plan)) })
  return { state: 'changes_captured', batch: plan.batch, captured_at: changes.captured_at }
}
async function restore(root, batch, report, database, changesFile, output) {
  ensure(
    batch.generated && changesFile && output,
    'Restore requires a current batch, change file and new directory',
  )
  const { checksum: hash, ...plan } = JSON.parse(await readFile(changesFile, 'utf8'))
  ensure(
    hash === digest(JSON.stringify(plan)) && batch.digest === plan.digest && plan.batch === batch.batch,
    'Changes do not match this batch',
  )
  const cut = plan.changes
  ensure(
    Date.parse(cut.captured_at) >= Date.parse(batch.generated.generated_at),
    'Changes predate backup',
  )
  const projects = await query(database, "SELECT coalesce(jsonb_agg(id),'[]') FROM projects")
  ensure(
    projects.every((id) => Object.hasOwn(cut.projects, id)),
    'Cutover project list does not cover backup',
  )
  // Detect the dump independently. The serving database may have migrated
  // since the snapshot, and no schema is installed into a recovery copy.
  const schema = await schemaNames(database)
  const policy = await query(database, restrictSql(cut, schema))
  ensure(policy.recovery, 'Isolation controls were not applied')
  const checked = await reconcile(
    root,
    await readCatalog(database, false),
    batch.files,
    batch.dependencies,
  )
  ensure(!checked.issues.length, 'Post-revocation consistency check failed')
  ensure(!checked.counts.discussion_preparations, 'Prepared materials remain in recovery copy')
  if (schema.includes('discussion_files')) {
    ensure(
      await query(database, `SELECT to_jsonb(NOT EXISTS (
        SELECT FROM discussion_files WHERE ordinal IS NULL AND withdrawn_at IS NULL))`),
      'Unpublished uploads remain in recovery copy',
    )
  }
  const target = await destination(output, root)
  const staging = await mkdtemp(join(dirname(target), '.agent-linker-restore-'))
  try {
    for (const sub of ['evidence', 'jobs']) await mkdir(join(staging, sub), { mode: 0o700 })
    for (const key of report.required) {
      const path = join(staging, key)
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      await copyFile(join(root, key), path, constants.COPYFILE_EXCL)
      ensure((await checksum(path)) === batch.files.get(key).sha256, 'Changed while copying: ' + key)
    }
    await writeFile(
      join(staging, 'recovery.env'),
      [
        'SAFE_RECOVERY_MODE=true',
        'ENABLE_CODE_WRITE=false',
        'ENABLE_GPU_EXEC=false',
        'ENABLE_FEISHU_WEBHOOK=false',
        'GITHUB_PROJECT_ACCESS_JSON={}',
        'FILE_SOURCES_JSON={}',
        'OPERATION_POLICIES_JSON={}',
        'HOST=127.0.0.1',
        'EVIDENCE_DIR=./evidence',
        'JOBS_DIR=./jobs',
        '',
      ].join('\n'),
      { mode: 0o600, flag: 'wx' },
    )
    const result = {
      ...report,
      state: 'isolated_restore',
      database,
      destination: target,
      policy,
      cutover_at: cut.captured_at,
      attachments: checked.attachments,
      restored_counts: checked.counts,
      verified_at: stamp(),
    }
    await save(join(staging, 'restore.json'), result)
    // Reserve the name exclusively, then publish the complete tree on the same volume.
    await mkdir(target, { mode: 0o700 })
    try {
      await rename(staging, target)
    } catch (error) {
      await rmdir(target).catch(() => {})
      throw error
    }
    return result
  } catch (error) {
    await rm(staging, { recursive: true, force: true })
    throw error
  }
}
async function verify(root, batch, args) {
  return isolated(root, async (database) => {
    const catalog = await readCatalog(database, !batch.generated)
    const report = await reconcile(root, catalog, batch.files, batch.dependencies)
    report.issues.unshift(...batch.issues)
    const result = { batch: batch.batch, digest: batch.digest, generated: batch.generated, ...report }
    if (result.issues.length) {
      process.exitCode = 1
      return { ...result, state: 'incomplete', checked_at: stamp() }
    }
    if (args) return restore(root, batch, result, database, ...args)
    return { ...result, state: 'restore_verified', verified_at: stamp() }
  })
}

// Quarantine is a second operation, after inspection of a sealed list. A
// retained backup protects every object it contains, even if retention elapsed.
async function orphans(backups, output, approval) {
  const evidence = await absolute(process.env.EVIDENCE_DIR)
  ensure(
    !evidence.startsWith(backups + sep) && !backups.startsWith(evidence + sep) && evidence !== backups,
    'Choose separate roots',
  )
  const retention = Number(process.env.BACKUP_RETENTION_DAYS || 30)
  ensure(Number.isInteger(retention) && retention > 0 && retention <= 36500, 'Invalid retention')
  const catalog = await readCatalog(null, false)
  const live = new Set([
    ...catalog.rounds.flatMap((d) => d.manifest.map((f) => f.sha256)),
    ...catalog.receipts.map((x) => x.diff),
  ])
  const saved = new Set()
  const batches = []
  for (const item of await readdir(backups, { withFileTypes: true })) {
    ensure(
      !item.isSymbolicLink() && !item.name.endsWith('.partial'),
      'Unfinished batch or unsafe backup root',
    )
    if (!item.isDirectory()) continue
    const batch = await inventory(join(backups, item.name))
    ensure(!batch.issues.length, 'Incomplete backup batch')
    batches.push(batch.batch)
    for (const key of batch.files.keys()) if (key.startsWith('evidence/')) saved.add(key.slice(9))
  }
  ensure(batches.length, 'No retained backup batches')
  const candidates = [],
    protectedFiles = []
  for (const name of (await readdir(evidence)).sort()) {
    if (!sha.test(name) || live.has(name)) continue
    const path = join(evidence, name),
      stat = await regular(path)
    const entry = { name, size: stat.size, mtime: stat.mtimeMs, ino: String(stat.ino) }
    const reason = saved.has(name)
      ? 'retained_backup'
      : Math.max(stat.mtimeMs, stat.ctimeMs) > Date.now() - retention * 86400000
        ? 'retention'
        : stat.nlink !== 1 || stat.mode & 0o222
          ? 'mutable'
          : (await checksum(path)) !== name
            ? 'checksum_mismatch'
            : null
    if (reason) protectedFiles.push({ ...entry, reason })
    else candidates.push(entry)
  }
  const plan = { evidence, backups, retention, batches: batches.sort(), candidates, protectedFiles }
  if (approval === undefined) {
    await save(await destination(output, backups), plan)
    return { state: 'review_required', count: candidates.length, review_sha256: digest(json(plan)) }
  }
  ensure(
    sha.test(approval) && digest(await readFile(output)) === approval && digest(json(plan)) === approval,
    'Review again before quarantine',
  )
  ensure(
    process.env.SERVICE_STOPPED_FOR_MAINTENANCE === 'true',
    'Stop the service and background jobs before quarantine',
  )
  ensure(
    await query(
      null,
      `SELECT to_jsonb(NOT EXISTS(SELECT FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()))`,
    ),
    'Active database clients',
  )
  const folder = join(evidence, '.quarantine-' + randomUUID())
  await mkdir(folder, { mode: 0o700 })
  await save(join(folder, 'review.json'), plan)
  for (const file of candidates) {
    const path = join(evidence, file.name)
    ensure(
      String((await regular(path)).ino) === file.ino && (await checksum(path)) === file.name,
      'File changed after review',
    )
    await rename(path, join(folder, file.name))
  }
  return { state: 'quarantined', count: candidates.length, folder }
}
async function main([action, root, ...args]) {
  const arity = { '--backup': 0, '--changes': 1, '--restore': 2, '--orphans': 1, '--quarantine': 2 }
  ensure(Object.hasOwn(arity, action) && arity[action] === args.length, 'Invalid recovery arguments')
  const folder = await absolute(root)
  if (action === '--orphans' || action === '--quarantine') return orphans(folder, ...args)
  const batch = await inventory(folder)
  if (action === '--changes') return cutover(folder, batch, args[0])
  return verify(folder, batch, action === '--restore' ? args : undefined)
}
main(process.argv.slice(2))
  .then((report) => process.stdout.write(json(report)))
  .catch((error) => {
    process.exitCode = 1
    process.stdout.write(
      json({ state: 'verification_failed', reason: error.message, checked_at: stamp() }),
    )
  })
