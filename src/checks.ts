/** Checks that turn a value the code relies on, or a caught one, into the type it is. */

export function must<T>(value: T | null | undefined, what: string): T {
  if (value == null) {
    throw new Error(`${what} is missing`)
  }

  return value
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function codeOf(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
}
