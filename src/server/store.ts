/** Failed writes into Folio's store, which the folder can rebuild: logged once a reason, never a stop. */

import { codeOf, messageOf } from '../checks.ts'
import type { Log } from './http.ts'

const FAILING = new Map<string, string>()

/** Log a part's failed write once for each reason, until one of its writes lands again. */
export function storeFailed(log: Log, store: string, part: string, error: unknown): void {
  const key = `${store}\0${part}`
  const code = codeOf(error)
  const message = messageOf(error)
  const reason = code ?? message

  if (FAILING.get(key) !== reason) {
    FAILING.set(key, reason)
    log(`${part}: cannot write Folio's store, kept in memory instead: ${message}`, 'warning')
  }
}

/** Note that a part's write landed, logging that it writes again after a failure. */
export function storeWrote(log: Log, store: string, part: string): void {
  if (FAILING.delete(`${store}\0${part}`)) {
    log(`${part}: writing Folio's store again`, 'info')
  }
}
