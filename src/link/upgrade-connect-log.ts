export const NOISE_UPGRADE_TARGET_HOST = 'hatch.metaaivm.com'

export type UpgradeBodyKind = 'empty' | 'html_bad_gateway' | 'json_error' | 'text_other'

export type UpgradeConnectLogFields = {
  server?: string
  'content-type'?: string
  'retry-after'?: string
  via?: string
  body_kind: UpgradeBodyKind
  body_code?: string
  fetch_vms_host_match: boolean | null
  fetch_vms_default: boolean
}

const HEADER_NAMES = ['server', 'content-type', 'retry-after', 'via'] as const
const BODY_SAMPLE_MAX = 2048
const BODY_SAMPLE_MS = 1000
const HEADER_VALUE_MAX = 60
const SAFE_JSON_CODE = /^[a-z0-9_-]{1,40}$/

export function truncateUpgradeHeaderValue(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length <= HEADER_VALUE_MAX) return trimmed
  return trimmed.slice(0, HEADER_VALUE_MAX)
}

export function pickUpgradeResponseHeaders(headers: Headers): Partial<
  Pick<UpgradeConnectLogFields, 'server' | 'content-type' | 'retry-after' | 'via'>
> {
  const out: Partial<
    Pick<UpgradeConnectLogFields, 'server' | 'content-type' | 'retry-after' | 'via'>
  > = {}
  for (const name of HEADER_NAMES) {
    const raw = headers.get(name)
    if (raw === null) continue
    const key = name as 'server' | 'content-type' | 'retry-after' | 'via'
    out[key] = truncateUpgradeHeaderValue(raw)
  }
  return out
}

export function fetchVmsHostMatchesTarget(
  wsUrl: string | null | undefined,
  vmUrl: string | null | undefined,
  targetHost: string = NOISE_UPGRADE_TARGET_HOST,
): boolean | null {
  const hosts: string[] = []
  for (const raw of [wsUrl, vmUrl]) {
    if (!raw) continue
    try {
      hosts.push(new URL(raw).hostname.toLowerCase())
    } catch {
      return false
    }
  }
  if (!hosts.length) return null
  const expected = targetHost.toLowerCase()
  return hosts.every((host) => host === expected)
}

export function classifyUpgradeBodySample(
  bytes: Uint8Array,
  contentType: string | undefined,
): Pick<UpgradeConnectLogFields, 'body_kind' | 'body_code'> {
  if (!bytes.length) return { body_kind: 'empty' }
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes)
  const ct = (contentType || '').toLowerCase()
  const trimmed = text.trimStart()
  const lower = trimmed.toLowerCase()

  const tryJson = ct.includes('json') || trimmed.startsWith('{') || trimmed.startsWith('[')
  if (tryJson) {
    try {
      const parsed: unknown = JSON.parse(text)
      const code = extractSafeJsonCode(parsed)
      return code
        ? { body_kind: 'json_error', body_code: code }
        : { body_kind: 'json_error' }
    } catch {
      return { body_kind: 'json_error' }
    }
  }

  if (
    ct.includes('text/html') ||
    lower.startsWith('<!doctype') ||
    lower.startsWith('<html')
  ) {
    return { body_kind: 'html_bad_gateway' }
  }

  return { body_kind: 'text_other' }
}

function extractSafeJsonCode(parsed: unknown): string | undefined {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const record = parsed as Record<string, unknown>
  for (const key of ['code', 'error'] as const) {
    const value = record[key]
    if (typeof value === 'string' && SAFE_JSON_CODE.test(value)) return value
    if (typeof value === 'number' && Number.isFinite(value)) {
      const asString = String(Math.trunc(value))
      if (SAFE_JSON_CODE.test(asString)) return asString
    }
  }
  return undefined
}

async function readBodySample(response: Response, signal: AbortSignal): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array()
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (total < BODY_SAMPLE_MAX && !signal.aborted) {
      let chunk: ReadableStreamReadResult<Uint8Array>
      try {
        chunk = await reader.read()
      } catch {
        break
      }
      if (chunk.done) break
      if (chunk.value?.length) {
        const take = Math.min(chunk.value.length, BODY_SAMPLE_MAX - total)
        chunks.push(chunk.value.subarray(0, take))
        total += take
      }
    }
  } finally {
    try {
      await reader.cancel()
    } catch {
      // Ignore cancel errors; the peer may already be gone.
    }
    try {
      await response.body?.cancel()
    } catch {
      // Same as above.
    }
  }
  if (!chunks.length) return new Uint8Array()
  const merged = new Uint8Array(total)
  let offset = 0
  for (const part of chunks) {
    merged.set(part, offset)
    offset += part.length
  }
  return merged
}

export type UpgradeConnectVmMeta = {
  fetchVmsHostMatch?: boolean | null
  fetchVmsDefault?: boolean
}

export async function buildUpgradeConnectLogFields(
  response: Response,
  vmMeta: UpgradeConnectVmMeta,
  signal: AbortSignal,
): Promise<UpgradeConnectLogFields> {
  const headers = pickUpgradeResponseHeaders(response.headers)
  const contentType = response.headers.get('content-type') || undefined
  const bodyBytes = await readBodySample(response, signal)
  const body = classifyUpgradeBodySample(bodyBytes, contentType)
  return {
    ...headers,
    ...body,
    fetch_vms_host_match: vmMeta.fetchVmsHostMatch ?? null,
    fetch_vms_default: vmMeta.fetchVmsDefault === true,
  }
}

export async function buildUpgradeConnectLogFieldsBounded(
  response: Response,
  vmMeta: UpgradeConnectVmMeta,
): Promise<UpgradeConnectLogFields | undefined> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), BODY_SAMPLE_MS)
  try {
    return await buildUpgradeConnectLogFields(response, vmMeta, controller.signal)
  } catch {
    try {
      await response.body?.cancel()
    } catch {
      // Ignore; upgrade failure handling must continue.
    }
    return undefined
  } finally {
    clearTimeout(timer)
  }
}