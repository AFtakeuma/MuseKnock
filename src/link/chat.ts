import type { Outcome } from '../delivery.ts'
import { sideChatId } from '../muse-device.ts'
import { startNoise } from './noise.ts'
import {
  type LinkFailureKind,
  type LinkStage,
  type SideChatSendDetail,
  outcomeFromDetail,
} from './send-detail.ts'
import { buildUpgradeConnectLogFieldsBounded } from './upgrade-connect-log.ts'
import {
  bodyEnvelope,
  cancelEnvelope,
  ControlMessages,
  controlMessage,
  fragments,
  requestEnvelope,
  ResponseFrames,
} from './wire.ts'

export type Vm = {
  noiseHost: string
  vmId: string
  vmToken: string
  fetchVmsHostMatch?: boolean | null
  fetchVmsDefault?: boolean
}

const controlStream = 1
const lookupStream = 2
const postStream = 3

function readPackets(socket: WebSocket, signal: AbortSignal) {
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>(
    {
      start(controller) {
        let stopped = false
        function stop() {
          if (stopped) return
          stopped = true
          controller.error(new Error('Muse Link connection ended'))
        }
        socket.addEventListener('message', ({ data }) => {
          if (stopped) return
          if (
            !(data instanceof ArrayBuffer) ||
            data.byteLength < 16 ||
            data.byteLength > 65_535 ||
            (controller.desiredSize ?? 0) <= 0
          ) {
            stop()
            return
          }
          controller.enqueue(new Uint8Array(data))
        })
        socket.addEventListener('close', () => {
          if (stopped) return
          stopped = true
          controller.close()
        })
        socket.addEventListener('error', stop)
        signal.addEventListener('abort', stop, { once: true })
        if (signal.aborted) stop()
      },
    },
    { highWaterMark: 32 },
  )
  const reader = stream.getReader()
  return async () => {
    const { value, done } = await reader.read()
    if (done) throw new Error('Muse Link connection closed')
    return value
  }
}

async function openChannel(socket: WebSocket, signal: AbortSignal) {
  socket.binaryType = 'arraybuffer'
  const receive = readPackets(socket, signal)
  function send(data: Uint8Array<ArrayBuffer>) {
    signal.throwIfAborted()
    if (socket.readyState !== WebSocket.OPEN) throw new Error('Muse Link connection closed')
    socket.send(data)
  }
  const handshake = await startNoise()
  send(handshake.message1)
  const keys = await handshake.finish(await receive())
  send(keys.message3)
  const frames = new ResponseFrames()
  return {
    async write(envelope: Uint8Array) {
      for (const part of fragments(envelope)) {
        send(await keys.encrypt(part))
      }
    },
    async read() {
      while (true) {
        const frame = frames.push(await keys.decrypt(await receive()))
        if (frame) return frame
      }
    },
  }
}

function subscribeRequest(stream: number, sessionId: string) {
  return requestEnvelope(
    stream,
    '/chat/subscribe',
    [
      ['Content-Type', 'application/json'],
      ['Accept', 'application/x-ndjson'],
      ['x-request-id', crypto.randomUUID()],
      ['x-app-id', 'musegadget'],
    ],
    new TextEncoder().encode(JSON.stringify({ session_id: sessionId })),
  )
}

function chatExists(status: number | undefined) {
  if (status === 404) return false
  if (status !== undefined && status >= 200 && status < 300) return true
  throw new Error('Side chat lookup failed')
}

function failureAt(
  stage: LinkStage,
  failureKind: LinkFailureKind,
  outcome: Outcome,
  extra: Partial<SideChatSendDetail> = {},
): SideChatSendDetail {
  return { outcome, stage, failureKind, ...extra }
}

function classifyLinkError(stage: LinkStage, failure: Outcome, signal: AbortSignal): LinkFailureKind {
  if (signal.aborted) return 'aborted'
  if (stage === 'handshake') return 'handshake_failed'
  if (failure === 'unknown') return 'unknown_error'
  switch (stage) {
    case 'register':
      return 'registration_rejected'
    case 'lookup':
      return 'lookup_failed'
    case 'post':
      return 'unknown_error'
    default:
      return 'link_closed'
  }
}

export async function sendOverLink(
  socket: WebSocket,
  nodeId: string,
  sessionId: string,
  message: string,
  signal: AbortSignal,
): Promise<Outcome> {
  return outcomeFromDetail(await sendOverLinkDetail(socket, nodeId, sessionId, message, signal))
}

export async function sendOverLinkDetail(
  socket: WebSocket,
  nodeId: string,
  sessionId: string,
  message: string,
  signal: AbortSignal,
): Promise<SideChatSendDetail> {
  let stage: LinkStage = 'handshake'
  let failure: Outcome = 'not_sent'
  let connectStatus = 101
  let postStatus: number | undefined
  try {
    const { write, read } = await openChannel(socket, signal)
    stage = 'register'
    const registration = crypto.randomUUID()
    await write(requestEnvelope(controlStream, '/link-control', []))
    await write(
      bodyEnvelope(
        controlStream,
        controlMessage({
          type: 'req',
          id: registration,
          method: 'link.register',
          params: {
            node_id: nodeId,
            display_name: 'MuseKnock',
            platform: 'linux',
            version: '0.1.0',
            device_family: 'gadget',
            model_id: 'museknock',
            metadata: { model_name: 'MuseKnock' },
            is_wakeup_supported: false,
            commands_v2: {},
          },
        }),
      ),
    )

    const messages = new ControlMessages()
    let awaitingStream = controlStream
    let chatStatus: number | undefined
    let chatBytes = 0
    let acknowledgement = ''
    const decoder = new TextDecoder('utf-8', { fatal: true })
    while (true) {
      const frame = await read()
      if (frame.stream !== controlStream && frame.stream !== awaitingStream) continue
      if (frame.reset) {
        return failureAt(stage, 'stream_reset', failure, { connectStatus, postStatus })
      }
      if (frame.stream === controlStream) {
        if (
          frame.ended ||
          (frame.status !== undefined && (frame.status < 200 || frame.status >= 300))
        ) {
          return failureAt(stage, 'control_closed', failure, {
            connectStatus: frame.status ?? connectStatus,
          })
        }
        for (const reply of messages.push(frame.body)) {
          if (reply.event === 'link.unpaired' || reply.event === 'node.unpaired')
            return failureAt(stage, 'device_unpaired', failure, { connectStatus })
          if (awaitingStream !== controlStream || reply.id !== registration || reply.method !== undefined) continue
          if (reply.error || reply.ok === false)
            return failureAt(stage, 'registration_rejected', 'not_sent', { connectStatus })
          stage = 'lookup'
          awaitingStream = lookupStream
          await write(subscribeRequest(lookupStream, sessionId))
        }
      } else if (frame.stream === lookupStream) {
        stage = 'lookup'
        if (!chatExists(frame.status))
          return { outcome: 'side_chat_missing', stage: 'lookup', connectStatus }
        if (!frame.ended) await write(cancelEnvelope(lookupStream))
        stage = 'post'
        awaitingStream = postStream
        const headers: [string, string][] = [
          ['Content-Type', 'application/json'],
          ['x-request-id', crypto.randomUUID()],
          ['x-app-id', 'musegadget'],
        ]
        const body = new TextEncoder().encode(
          JSON.stringify({
            message,
            output_modality: 'text',
            device_id: nodeId,
            session_id: sessionId,
          }),
        )
        if (body.length <= 64 * 1024) {
          await write(requestEnvelope(postStream, '/chat/stream', headers, body))
        } else {
          await write(requestEnvelope(postStream, '/chat/stream', headers))
          for (let start = 0; start < body.length; start += 16 * 1024) {
            const end = Math.min(start + 16 * 1024, body.length)
            await write(bodyEnvelope(postStream, body.subarray(start, end), end === body.length))
          }
        }
        // The socket now has the complete request. Retrying after a lost acknowledgement could post twice.
        failure = 'unknown'
      } else {
        stage = 'post'
        if (frame.status !== undefined) {
          if (chatStatus !== undefined || frame.status < 100 || frame.status > 599)
            return failureAt('post', 'invalid_response', failure, { connectStatus, postStatus })
          if (frame.status === 429)
            return failureAt('post', 'post_429', 'not_sent', { connectStatus, postStatus: 429 })
          chatStatus = frame.status
          postStatus = frame.status
        }
        chatBytes += frame.body.length
        if (chatStatus === undefined || chatBytes > 1024 * 1024)
          return failureAt('post', 'invalid_response', failure, { connectStatus, postStatus })
        acknowledgement += decoder.decode(frame.body, { stream: !frame.ended })
        if (frame.ended) {
          stage = 'complete'
          if (chatStatus < 200 || chatStatus >= 300)
            return { outcome: 'unknown', stage: 'complete', connectStatus, postStatus }
          const reply: unknown = JSON.parse(acknowledgement)
          const outcome = reply !== null && typeof reply === 'object' && !Array.isArray(reply)
            ? 'sent'
            : 'unknown'
          return { outcome, stage: 'complete', connectStatus, postStatus }
        }
      }
    }
  } catch {
    const failureKind = classifyLinkError(stage, failure, signal)
    return { outcome: failure, stage, connectStatus, postStatus, failureKind }
  }
}

async function withLink<T>(
  vm: Vm,
  timeout: number,
  run: (socket: WebSocket, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout)
  let socket: (WebSocket & { accept(): void }) | undefined
  try {
    const url = new URL('https://' + vm.noiseHost + '/v1/noise')
    url.searchParams.set('vm_id', vm.vmId)
    const response = await fetch(url, {
      headers: { Upgrade: 'websocket', Authorization: 'Bearer ' + vm.vmToken },
      redirect: 'manual',
      signal: controller.signal,
    })
    socket = (response as Response & { webSocket?: typeof socket }).webSocket
    if (response.status !== 101 || !socket) {
      await response.body?.cancel()
      throw new Error('Muse Link upgrade failed')
    }
    socket.accept()
    return await run(socket, controller.signal)
  } finally {
    clearTimeout(timer)
    controller.abort()
    try {
      if (socket && socket.readyState < 2) socket.close(1000)
    } catch {
      // The peer may have closed while this Worker was finishing the receipt.
    }
  }
}

async function withLinkDetail(
  vm: Vm,
  timeout: number,
  run: (socket: WebSocket, signal: AbortSignal) => Promise<SideChatSendDetail>,
): Promise<SideChatSendDetail> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout)
  let socket: (WebSocket & { accept(): void }) | undefined
  try {
    const url = new URL('https://' + vm.noiseHost + '/v1/noise')
    url.searchParams.set('vm_id', vm.vmId)
    const response = await fetch(url, {
      headers: { Upgrade: 'websocket', Authorization: 'Bearer ' + vm.vmToken },
      redirect: 'manual',
      signal: controller.signal,
    })
    socket = (response as Response & { webSocket?: typeof socket }).webSocket
    if (response.status !== 101 || !socket) {
      let upgradeConnectLog: SideChatSendDetail['upgradeConnectLog'] | undefined
      if (response.status !== 101) {
        try {
          upgradeConnectLog = await buildUpgradeConnectLogFieldsBounded(response, {
            fetchVmsHostMatch: vm.fetchVmsHostMatch,
            fetchVmsDefault: vm.fetchVmsDefault,
          })
        } catch {
          try {
            await response.body?.cancel()
          } catch {
            // Logging failed; delivery semantics stay the same.
          }
        }
      } else {
        await response.body?.cancel()
      }
      const failureKind: LinkFailureKind =
        response.status === 101 ? 'upgrade_failed' : 'upgrade_not_101'
      return failureAt('connect', failureKind, 'not_sent', {
        connectStatus: response.status,
        ...(upgradeConnectLog ? { upgradeConnectLog } : {}),
      })
    }
    socket.accept()
    return await run(socket, controller.signal)
  } catch {
    if (controller.signal.aborted) {
      return failureAt('connect', 'link_timeout', 'not_sent')
    }
    return failureAt('connect', 'upgrade_failed', 'not_sent')
  } finally {
    clearTimeout(timer)
    controller.abort()
    try {
      if (socket && socket.readyState < 2) socket.close(1000)
    } catch {
      // The peer may have closed while this Worker was finishing the receipt.
    }
  }
}

export async function sendSideChat(
  vm: Vm,
  nodeId: string,
  sessionId: string,
  message: string,
): Promise<Outcome> {
  return outcomeFromDetail(await sendSideChatDetail(vm, nodeId, sessionId, message))
}

export async function sendSideChatDetail(
  vm: Vm,
  nodeId: string,
  sessionId: string,
  message: string,
): Promise<SideChatSendDetail> {
  if (!nodeId || !sideChatId.test(sessionId)) {
    return failureAt('connect', 'invalid_session', 'not_sent')
  }
  return await withLinkDetail(vm, 75_000, (socket, signal) =>
    sendOverLinkDetail(socket, nodeId, sessionId, message, signal),
  )
}

export function sideChatExists(vm: Vm, sessionId: string): Promise<boolean> {
  return withLink(vm, 15_000, async (socket, signal) => {
    const { write, read } = await openChannel(socket, signal)
    await write(subscribeRequest(1, sessionId))
    const frame = await read()
    if (frame.stream !== 1 || frame.reset) throw new Error('Invalid side chat lookup response')
    return chatExists(frame.status)
  })
}