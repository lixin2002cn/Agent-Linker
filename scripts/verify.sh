#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
case "${1:-}" in
  --backup|--changes|--restore|--orphans|--quarantine)
    exec node scripts/recovery.mjs "$@" ;;
  '') ;;
  *) echo 'Unknown verification option' >&2; exit 2 ;;
esac
printf 'UTC '
date -u '+%Y-%m-%dT%H:%M:%SZ'
uname -sm
node --version
npm --version
npm run typecheck
npm run build
npm test
npm run probe
npm run test:binaries
npm run test:web
sh -n scripts/backup.sh
node --check scripts/backup-catalog.mjs
node --check scripts/recovery-boundary.mjs
node --check scripts/recovery.mjs
node --check scripts/container.mjs
node --check apps/server/src/local-job.mjs
printf '%s\n' 'Scan apps/ packages/ db/ (including the production bundle)'
markers='mock|demo|fake|hardcode|skipAuth|autoApprove|--continue|allow-same-origin'
# Only generated JS can contain the upstream "ZodEmoji" class name.
test -s apps/connector/dist/connector.mjs
node --input-type=module - "$markers" <<'NODE'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
const pattern = new RegExp(process.argv[2], 'i')
function scan(dir) {
  for (const item of readdirSync(dir,{withFileTypes:true})) {
    const file=join(dir,item.name)
    if (item.isDirectory()) scan(file)
    else if (item.isFile()) {
      let source=readFileSync(file,'latin1')
      if (item.name==='connector.mjs' || (dir==='apps/web/dist/assets' && file.endsWith('.js')))
        source=source.replaceAll('ZodEmoji','Zod_Emoji')
      if(pattern.test(source))throw Error('Unexpected production marker in '+file)
    }
  }
}
for(const root of ['apps','packages','db'])scan(root)
NODE
echo 'Production source marker scan: 0 matches'
