import { catalogSchema } from '@linker/contracts'
import { resolve } from 'node:path'
import { repositoryAccess } from './github.ts'
import { policies } from './controls.ts'
import { Pool } from 'pg'
import { z } from 'zod'
import { build } from './app.ts'
import { githubAccount } from './invitations.ts'

const env = z
  .object({
    DATABASE_URL: z.url(),
    PUBLIC_ORIGIN: z.url(),
    SESSION_SECRET: z.string().min(32),
    GITHUB_CLIENT_ID: z.string().min(1),
    GITHUB_CLIENT_SECRET: z.string().min(1),
    FILE_SOURCES_JSON: z.string().default('{}'),
    GIT_MIRROR_DIR: z.string().default('./data/mirrors'),
    EVIDENCE_DIR: z.string().default('./data/evidence'),
    SAFE_RECOVERY_MODE: z.enum(['true', 'false']).default('true'),
    SERVICE_ADMIN_GITHUB_IDS: z.string().optional(),
    ENABLE_CODE_WRITE: z.enum(['true', 'false']).default('false'),
    ENABLE_GPU_EXEC: z.enum(['true', 'false']).default('false'),
    ENABLE_FEISHU_WEBHOOK: z.enum(['true', 'false']).default('false'),
    OPERATION_POLICIES_JSON: z.string().optional(),
    JOBS_DIR: z.string().default('./data/jobs'),
    SLURM_BIN_DIR: z.string().optional(),
    GITHUB_PROJECT_ACCESS_JSON: z.string().optional(),
    GITHUB_WRITE_REPOSITORIES_JSON: z.string().optional(),
    GITHUB_WRITE_TOKEN: z.string().optional(),
    FEISHU_ALLOWED_ENDPOINTS_JSON: z.string().optional(),
    HOST: z.string().trim().min(1).default('0.0.0.0'),
    PORT: z.coerce.number().default(3000),
  })
  .parse(process.env)
const pool = new Pool({ connectionString: env.DATABASE_URL, connectionTimeoutMillis: 3000 })
const app = await build({
  pool,
  ops: {
    code: env.ENABLE_CODE_WRITE === 'true',
    gpu: env.ENABLE_GPU_EXEC === 'true',
    feishu: env.ENABLE_FEISHU_WEBHOOK === 'true',
    projects: policies.parse(JSON.parse(env.OPERATION_POLICIES_JSON || '{}')),
    jobsDir: resolve(env.JOBS_DIR),
    githubToken: env.GITHUB_WRITE_TOKEN,
    githubRepositories: z
      .record(z.string(), z.string().regex(/^[1-9][0-9]*$/))
      .parse(JSON.parse(env.GITHUB_WRITE_REPOSITORIES_JSON || '{}')),
    slurmBin: env.SLURM_BIN_DIR || undefined,
    feishuEndpoints: z.array(z.url()).parse(JSON.parse(env.FEISHU_ALLOWED_ENDPOINTS_JSON || '[]')),
  },
  serviceAdminIds: z
    .array(z.string().regex(/^[1-9]\d{0,18}$/))
    .parse(JSON.parse(env.SERVICE_ADMIN_GITHUB_IDS || '[]')),
  origin: env.PUBLIC_ORIGIN,
  secret: env.SESSION_SECRET,
  repositoryAccess: repositoryAccess(env.GITHUB_PROJECT_ACCESS_JSON),
  githubId: env.GITHUB_CLIENT_ID,
  resolveGithubLogin: githubAccount,
  githubSecret: env.GITHUB_CLIENT_SECRET,
  evidenceDir: env.EVIDENCE_DIR,
  fileSources: catalogSchema.parse(JSON.parse(env.FILE_SOURCES_JSON || '{}')),
  mirrorDir: env.GIT_MIRROR_DIR,
  recovery: env.SAFE_RECOVERY_MODE === 'true',
})
await app.listen({ port: env.PORT, host: env.HOST })
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, async () => {
    await app.close()
    await pool.end()
  })
