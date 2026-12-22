import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import type { Proc } from './process.ts'

// No user strings in the script or its arguments. CIM supplies parent PIDs even
// after a parent exits. Keep FILETIME lossless (it exceeds Number.MAX_SAFE_INTEGER).
const inspect = String.raw`
$ErrorActionPreference = 'Stop'
Get-CimInstance -ClassName Win32_Process -Property ProcessId,ParentProcessId,CreationDate |
  ForEach-Object {
    $time = if ($_.CreationDate -and $_.CreationDate.Year -gt 1970) { $_.CreationDate.ToFileTimeUtc() } else { '-' }
    [Console]::WriteLine(('{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $time))
  }
`
const terminate = String.raw`
$ErrorActionPreference = 'Stop'
foreach ($line in [Console]::In.ReadToEnd().Split([char]10)) {
  if (-not $line) { continue }
  $target, $stamp = $line.Split([char]32)
  try { $proc = [Diagnostics.Process]::GetProcessById([int]$target) }
  catch [ArgumentException] { continue }
  try {
    $handle = $proc.SafeHandle
    if ($proc.HasExited) { continue }
    # Win32_Process timestamps are precise to microseconds (10 FILETIME ticks).
    $start = $proc.StartTime.ToFileTimeUtc()
    if (($start - ($start % 10)) -ne [long]$stamp) { throw 'Process identity changed' }
    $proc.Kill()
  } catch {
    if (-not $proc.HasExited) { throw }
  } finally { $proc.Dispose() }
}
`

function powershell(script: string, input: string) {
  if (!process.env.SystemRoot) throw Error('Windows system directory unavailable')
  const exe = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return execFileSync(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    input,
    maxBuffer: 8 * 1024 * 1024,
    timeout: script === inspect ? 3500 : 5000,
    windowsHide: true,
  })
}

export function parseWindowsProcesses(raw: string): Proc[] {
  return raw
    .trim()
    .split(/\r?\n/)
    .map((line) => {
      const parts = /^(\d+) (\d+) (\d{15,20}|-)$/.exec(line)
      if (!parts) throw Error('Cannot verify Windows process list')
      const pid = Number(parts[1])
      return { pid, ppid: Number(parts[2]), pgid: pid, state: 'R', stamp: parts[3] }
    })
}

export function windowsProcesses() {
  const all = parseWindowsProcesses(powershell(inspect, ''))
  if (!all.some((p) => p.pid === process.pid && p.stamp !== '-'))
    throw Error('Incomplete Windows process list')
  return all
}

export function windowsTree(
  all: Proc[],
  pid: number,
  stamp: string | null,
  witnesses: Map<number, string>,
) {
  const byPid = new Map(all.map((p) => [p.pid, p]))
  if (pid <= 1 || pid === process.pid || !stamp || stamp === '-')
    throw Error('Cannot confirm Windows process identity')
  if (byPid.has(pid) && byPid.get(pid)!.stamp !== stamp)
    throw Error('Process ID reused, stop needs reconciliation')
  // Windows does not reparent orphans. A recorded (PID, creation) pair can
  // identify a child even after its parent exited, but never follow a reused PID.
  const found = new Map<number, string>([[pid, stamp]])
  for (const [id, time] of witnesses) {
    if (!byPid.has(id) || byPid.get(id)!.stamp === time) found.set(id, time)
  }
  let size = -1
  while (size !== found.size) {
    size = found.size
    for (const p of all) {
      const parent = found.get(p.ppid)
      if (parent && !found.has(p.pid)) {
        if (p.stamp === '-') throw Error('Unverifiable Windows descendant')
        if (BigInt(p.stamp) >= BigInt(parent)) found.set(p.pid, p.stamp)
      }
    }
  }
  if (found.has(process.pid)) throw Error('Refusing to stop the Connector')
  return all.filter((p) => found.get(p.pid) === p.stamp)
}

export function stopWindowsTree(tree: Proc[]) {
  const lines = tree.map(({ pid, stamp }) => {
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid || !/^\d{15,20}$/.test(stamp))
      throw Error('Invalid Windows stop target')
    return pid + ' ' + stamp
  })
  powershell(terminate, lines.join('\n'))
}
