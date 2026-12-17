// Writes themes/fern.json from hooks/theme.ts. Run it after changing a token or a theme key: `bun fern/scripts/theme.ts`.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { themeFile } from '../hooks/theme'

const out = join(import.meta.dir, '..', 'themes', 'fern.json')
writeFileSync(out, `${JSON.stringify(themeFile(), null, 2)}\n`)
console.log(`wrote ${out}`)
