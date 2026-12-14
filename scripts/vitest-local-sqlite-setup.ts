// Auto-register the local desktop SQLite bridge in Vitest runs (which always execute on Node,
// including jsdom hybrid web+host integration tests that open in-memory SQLite stores).
// Production browser and cloud bundles never include this setup file or `@biu/host-drivers-local/sqlite-bridge`.
if (typeof process !== 'undefined' && Boolean(process.versions?.node)) {
  const { installLocalSqliteBridge } = await import('@biu/host-drivers-local/sqlite-bridge')
  installLocalSqliteBridge()
}

export {}
