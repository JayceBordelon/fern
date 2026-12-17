// Lets bun load the mod's hooks outside Claude Code, for the demos: `claude-code` is the engine's own module, so
// here its few runtime helpers are stand-ins that keep nothing, and JSX builds plain objects nobody draws.
import { plugin } from 'bun'

const element = (type: unknown, props: unknown, ...children: unknown[]) => ({ type, props, children })
const engine = { atom: (ref: unknown, initial: unknown) => ({ ref, initial }), read: () => undefined, update: () => undefined, h: element, Fragment: 'Fragment' }
const jsx = { jsx: element, jsxs: element, jsxDEV: element, Fragment: 'Fragment' }

plugin({
  name: 'claude-code',
  setup(build) {
    build.module('claude-code', () => ({ exports: engine, loader: 'object' }))
    for (const name of ['react', 'react/jsx-runtime', 'react/jsx-dev-runtime']) build.module(name, () => ({ exports: { ...jsx, createElement: element }, loader: 'object' }))
  },
})
Object.assign(globalThis, { h: element, Fragment: 'Fragment' })
