import { build } from 'esbuild'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { zipSync } from 'fflate'

// Bundle the CLI without any device state. Its only runtime dependency is Node.
await build({
  absWorkingDir: fileURLToPath(new URL('.', import.meta.url)),
  entryPoints: ['src/cli.ts'],
  outfile: 'dist/connector.mjs',
  platform: 'node',
  format: 'esm',
  bundle: true,
  minify: true,
  target: 'node24',
  banner: {
    js: "import { createRequire as linkerCreateRequire } from 'node:module'; const require = linkerCreateRequire(import.meta.url);",
  },
})

// Linux and macOS builders can ship the Windows source launcher. Start.cmd
// compiles it locally with the system .NET Framework compiler on first open.
const tray = new URL('../windows/', import.meta.url)
const files = { 'connector.mjs': await readFile(new URL('dist/connector.mjs', import.meta.url)) }
for (const name of ['AgentLinker.cs', 'Link.cs', 'AgentLinker.ico', 'README.md', 'Start.cmd']) {
  const bytes = await readFile(new URL(name, tray))
  files[name] = name === 'Start.cmd' ? Buffer.from(bytes.toString().replace(/\r?\n/g, '\r\n')) : bytes
}
// Include a prebuilt executable only when explicitly requested by a release build.
if (process.argv.includes('--windows-exe')) {
  files['AgentLinker.exe'] = await readFile(new URL('dist/AgentLinker.exe', tray))
}
const archive = zipSync(files, { level: 7 })
await writeFile(new URL('dist/Agent-Linker-Windows.zip', import.meta.url), archive)
if (files['AgentLinker.exe']) await writeFile(new URL('dist/Agent-Linker-Windows.zip', tray), archive)
