import { get, put } from '@vercel/blob'
import type Stripe from 'stripe'
import {
  CATALOG,
  catalogForClient,
  catalogItemByStripePriceId,
  clientBookBySlug,
  clientBooks,
  type ClientBook,
  type ClientCatalogItem,
} from '@/lib/catalog'
import { retrieveCheckoutSession } from '@/lib/checkoutSession'

const INVENTORY_BLOB_PATH = 'shop-inventory.json'
const MAX_APPLIED_SESSIONS = 250

type AppliedSession = { id: string; at: string }

type InventoryFile = {
  quantities: Record<string, number>
  appliedSessions: AppliedSession[]
}

function trackedCatalogIds(): string[] {
  return CATALOG.filter((item) => typeof item.stockCount === 'number').map((item) => item.id)
}

function seedQuantities(): Record<string, number> {
  const quantities: Record<string, number> = {}
  for (const item of CATALOG) {
    if (typeof item.stockCount === 'number') {
      quantities[item.id] = Math.max(0, item.stockCount)
    }
  }
  return quantities
}

function blobConfigured(): boolean {
  return Boolean(process.env.BLOB_READ_WRITE_TOKEN?.trim())
}

async function readInventoryFile(): Promise<InventoryFile | null> {
  if (!blobConfigured()) return null

  try {
    const result = await get(INVENTORY_BLOB_PATH, { access: 'private', useCache: false })
    if (!result || result.statusCode !== 200 || !result.stream) return null

    const raw = await new Response(result.stream).text()
    const parsed = JSON.parse(raw) as InventoryFile
    if (!parsed || typeof parsed !== 'object' || !parsed.quantities) return null
    return {
      quantities: parsed.quantities,
      appliedSessions: Array.isArray(parsed.appliedSessions) ? parsed.appliedSessions : [],
    }
  } catch (error) {
    console.error('[stock] failed to read inventory blob:', error)
    return null
  }
}

async function writeInventoryFile(file: InventoryFile): Promise<void> {
  if (!blobConfigured()) {
    throw new Error('BLOB_READ_WRITE_TOKEN is not configured')
  }

  await put(INVENTORY_BLOB_PATH, JSON.stringify(file), {
    access: 'private',
    addRandomSuffix: false,
    allowOverwrite: true,
    contentType: 'application/json',
    token: process.env.BLOB_READ_WRITE_TOKEN,
  })
}

function mergeWithSeed(stored: Record<string, number> | null): Record<string, number> {
  const quantities = seedQuantities()
  if (!stored) return quantities
  for (const id of trackedCatalogIds()) {
    if (typeof stored[id] === 'number' && Number.isFinite(stored[id])) {
      quantities[id] = Math.max(0, Math.floor(stored[id]))
    }
  }
  return quantities
}

/** Live stock map for every catalogue id that tracks inventory. */
export async function getLiveStockMap(): Promise<Record<string, number>> {
  const file = await readInventoryFile()
  return mergeWithSeed(file?.quantities ?? null)
}

export async function getLiveStockCount(catalogId: string): Promise<number | undefined> {
  const item = CATALOG.find((c) => c.id === catalogId)
  if (!item || typeof item.stockCount !== 'number') return undefined
  const map = await getLiveStockMap()
  return map[catalogId]
}

function applyStockToClientItem(
  item: ClientCatalogItem,
  stockMap: Record<string, number>,
): ClientCatalogItem {
  if (typeof item.stockCount !== 'number') return item
  const live = stockMap[item.id]
  if (typeof live !== 'number') return item
  return { ...item, stockCount: live }
}

export async function catalogForClientWithStock(): Promise<ClientCatalogItem[]> {
  const stockMap = await getLiveStockMap()
  return catalogForClient().map((item) => applyStockToClientItem(item, stockMap))
}

export async function clientBookBySlugWithStock(slug: string): Promise<ClientBook | undefined> {
  const book = clientBookBySlug(slug)
  if (!book) return undefined
  const stockMap = await getLiveStockMap()
  return {
    ...book,
    editions: book.editions.map((item) => applyStockToClientItem(item, stockMap)),
  }
}

export async function clientBooksWithStock(): Promise<ClientBook[]> {
  const stockMap = await getLiveStockMap()
  return clientBooks().map((book) => ({
    ...book,
    editions: book.editions.map((item) => applyStockToClientItem(item, stockMap)),
  }))
}

function pruneAppliedSessions(sessions: AppliedSession[]): AppliedSession[] {
  if (sessions.length <= MAX_APPLIED_SESSIONS) return sessions
  return sessions.slice(sessions.length - MAX_APPLIED_SESSIONS)
}

/**
 * Decrement tracked stock for a paid checkout. Idempotent per Stripe session id.
 * No-op when Blob is not configured (local/dev) — catalogue seed remains the display value.
 */
export async function applyPaidCheckoutToStock(sessionId: string): Promise<void> {
  if (!sessionId.startsWith('cs_')) return
  if (!blobConfigured()) {
    console.warn('[stock] skip decrement — BLOB_READ_WRITE_TOKEN missing')
    return
  }

  const existing = await readInventoryFile()
  if (existing?.appliedSessions.some((s) => s.id === sessionId)) {
    return
  }

  const session = await retrieveCheckoutSession(sessionId)
  if (!session || session.payment_status !== 'paid' || session.status !== 'complete') {
    return
  }

  const quantities = mergeWithSeed(existing?.quantities ?? null)
  let changed = false

  for (const li of session.line_items?.data ?? []) {
    const price = li.price
    if (!price || typeof price === 'string') continue
    if ('deleted' in price && price.deleted) continue
    const product = catalogItemByStripePriceId(price.id)
    if (!product || typeof product.stockCount !== 'number') continue
    const qty = li.quantity ?? 0
    if (qty < 1) continue
    const current = quantities[product.id] ?? product.stockCount
    quantities[product.id] = Math.max(0, current - qty)
    changed = true
  }

  const appliedSessions = pruneAppliedSessions([
    ...(existing?.appliedSessions ?? []),
    { id: sessionId, at: new Date().toISOString() },
  ])

  // Always persist the session as applied (even if no tracked SKUs) to keep retries cheap.
  if (!changed && !existing) {
    await writeInventoryFile({ quantities, appliedSessions })
    return
  }

  await writeInventoryFile({ quantities, appliedSessions })
}

/** Manual restock / correction for a tracked SKU (writes Blob inventory). */
export async function setLiveStockCount(catalogId: string, count: number): Promise<void> {
  const item = CATALOG.find((c) => c.id === catalogId)
  if (!item || typeof item.stockCount !== 'number') {
    throw new Error(`Catalogue id ${catalogId} is not stock-tracked`)
  }
  if (!Number.isFinite(count) || count < 0) {
    throw new Error('Stock count must be a non-negative number')
  }

  const existing = await readInventoryFile()
  const quantities = mergeWithSeed(existing?.quantities ?? null)
  quantities[catalogId] = Math.floor(count)
  await writeInventoryFile({
    quantities,
    appliedSessions: existing?.appliedSessions ?? [],
  })
}
