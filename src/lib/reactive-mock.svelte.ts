/** Tests only: a mocked `device` that components react to, as they do to the real one. */
export function reactive<T extends object>(value: T): T {
  const state = $state(value)
  return state
}
