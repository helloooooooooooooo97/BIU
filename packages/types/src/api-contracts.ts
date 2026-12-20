/**
 * Shared end-to-end typed API Contract registry (`@biu/types/api-contracts`).
 *
 * Thin compatibility barrel re-exporting all domain contract modules under `./contracts/`.
 * Strictly leaf-level: keeps `@biu/types` zero-cycle across Host and Web.
 */

export {
  defineApiContract,
  type ApiContract,
  type ContractBody,
  type ContractParams,
  type ContractQuery,
  type ContractResponse,
  type ExtractPathParams,
  type PathParams,
} from './contracts/common.ts'

export { ACCOUNT_CONTRACTS, AUTHZ_CONTRACTS } from './contracts/auth.ts'
export { FSDB_CONTRACTS, NOTICE_CONTRACTS } from './contracts/database.ts'
export { CHANNEL_CONTRACTS } from './contracts/channels.ts'
export { CONFIG_CONTRACTS, SESSION_CONTRACTS } from './contracts/chat.ts'
export { PLUGIN_CONTRACTS } from './contracts/plugins.ts'
export { DIAGNOSTICS_CONTRACTS } from './contracts/observability.ts'
export { WORKBENCH_CONTRACTS } from './contracts/workbench.ts'

import { ACCOUNT_CONTRACTS, AUTHZ_CONTRACTS } from './contracts/auth.ts'
import { CHANNEL_CONTRACTS } from './contracts/channels.ts'
import { CONFIG_CONTRACTS, SESSION_CONTRACTS } from './contracts/chat.ts'
import { FSDB_CONTRACTS, NOTICE_CONTRACTS } from './contracts/database.ts'
import { DIAGNOSTICS_CONTRACTS } from './contracts/observability.ts'
import { PLUGIN_CONTRACTS } from './contracts/plugins.ts'
import { WORKBENCH_CONTRACTS } from './contracts/workbench.ts'

export const API_CONTRACTS = {
  account: ACCOUNT_CONTRACTS,
  fsdb: FSDB_CONTRACTS,
  channels: CHANNEL_CONTRACTS,
  sessions: SESSION_CONTRACTS,
  config: CONFIG_CONTRACTS,
  plugins: PLUGIN_CONTRACTS,
  diagnostics: DIAGNOSTICS_CONTRACTS,
  authz: AUTHZ_CONTRACTS,
  notices: NOTICE_CONTRACTS,
  workbench: WORKBENCH_CONTRACTS,
} as const
