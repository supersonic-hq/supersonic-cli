// Orca trusted-worker entry point.
// Run `bun run --cwd plugins/orca build` to generate `../dist/worker.mjs`.
export { default, deactivate } from '../dist/worker.mjs'
