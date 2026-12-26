import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  assertDeliveryLogSanitized,
  deliveryAlarmLogLine,
  mergeUpgradeConnectLog,
} from '../src/delivery-alarm-log.ts'
import { sendSideChatDetail, type Vm } from '../src/link/chat.ts'
import {
  classifyUpgradeBodySample,
  fetchVmsHostMatchesTarget,
  pickUpgradeResponseHeaders,
  buildUpgradeConnectLogFields,
} from '../src/link/upgrade-connect-log.ts'

const fixtureVm: Vm = {
  noiseHost: 'hatch.metaaivm.com',
  vmId: 'local-vm',
  vmToken: 'local-vm-token',
  fetchVmsHostMatch: true,
  fetchVmsDefault: true,
}

test('pickUpgradeResponseHeaders keeps only allowed names and truncates', () => {
  const headers = new Headers({
    server: 's'.repeat(80),
    'content-type': 'text/html',
    'retry-after': '120',
    via: '1.1 edge',
    authorization: 'Bearer secret-token',
    'x-vm-id': 'vm_deadbeef',
  })
  const picked = pickUpgradeResponseHeaders(headers)
  assert.equal(picked.server?.length, 60)
  assert.equal(picked['content-type'], 'text/html')
  assert.equal(picked['retry-after'], '120')
  assert.equal(picked.via, '1.1 edge')
  assert.equal((picked as Record<string, string>).authorization, undefined)
})

test('classifyUpgradeBodySample covers empty html json and text', () => {
  assert.deepEqual(classifyUpgradeBodySample(new Uint8Array(), undefined), { body_kind: 'empty' })
  assert.deepEqual(classifyUpgradeBodySample(new TextEncoder().encode('<html>502</html>'), 'text/html'), {
    body_kind: 'html_bad_gateway',
  })
  assert.deepEqual(
    classifyUpgradeBodySample(
      new TextEncoder().encode('{"error":"bad_gateway","msg":"ignore me"}'),
      'application/json',
    ),
    { body_kind: 'json_error', body_code: 'bad_gateway' },
  )
  assert.deepEqual(
    classifyUpgradeBodySample(new TextEncoder().encode('plain failure text with vm_id=abc'), undefined),
    { body_kind: 'text_other' },
  )
})

test('fetchVmsHostMatchesTarget without leaking host strings', () => {
  assert.equal(
    fetchVmsHostMatchesTarget('wss://hatch.metaaivm.com/x', 'https://hatch.metaaivm.com/y'),
    true,
  )
  assert.equal(fetchVmsHostMatchesTarget('wss://other.invalid/x', null), false)
  assert.equal(fetchVmsHostMatchesTarget(null, null), null)
})

test('buildUpgradeConnectLogFields never echoes body text or secrets', async () => {
  const body =
    'Bearer mgst_secret vm_auth_token=wss://evil.example/vm_id=deadbeef session_id=same-chat ' +
    '{"code":"upstream_error"}'
  const response = new Response(body, {
    status: 502,
    headers: {
      server: 'cloudflare',
      'content-type': 'text/plain',
      'set-cookie': 'vmToken=leak',
    },
  })
  const fields = await buildUpgradeConnectLogFields(
    response,
    { fetchVmsHostMatch: false, fetchVmsDefault: false },
    AbortSignal.timeout(1000),
  )
  assert.equal(fields.body_kind, 'text_other')
  assert.equal(fields.body_code, undefined)
  assert.equal(fields.fetch_vms_host_match, false)
  assert.equal(fields.fetch_vms_default, false)
  const line = deliveryAlarmLogLine(
    mergeUpgradeConnectLog(
      {
        lease_count: 1,
        vm_leased: true,
        claim_empty: null,
        stage: 'connect',
        connect_status: 502,
        post_status: null,
        failure_kind: 'upgrade_not_101',
        result: 'not_sent',
        ms: 3,
        retry: false,
      },
      fields,
    ),
  )
  assert.doesNotMatch(line, /Bearer|mgst_|vm_auth|vm_id|session_id|evil\.example|wss:|https:|same-chat/)
  assert.match(line, /"body_kind":"text_other"/)
  assert.match(line, /"server":"cloudflare"/)
  assertDeliveryLogSanitized(line)
})

test('non-101 responses keep delivery outcome and attach upgrade log', async (t) => {
  const previous = globalThis.fetch
  t.after(() => {
    globalThis.fetch = previous
  })
  const cases: [string, Response][] = [
    [
      'empty',
      new Response(null, {
        status: 502,
        headers: { server: 'nginx' },
      }),
    ],
    [
      'html',
      new Response('<html><body>Bad Gateway</body></html>', {
        status: 502,
        headers: { server: 'nginx', 'content-type': 'text/html' },
      }),
    ],
    [
      'json',
      new Response('{"error":"upstream_unreachable"}', {
        status: 502,
        headers: { 'content-type': 'application/json' },
      }),
    ],
    [
      'long',
      new Response('x'.repeat(4096), { status: 502, headers: { 'content-type': 'text/plain' } }),
    ],
    [
      'slow',
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('slow '))
            setTimeout(() => controller.enqueue(new TextEncoder().encode('tail')), 5000)
          },
        }),
        { status: 502, headers: { 'content-type': 'text/plain' } },
      ),
    ],
  ]

  for (const [label, mocked] of cases) {
    globalThis.fetch = (async () => mocked) as typeof fetch
    const detail = await sendSideChatDetail(fixtureVm, 'test-123abc', 'same-chat', 'hello')
    assert.equal(detail.outcome, 'not_sent', label)
    assert.equal(detail.failureKind, 'upgrade_not_101', label)
    assert.equal(detail.connectStatus, 502, label)
    assert.ok(detail.upgradeConnectLog?.body_kind, label)
    const line = deliveryAlarmLogLine(
      mergeUpgradeConnectLog(
        {
          lease_count: 1,
          vm_leased: true,
          claim_empty: null,
          stage: 'connect',
          connect_status: 502,
          post_status: null,
          failure_kind: 'upgrade_not_101',
          result: 'not_sent',
          ms: 1,
          retry: false,
        },
        detail.upgradeConnectLog,
      ),
    )
    assert.doesNotMatch(line, /hello|Bad Gateway|"msg":|xxxx{4,}/i)
    assertDeliveryLogSanitized(line)
  }
})