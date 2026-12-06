import { createHmac, timingSafeEqual } from 'crypto'
import type { FreeDownloadFormat } from '@/lib/catalog'
import { downloadLinkMaxAgeDays } from '@/lib/checkoutSession'

export type DownloadTokenClaims = {
  sessionId: string
  catalogId: string
  format: FreeDownloadFormat
  exp: number
}

type TokenPayload = {
  s: string
  c: string
  f: FreeDownloadFormat
  e: number
}

function tokenSecret(): string {
  const dedicated = process.env.SHOP_DOWNLOAD_TOKEN_SECRET?.trim()
  if (dedicated) return dedicated
  const stripe = process.env.STRIPE_SECRET_KEY?.trim()
  if (stripe) return stripe
  return ''
}

function sign(payloadB64: string, secret: string): string {
  return createHmac('sha256', secret).update(payloadB64).digest('base64url')
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

function encodePayload(claims: TokenPayload): string {
  return Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url')
}

function decodePayload(payloadB64: string): TokenPayload | null {
  let raw: unknown
  try {
    raw = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  const sessionId = typeof obj.s === 'string' ? obj.s : ''
  const catalogId = typeof obj.c === 'string' ? obj.c : ''
  const format = obj.f === 'pdf' || obj.f === 'epub' ? obj.f : null
  const exp = typeof obj.e === 'number' ? obj.e : Number(obj.e)
  if (!sessionId.startsWith('cs_') || !catalogId || !format || !Number.isFinite(exp)) {
    return null
  }
  return { s: sessionId, c: catalogId, f: format, e: exp }
}

/** Mint a signed, opaque download token bound to session + catalogue + format. */
export function mintDownloadToken(
  sessionId: string,
  catalogId: string,
  format: FreeDownloadFormat,
  sessionCreatedUnix: number,
): string | null {
  const secret = tokenSecret()
  if (!secret || !sessionId.startsWith('cs_') || !catalogId) return null

  const exp = sessionCreatedUnix + downloadLinkMaxAgeDays() * 24 * 60 * 60
  const payloadB64 = encodePayload({ s: sessionId, c: catalogId, f: format, e: exp })
  return `${payloadB64}.${sign(payloadB64, secret)}`
}

/** Verify signature + expiry. Does not check Stripe payment — caller must. */
export function verifyDownloadToken(token: string): DownloadTokenClaims | null {
  const secret = tokenSecret()
  if (!secret) return null

  const dot = token.indexOf('.')
  if (dot <= 0 || dot !== token.lastIndexOf('.')) return null
  const payloadB64 = token.slice(0, dot)
  const sig = token.slice(dot + 1)
  if (!payloadB64 || !sig) return null

  const expected = sign(payloadB64, secret)
  if (!safeEqual(sig, expected)) return null

  const payload = decodePayload(payloadB64)
  if (!payload) return null
  if (Math.floor(Date.now() / 1000) > payload.e) return null

  return {
    sessionId: payload.s,
    catalogId: payload.c,
    format: payload.f,
    exp: payload.e,
  }
}
