// Counts which components render, in the way of the React developer tools: React hands every commit to this hook,
// and a component that rendered in it carries a flag. Import this before React.
interface Fiber {
  tag: number
  type: { name?: string; type?: { name?: string } } | null
  flags: number
  child: Fiber | null
  sibling: Fiber | null
  alternate: Fiber | null
}
const performedWork = 1, components = new Set([0, 11, 14, 15])
export const renders = new Map<string, number>()

function visit(fiber: Fiber | null) {
  for (; fiber; fiber = fiber.sibling) {
    if (components.has(fiber.tag) && fiber.flags & performedWork) {
      const name = fiber.type?.name || fiber.type?.type?.name || "?"
      renders.set(name, (renders.get(name) ?? 0) + 1)
    }
    // React took this part over from the last commit without looking at it.
    if (fiber.child && fiber.child === fiber.alternate?.child) continue
    visit(fiber.child)
  }
}

Object.assign(globalThis, { __REACT_DEVTOOLS_GLOBAL_HOOK__: {
  supportsFiber: true, inject: () => 1, onCommitFiberUnmount() {}, onPostCommitFiberRoot() {},
  onCommitFiberRoot: (_: number, { current }: { current: Fiber }) => visit(current),
} })
