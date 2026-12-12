export interface PgTableMetaEntry {
  columns: string[]
  pkColumns: string[]
  hasIdColumn: boolean
  hasSerialId: boolean
}

export type SqliteControlCommand =
  | { kind: 'attach'; filePath: string; alias: string }
  | { kind: 'detach'; alias: string }
  | {
      kind: 'pragma'
      schema: string
      name: string
      arg: string | undefined
      assignValue: string | undefined
    }

export function quoteIdent(ident: string): string
export function unquoteIdent(raw: string): string
export function parsePgSchemaTableMeta(ddl: string): Map<string, PgTableMetaEntry>
export function splitTopLevelComma(text: string): string[]
export function tokenizeSql(sql: string): Array<{ kind: 'code' | 'opaque'; text: string }>
export function splitStatements(
  tokens: ReadonlyArray<{ kind: 'code' | 'opaque'; text: string }>,
): Array<Array<{ kind: 'code' | 'opaque'; text: string }>>
export function translateSql(
  sql: string,
  opts?: {
    eventsSchema?: string
    tableMeta?: Map<string, { columns: string[]; pkColumns: string[] }>
  },
): string
export function parseSqliteControlCommand(rawSql: string): SqliteControlCommand | null
