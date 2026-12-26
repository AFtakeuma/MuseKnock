import assert from 'node:assert/strict'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Response, WebSocketPair } from 'miniflare'
import {
  assertDeliveryLogSanitized,
  deliveryAlarmLogLine,
  type DeliveryAlarmLog,
} from '../src/delivery-alarm-log.ts'
import { sendOverLink, sendOverLinkDetail, sendSideChatDetail, type Vm } from '../src/link/chat.ts'

const fixtureVm: Vm = {
  noiseHost: 'hatch.metaaivm.com',
  vmId: 'local-vm',
  vmToken: 'local-vm-token',
}

function assertLogSanitized(entry: DeliveryAlarmLog) {
  const line = deliveryAlarmLogLine(entry)
  assert.doesNotMatch(line, /secret-body|mgst_|Bearer|session_id|vm_id/)
  assertDeliveryLogSanitized(line)
}

test('delivery alarm log omits secrets and identifiers', () => {
  assertLogSanitized({
    lease_count: 2,
    vm_leased: false,
    claim_empty: 'no_pending',
    stage: 'post',
    connect_status: 101,
    post_status: 429,
    failure_kind: 'post_429',
    result: 'not_sent',
    ms: 42,
    retry: true,
  })
})

test('non-101 upgrade keeps not_sent and records upgrade_not_101', async (t) => {
  const previous = globalThis.fetch
  t.after(() => { globalThis.fetch = previous })
  globalThis.fetch = (async (input) => {
    const url = new URL(String(input))
    assert.equal(url.pathname, '/v1/noise')
    return new Response(null, { status: 503 })
  }) as typeof fetch
  const detail = await sendSideChatDetail(fixtureVm, 'test-123abc', 'same-chat', 'hello')
  assert.equal(detail.outcome, 'not_sent')
  assert.equal(detail.failureKind, 'upgrade_not_101')
  assert.equal(detail.connectStatus, 503)
  assert.equal(detail.stage, 'connect')
})

test('websocket that closes during handshake stays not_sent', async () => {
  const [client, peer] = Object.values(new WebSocketPair())
  peer.accept()
  peer.close(1000)
  client.accept()
  const detail = await sendOverLinkDetail(
    client as unknown as WebSocket,
    'test-123abc',
    'same-chat',
    'ping',
    AbortSignal.timeout(5_000),
  )
  assert.equal(detail.outcome, 'not_sent')
  assert.ok(detail.failureKind === 'handshake_failed' || detail.failureKind === 'link_closed')
})

test(
  'link peer scenarios keep outcomes and expose failure kinds',
  {
    skip: process.env.MUSE_SDK_TESTS ? false : 'set MUSE_SDK_TESTS to the upstream linux/tests directory',
    timeout: 30_000,
  },
  async (t) => {
    const peer = spawn(
      process.env.MUSE_PYTHON ?? 'python3',
      [fileURLToPath(new URL('./link-peer.py', import.meta.url))],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    )
    const exited = once(peer, 'exit')
    t.after(() => peer.kill())
    const output = createInterface({ input: peer.stdout! })
    const [port] = await Promise.race([
      once(output, 'line'),
      exited.then(() => {
        throw Error('SDK peer did not start')
      }),
    ])

    const scenarios: [string, string, string | undefined][] = [
      ['post-rate-limited', 'not_sent', 'post_429'],
      ['lookup-reset', 'not_sent', 'stream_reset'],
      ['register-control-close', 'not_sent', 'control_closed'],
      ['register-control-500', 'not_sent', 'control_closed'],
      ['register-unpaired', 'not_sent', 'device_unpaired'],
      ['post-control-close', 'unknown', 'control_closed'],
      ['post-control-500', 'unknown', 'control_closed'],
      ['post-unpaired', 'unknown', 'device_unpaired'],
      ['lost-ack', 'unknown', 'aborted'],
      ['post-reset', 'unknown', 'stream_reset'],
      ['late-lookup-reset', 'sent', undefined],
    ]

    for (const [path, outcome, kind] of scenarios) {
      const legacySocket = new WebSocket('ws://127.0.0.1:' + port + '/' + path)
      await once(legacySocket, 'open')
      const legacy = await sendOverLink(
        legacySocket,
        'test-123abc',
        'same-chat',
        'event'.repeat(15_000),
        AbortSignal.timeout(8_000),
      )
      legacySocket.close()

      const detailSocket = new WebSocket('ws://127.0.0.1:' + port + '/' + path)
      await once(detailSocket, 'open')
      const detail = await sendOverLinkDetail(
        detailSocket,
        'test-123abc',
        'same-chat',
        'event'.repeat(15_000),
        AbortSignal.timeout(8_000),
      )
      detailSocket.close()

      assert.equal(legacy, outcome, path + ' legacy outcome')
      assert.equal(detail.outcome, outcome, path + ' detail outcome')
      if (kind) assert.equal(detail.failureKind, kind, path + ' failure kind')
    }

    for (const [path, outcome] of [
      ['deleted', 'side_chat_missing'],
      ['post-unavailable', 'unknown'],
      ['malformed-ack', 'unknown'],
    ] as const) {
      const socket = new WebSocket('ws://127.0.0.1:' + port + '/' + path)
      await once(socket, 'open')
      const legacy = await sendOverLink(
        socket,
        'test-123abc',
        'same-chat',
        'event'.repeat(15_000),
        AbortSignal.timeout(8_000),
      )
      socket.close()
      const socket2 = new WebSocket('ws://127.0.0.1:' + port + '/' + path)
      await once(socket2, 'open')
      const detail = await sendOverLinkDetail(
        socket2,
        'test-123abc',
        'same-chat',
        'event'.repeat(15_000),
        AbortSignal.timeout(8_000),
      )
      socket2.close()
      assert.equal(legacy, outcome)
      assert.equal(detail.outcome, outcome)
    }
  },
)