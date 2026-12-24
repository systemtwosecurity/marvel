/** The one place a spec casts a test double to the type it stands in for. */

/** Widens a double a partial cannot describe: an overloaded function, or an instance with private members. */
export function widenTo<TWide>() {
  return <TNarrow extends object>(narrow: TNarrow): TWide => narrow as unknown as TWide;
}

// Primitives and built-ins stay whole: mapping their members would let `{}` stand in for a Date or a Map.
type DeepPartial<T> = T extends
  | string
  | number
  | boolean
  | bigint
  | symbol
  | ((...args: never[]) => unknown)
  | Date
  | RegExp
  | Map<unknown, unknown>
  | Set<unknown>
  | Promise<unknown>
  ? T
  : T extends readonly unknown[]
    ? { [K in keyof T]: DeepPartial<T[K]> }
    : T extends object
      ? { [K in keyof T]?: DeepPartial<T[K]> }
      : T;

/**
 * Builds a `T` from only the fields a test sets, and type-checks each of them, so prefer it to `widenTo` for
 * fixtures. Fields left out are absent at run time.
 */
export function fromPartial<T>(partial: DeepPartial<T>): T {
  return partial as unknown as T;
}
