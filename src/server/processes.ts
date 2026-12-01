/** Whether a process that left something behind is still running, told apart from a later one given its id. */

import fs from 'node:fs'

/** A container may mount the /proc of an outer pid namespace, where /proc/<pid> is another process. */
const OWN_PROC = Number.parseInt(stat('self') ?? '', 10) === process.pid

/** When a process started, in the kernel's ticks since boot, where the system tells; "0" elsewhere. */
export function startOf(pid: number | 'self'): string {
  const line = OWN_PROC ? stat(pid) : undefined
  return line?.slice(line.lastIndexOf(')') + 2).split(' ')[19] ?? '0'
}

/** Whether the process `pid` that started at `start` still runs; with no start known, any process of that id. */
export function alive(pid: number, start?: string): boolean {
  return running(pid) && (start === undefined || start === '0' || startOf(pid) === start)
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function stat(pid: number | 'self'): string | undefined {
  try {
    return fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
  } catch {
    return undefined
  }
}
