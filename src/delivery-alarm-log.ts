import type { Outcome } from './delivery.ts'
import type { LinkFailureKind, LinkStage } from './link/send-detail.ts'
import type { UpgradeConnectLogFields } from './link/upgrade-connect-log.ts'

export type ClaimEmptyReason =
  | 'no_device'
  | 'no_leases'
  | 'invalid_breaker'
  | 'sending_busy'
  | 'minute_limit'
  | 'no_pending'
  | 'vm_not_leased'
  | 'retry_wait'
  | 'breaker_blocked'
  | 'not_ready'

export type DeliveryAlarmLog = {
  lease_count: number
  vm_leased: boolean | null
  claim_empty: ClaimEmptyReason | null
  stage: LinkStage | null
  connect_status: number | null
  post_status: number | null
  failure_kind: LinkFailureKind | null
  result: Outcome | null
  ms: number
  retry: boolean | null
} & Partial<UpgradeConnectLogFields>

const forbiddenLogPattern =
  /Bearer|mgst_|vm_auth|vm_id|session_id|noise|metaaivm|hatch\.|wss?:\/|https?:\/|same-chat|local-vm-token|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

export function mergeUpgradeConnectLog(
  entry: DeliveryAlarmLog,
  fields: UpgradeConnectLogFields | undefined,
): DeliveryAlarmLog {
  if (!fields) return entry
  return { ...entry, ...fields }
}

export function deliveryAlarmLogLine(entry: DeliveryAlarmLog): string {
  return JSON.stringify(entry)
}

export function assertDeliveryLogSanitized(line: string) {
  if (forbiddenLogPattern.test(line)) {
    throw new Error('delivery alarm log must not include secrets, bodies, session ids, vm ids, or urls')
  }
}