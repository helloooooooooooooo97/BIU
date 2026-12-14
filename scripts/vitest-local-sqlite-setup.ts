// Auto-register the local desktop SQLite bridge in Node-backed Vitest suites.
// Skipped for jsdom web UI tests so browser tests never load node-only SQLite modules.
const testPath =
  (globalThis as { __vitest_worker__?: { filepath?: string } }).__vitest_worker__?.filepath ?? ''
const isWebUiTest =
  typeof window !== 'undefined' &&
  (testPath.endsWith('.tsx') ||
    testPath.includes('/web/') ||
    testPath.includes('/packages/web-') ||
    testPath.includes('/packages/biu-ui/'))

if (typeof process !== 'undefined' && Boolean(process.versions?.node) && !isWebUiTest) {
  const { installLocalSqliteBridge } = await import('@biu/host-drivers-local/sqlite-bridge')
  installLocalSqliteBridge()
}

export {}
