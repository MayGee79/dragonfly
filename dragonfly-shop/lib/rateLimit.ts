import { Ratelimit } from '@upstash/ratelimit'
import { Redis } from '@upstash/redis'
import { NextResponse } from 'next/server'
import type { NextRequest } from 'next/server'

const RATE_LIMIT_PREFIX = 'dragonfly-shop'

type RateLimitRule = {
  key: string
  limit: number
  windowSeconds: number
}

const ratelimitByRule = new Map<string, Ratelimit>()

/** Per-isolate sliding window used only when Upstash is missing (never fail-open in production). */
type MemoryBucket = { count: number; windowStartMs: number }
const memoryBuckets = new Map<string, MemoryBucket>()
let warnedMissingUpstash = false

function isRateLimitConfigured(): boolean {
  return Boolean(process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN)
}

function getRatelimit(rule: RateLimitRule): Ratelimit | null {
  if (!isRateLimitConfigured()) return null

  const cacheKey = `${rule.key}:${rule.limit}:${rule.windowSeconds}`
  let ratelimit = ratelimitByRule.get(cacheKey)
  if (!ratelimit) {
    ratelimit = new Ratelimit({
      redis: Redis.fromEnv(),
      limiter: Ratelimit.slidingWindow(rule.limit, `${rule.windowSeconds} s`),
      prefix: `${RATE_LIMIT_PREFIX}:${rule.key}`,
    })
    ratelimitByRule.set(cacheKey, ratelimit)
  }
  return ratelimit
}

function clientIp(request: NextRequest | Request): string {
  const forwarded = request.headers.get('x-forwarded-for')
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim()
    if (first) return first
  }
  const realIp = request.headers.get('x-real-ip')?.trim()
  if (realIp) return realIp
  return 'unknown'
}

function tooManyRequestsResponse(retryAfterSeconds: number, asJson: boolean): NextResponse {
  const headers = { 'Retry-After': String(retryAfterSeconds) }
  if (asJson) {
    return NextResponse.json(
      { error: 'Too many requests. Please wait a moment and try again.' },
      { status: 429, headers },
    )
  }
  return new NextResponse('Too many requests. Please wait a moment and try again.', {
    status: 429,
    headers: { ...headers, 'Content-Type': 'text/plain; charset=utf-8' },
  })
}

function enforceMemoryRateLimit(
  request: NextRequest,
  rule: RateLimitRule,
): NextResponse | null {
  if (!warnedMissingUpstash && process.env.VERCEL_ENV === 'production') {
    warnedMissingUpstash = true
    console.error(
      '[rateLimit] UPSTASH_REDIS_REST_URL / TOKEN missing — using per-isolate memory limits. Connect Upstash Redis for distributed limits.',
    )
  }

  const ip = clientIp(request)
  const bucketKey = `${rule.key}:${ip}`
  const now = Date.now()
  const windowMs = rule.windowSeconds * 1000
  const existing = memoryBuckets.get(bucketKey)

  if (!existing || now - existing.windowStartMs >= windowMs) {
    memoryBuckets.set(bucketKey, { count: 1, windowStartMs: now })
    return null
  }

  if (existing.count >= rule.limit) {
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((existing.windowStartMs + windowMs - now) / 1000),
    )
    const asJson = request.nextUrl.pathname.startsWith('/api/')
    return tooManyRequestsResponse(retryAfterSeconds, asJson)
  }

  existing.count += 1
  return null
}

export async function enforceRateLimit(
  request: NextRequest,
  rule: RateLimitRule,
): Promise<NextResponse | null> {
  const ratelimit = getRatelimit(rule)
  if (!ratelimit) {
    // Dev/preview: skip when Redis unset. Production: never fail-open — use memory fallback.
    if (process.env.VERCEL_ENV === 'production') {
      return enforceMemoryRateLimit(request, rule)
    }
    return null
  }

  const ip = clientIp(request)
  const { success, reset } = await ratelimit.limit(`${rule.key}:${ip}`)
  if (success) return null

  const retryAfterSeconds = Math.max(1, Math.ceil((reset - Date.now()) / 1000))
  const asJson = request.nextUrl.pathname.startsWith('/api/')
  return tooManyRequestsResponse(retryAfterSeconds, asJson)
}

export const SHOP_RATE_LIMITS = {
  checkout: { key: 'checkout', limit: 15, windowSeconds: 60 },
  download: { key: 'download', limit: 60, windowSeconds: 60 },
  newsletterSignup: { key: 'newsletter-signup', limit: 10, windowSeconds: 60 },
  success: { key: 'success', limit: 30, windowSeconds: 60 },
} as const satisfies Record<string, RateLimitRule>
