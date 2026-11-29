// Vision extraction of Components & Accessories (Name + SKU / Product Code + Category + UOM/Pack)
// from a screenshot of a manufacturer's Accessories modal, webpage, or PDF spec table.
//
// Designed for brands whose accessories sit inside JS-rendered drawers (e.g. James Hardie
// TimberTech's Accessories modal with Product Codes 700043, 700049, 700032...) where plain
// HTML scraping cannot see the items and brochures omit SKUs.

import { NextRequest, NextResponse } from 'next/server'
import { getStudioSession } from '@/lib/studio-auth/session'
import { createStudioServiceClient } from '@/lib/supabase/service'

export const runtime = 'nodejs'
export const maxDuration = 60

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ALLOWED_MIME = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const MAX_BYTES = 10 * 1024 * 1024

type ExtractedAccessory = {
  name: string
  sku?: string | null
  category?: string | null
  uom?: string | null
  description?: string | null
  role?: 'required' | 'optional' | 'accessory' | null
}

const PACK_UOMS = new Set(['pack', 'box', 'roll', 'carton', 'bag', 'kit', 'tub', 'bucket', 'bundle'])
const PACK_COUNT_RE =
  /\b\d+(?:\.\d+)?\s*(?:pk|pcs?|pieces?|lengths?|boards?|clips?|screws?|fasteners?|plugs?|strips?|sheets?|units?|caps?|m\b|lm\b|metres?|meters?|kg\b|g\b|l\b|ml\b)|\b(?:pack|box|roll|carton|bag|kit|tub)\s+of\s+\d+|\bper\s+(?:pack|box|roll|carton|bag|kit|tub)\b/i

function enforceUomRule(
  uom: string | null | undefined,
  name: string,
  description: string | null | undefined,
): { uom: string; description: string | null } {
  const raw = (uom || '').trim()
  const lc = raw.toLowerCase()
  const desc = (description || '').trim() || null
  if (!raw) {
    // Infer pack if name explicitly mentions e.g. "400pk" or "Kit"
    const pkMatch = name.match(/\b(\d+)\s*pk\b/i)
    if (pkMatch) {
      const note = `${pkMatch[1]} pieces per pack`
      return { uom: 'pack', description: desc ? `${desc} (${note})` : note }
    }
    return { uom: 'each', description: desc }
  }
  if (!PACK_UOMS.has(lc)) return { uom: raw, description: desc }
  if (PACK_COUNT_RE.test(`${name} ${desc || ''}`)) return { uom: raw, description: desc }
  return { uom: 'each', description: desc }
}

function dedupeKey(value: string | null | undefined): string {
  if (!value) return ''
  return value
    .replace(/[™®©]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

const VISION_PROMPT = `You are BuildQuote's construction component & accessory extractor.
Inspect this screenshot of a manufacturer's accessories list, product grid, or spec table and extract EVERY accessory / component / fastener / tool / trim shown.

Rules:
1. Extract the EXACT item name verbatim (preserve ™/® if shown, and pack counts like "400pk").
2. Extract the EXACT SKU / Product Code / Part Number (e.g. "700043", "700049") whenever visible. Never invent a SKU.
3. Set category to one of: "Clips", "Screws", "Fasteners", "Plugs", "Tools", "Trims", "Adhesives & Sealants", "Subfloor", "Accessories".
4. STRICT UOM RULE: Only use "pack", "box", "kit", "roll", "bag", "tub", or "carton" as uom if the exact quantity/length inside is stated (e.g. "400pk" -> uom: "pack", description: "400 pieces per pack"). Otherwise set uom to "each".
5. Set role to "required", "optional", or "accessory" (default "accessory").
6. Return JSON ONLY (no markdown fences, no commentary):
{
  "components": [
    {
      "name": "string",
      "sku": "string or null",
      "category": "string or null",
      "uom": "string",
      "description": "string or null",
      "role": "required | optional | accessory"
    }
  ]
}`

async function callAnthropicVision(
  apiKey: string,
  base64: string,
  mediaType: string,
  systemName: string,
): Promise<ExtractedAccessory[]> {
  const preferred = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5'
  const models = Array.from(new Set([preferred, 'claude-sonnet-5', 'claude-sonnet-4-6']))
  let lastErr = 'Anthropic API call failed.'

  for (const model of models) {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: 4000,
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'image',
                source: { type: 'base64', media_type: mediaType, data: base64 },
              },
              {
                type: 'text',
                text: `${VISION_PROMPT}\n\nTarget system: ${systemName}`,
              },
            ],
          },
        ],
      }),
    })

    if (!res.ok) {
      const bodyText = await res.text().catch(() => '')
      lastErr = `Anthropic HTTP ${res.status}: ${bodyText.slice(0, 220)}`
      if (res.status === 404 || /not_found/i.test(bodyText)) continue
      throw new Error(lastErr)
    }

    const payload = (await res.json()) as {
      content?: { type: string; text?: string }[]
    }
    const rawText = (payload.content ?? [])
      .filter((b) => b.type === 'text' && b.text)
      .map((b) => b.text)
      .join('\n')
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')

    const parsed = JSON.parse(rawText) as { components?: ExtractedAccessory[] }
    return Array.isArray(parsed.components) ? parsed.components : []
  }

  throw new Error(lastErr)
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ systemId: string }> }) {
  const { systemId } = await params
  if (!UUID_RE.test(systemId)) {
    return NextResponse.json({ error: 'Invalid system id.' }, { status: 400 })
  }

  const session = await getStudioSession()
  if (!session.profile || !session.user) {
    return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 })
  }

  const form = await req.formData().catch(() => null)
  if (!form) {
    return NextResponse.json({ error: 'Expected multipart form-data with image and manufacturerId.' }, { status: 400 })
  }

  const manufacturerId = String(form.get('manufacturerId') || '')
  const file = form.get('image')
  if (!UUID_RE.test(manufacturerId)) {
    return NextResponse.json({ error: 'manufacturerId is required.' }, { status: 400 })
  }
  if (!(file instanceof File)) {
    return NextResponse.json({ error: 'Screenshot image file is required.' }, { status: 400 })
  }

  const mime = (file.type || '').split(';')[0].toLowerCase()
  if (!ALLOWED_MIME.has(mime)) {
    return NextResponse.json({ error: 'Please upload a PNG, JPG, WebP, or GIF screenshot.' }, { status: 400 })
  }
  if (file.size > MAX_BYTES) {
    return NextResponse.json({ error: 'Screenshot must be under 10 MB.' }, { status: 400 })
  }

  if (session.globalRole !== 'buildquote_admin') {
    if (session.globalRole !== 'manufacturer_user') {
      return NextResponse.json({ error: 'Access denied.' }, { status: 403 })
    }
    const hasMembership = session.memberships.some(
      (m) => m.manufacturerId === manufacturerId && m.status === 'active',
    )
    if (!hasMembership) {
      return NextResponse.json({ error: 'Not a member of this workspace.' }, { status: 403 })
    }
  }

  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) {
    return NextResponse.json({ error: 'ANTHROPIC_API_KEY is not configured on Data Studio.' }, { status: 500 })
  }

  let supabase: ReturnType<typeof createStudioServiceClient>
  try {
    supabase = createStudioServiceClient()
  } catch {
    return NextResponse.json({ error: 'Service role not configured.' }, { status: 500 })
  }

  const { data: sysRow } = await supabase
    .from('staged_systems')
    .select('id, name')
    .eq('id', systemId)
    .eq('manufacturer_id', manufacturerId)
    .maybeSingle()

  if (!sysRow) {
    return NextResponse.json({ error: 'System not found in this workspace.' }, { status: 404 })
  }
  const systemName = (sysRow as { name: string | null }).name ?? 'Product'

  const buf = Buffer.from(await file.arrayBuffer())
  let extracted: ExtractedAccessory[]
  try {
    extracted = await callAnthropicVision(apiKey, buf.toString('base64'), mime, systemName)
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Vision extraction failed.' },
      { status: 502 },
    )
  }

  // Load existing linked components on this system so we backfill SKUs instead of duplicating
  const { data: existingLinks } = await supabase
    .from('staged_system_components')
    .select('id, staged_component_id, sort_order, staged_components(id, name, sku, category, uom, description)')
    .eq('staged_system_id', systemId)

  type ExistingComp = {
    id: string
    name: string
    sku: string | null
    category: string | null
    uom: string | null
    description: string | null
  }
  const existingByName = new Map<string, ExistingComp>()
  const existingBySku = new Map<string, ExistingComp>()
  let nextSort = (existingLinks ?? []).length

  for (const row of (existingLinks ?? []) as unknown as {
    staged_components: ExistingComp | ExistingComp[] | null
  }[]) {
    const comp = Array.isArray(row.staged_components) ? row.staged_components[0] : row.staged_components
    if (!comp) continue
    const nk = dedupeKey(comp.name)
    const sk = dedupeKey(comp.sku)
    if (nk) existingByName.set(nk, comp)
    if (sk) existingBySku.set(sk, comp)
  }

  let added = 0
  let updated = 0

  for (const item of extracted) {
    const cleanName = (item.name || '').trim()
    if (!cleanName) continue
    const cleanSku = (item.sku || '').trim() || null
    const cleanCategory = (item.category || '').trim() || null
    const { uom, description } = enforceUomRule(item.uom, cleanName, item.description)
    const role = item.role === 'required' || item.role === 'optional' ? item.role : 'accessory'

    const nk = dedupeKey(cleanName)
    const sk = dedupeKey(cleanSku)
    const match = (sk && existingBySku.get(sk)) || (nk && existingByName.get(nk)) || null

    if (match) {
      const patch: Record<string, unknown> = {}
      if (cleanSku && !match.sku) patch.sku = cleanSku
      if (cleanCategory && !match.category) patch.category = cleanCategory
      if (uom && !match.uom) patch.uom = uom
      if (description && !match.description) patch.description = description
      if (Object.keys(patch).length > 0) {
        const { error: uErr } = await supabase
          .from('staged_components')
          .update(patch)
          .eq('id', match.id)
          .eq('manufacturer_id', manufacturerId)
        if (!uErr) {
          updated += 1
          if (cleanSku) {
            match.sku = cleanSku
            existingBySku.set(dedupeKey(cleanSku), match)
          }
        }
      }
      continue
    }

    const { data: created, error: cErr } = await supabase
      .from('staged_components')
      .insert({
        manufacturer_id: manufacturerId,
        name: cleanName,
        sku: cleanSku,
        category: cleanCategory,
        uom,
        description,
        sort_order: nextSort,
        extraction_confidence: 0.9,
      })
      .select('id, name, sku, category, uom, description')
      .single()

    if (cErr || !created) continue
    const createdComp = created as ExistingComp

    const { error: lErr } = await supabase.from('staged_system_components').insert({
      staged_system_id: systemId,
      staged_component_id: createdComp.id,
      role,
      sort_order: nextSort,
      extraction_confidence: 0.9,
    })
    if (!lErr) {
      added += 1
      nextSort += 1
      if (nk) existingByName.set(nk, createdComp)
      if (sk) existingBySku.set(sk, createdComp)
    }
  }

  return NextResponse.json({
    ok: true,
    totalExtracted: extracted.length,
    added,
    updated,
  })
}
