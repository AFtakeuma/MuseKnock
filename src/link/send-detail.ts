import type { Outcome } from '../delivery.ts'
import type { UpgradeConnectLogFields } from './upgrade-connect-log.ts'

export type LinkStage = 'connect' | 'handshake' | 'register' | 'lookup' | 'post' | 'complete'

export type LinkFailureKind =
  | 'invalid_session'
  | 'upgrade_failed'
  | 'upgrade_not_101'
  | 'link_timeout'
  | 'handshake_failed'
  | 'link_closed'
  | 'stream_reset'
  | 'registration_rejected'
  | 'device_unpaired'
  | 'control_closed'
  | 'lookup_failed'
  | 'post_429'
  | 'invalid_response'
  | 'aborted'
  | 'unknown_error'

export type SideChatSendDetail = {
  outcome: Outcome
  stage: LinkStage
  connectStatus?: number
  postStatus?: number
  failureKind?: LinkFailureKind
  /** Present only when WebSocket upgrade returned a non-101 HTTP status. */
  upgradeConnectLog?: UpgradeConnectLogFields
}

export function outcomeFromDetail(detail: SideChatSendDetail): Outcome {
  return detail.outcome
}