// The parts of a finished text or of a file never change their order, so the place of each one is its key.
export const placed = <T>(items: readonly T[]) => items.map((item, place) => ({ item, place }))
