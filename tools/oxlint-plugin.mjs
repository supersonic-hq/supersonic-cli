import { existsSync } from 'node:fs'
import { extname } from 'node:path'

export default {
  meta: { name: 'foundation' },
  rules: {
    'sibling-test': {
      create(context) {
        return {
          Program(node) {
            const file = context.filename
            if (/\.(?:d|test)\.[cm]?[jt]sx?$/.test(file)) return
            const base = file.slice(0, -extname(file).length)
            if (
              !['ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs'].some((ext) =>
                existsSync(`${base}.test.${ext}`),
              )
            ) {
              context.report({ node, message: 'Add a sibling <source>.test file.' })
            }
          },
        }
      },
    },
  },
}
