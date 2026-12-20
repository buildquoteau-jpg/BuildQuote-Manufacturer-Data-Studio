/**
 * Duo Extraction -> Data Studio Staging Writer
 * ============================================
 * Writes a `DuoExtractionResult` (Gemini native PDF + Claude independent auditor)
 * directly into Data Studio's existing Supabase staging tables — zero schema
 * migrations required, 100% compatible with existing Verify / Publish / Knowledge UIs.
 *
 * Safety invariants (matching run_system_identity_parser.py & run_knowledge_parser.py):
 *   1. Never inserts a new staged_systems row — only updates the known stagedSystemId.
 *   2. Never overwrites manufacturer-verified or edited fields (protected via field_verifications).
 *   3. Idempotent across multiple overlapping PDFs (dedupes profiles, colours, components, assertions).
 *   4. Backfills missing SKUs onto existing matching components rather than creating duplicates.
 *   5. Preserves page_number, verbatim quote, review_status (`ai_cross_verified` vs
 *      `needs_human_review`), and Claude audit notes for exception-only human review.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import type { DuoExtractionResult, ExtractedComponent, ExtractedProfile } from './duo-native-pdf'
import { enforceCustomerUom } from './duo-native-pdf'

const VALID_DECK_TYPES = new Set([
  'composite',
  'hardwood',
  'fibre-cement',
  'tiles',
  'modified',
  'subfloor',
  'care',
  'outdoor',
])

const SCALAR_SYSTEM_FIELDS = [
  'description',
  'category',
  'subcategory',
  'deck_type',
  'bal_rating',
  'fire_rating',
  'acoustic_rating',
  'moisture_resistant',
  'structural_grade',
  'australian_made',
] as const

const PROSE_UMBRELLA_WORDS = new Set([
  'system',
  'fastener',
  'fasteners',
  'hidden',
  'clip',
  'clips',
  'screw',
  'screws',
  'plug',
  'plugs',
  'colour',
  'color',
  'matched',
  'decking',
  'stainless',
  'steel',
  'fixing',
  'fixings',
  'and',
  'or',
  'with',
  'the',
  'equivalent',
  'bit',
  'cutting',
  'slot',
  'groove',
  '6mm',
])

export function dedupeKey(value: string | null | undefined): string {
  if (!value) return ''
  return value
    .replace(/[™®©]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

function slugify(value: string): string {
  return value
    .replace(/[™®©]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

export function isVagueComponentDuplicate(
  name: string,
  sku: string | null,
  skuCompTokenSets: Set<string>[],
  systemName = '',
): boolean {
  if (sku && sku.trim()) return false
  if (skuCompTokenSets.length === 0) return false
  const key = dedupeKey(name)
  if (!key) return true
  const tokens = new Set(key.split(' '))
  if (tokens.has('equivalent')) return true
  if (tokens.has('tool') || tokens.has('jig') || tokens.has('gauge') || tokens.has('applicator')) return false
  if (tokens.has('router') && tokens.has('bit')) return false

  const sysTokens = systemName ? dedupeKey(systemName).split(' ') : []
  const umbrella = new Set<string>([...Array.from(PROSE_UMBRELLA_WORDS), ...sysTokens])

  let allUmbrella = true
  for (const t of Array.from(tokens)) {
    if (!umbrella.has(t)) {
      allUmbrella = false
      break
    }
  }
  if (allUmbrella) return true

  const nonGeneric = Array.from(tokens).filter((t) => !umbrella.has(t))
  if (nonGeneric.length > 0 && skuCompTokenSets.some((set) => nonGeneric.every((t) => set.has(t)))) {
    return true
  }
  return false
}

export type ExistingStagedSystem = {
  id: string
  name: string | null
  slug: string | null
  description: string | null
  category: string | null
  subcategory: string | null
  deck_type: string | null
  bal_rating: string | null
  fire_rating: string | null
  acoustic_rating: string | null
  moisture_resistant: boolean | null
  structural_grade: string | null
  australian_made: boolean | null
  custom_technical_attributes: Array<{ label?: string; value?: string }> | null
}

/**
 * Pure helper (unit-testable) that computes the non-destructive `staged_systems`
 * PATCH payload while respecting manufacturer-protected fields.
 */
export function buildSystemUpdatePayload(opts: {
  existing: ExistingStagedSystem
  extraction: DuoExtractionResult['merged']
  systemName: string
  refreshUnverified: boolean
  protectedFields: Set<string>
}): Record<string, unknown> {
  const { existing, extraction, systemName, refreshUnverified, protectedFields } = opts
  const update: Record<string, unknown> = {}

  for (const f of SCALAR_SYSTEM_FIELDS) {
    const cur = existing[f]
    const isEmpty = cur === null || cur === undefined || cur === ''
    const canRefresh = refreshUnverified && !protectedFields.has(f)
    if (!isEmpty && !canRefresh) continue

    let val: unknown = extraction[f]
    if (f === 'deck_type' && typeof val === 'string') {
      const normalized = val.trim().toLowerCase().replace(/_/g, '-')
      val = VALID_DECK_TYPES.has(normalized) ? normalized : null
    }
    if (val !== null && val !== undefined && val !== '') {
      update[f] = val
    }
  }

  if (!existing.slug && systemName) {
    const s = slugify(systemName)
    if (s) update.slug = s
  }

  const existingAttrs = Array.isArray(existing.custom_technical_attributes)
    ? existing.custom_technical_attributes
    : []

  if (refreshUnverified && !protectedFields.has('custom_technical_attributes')) {
    const attrMap = new Map<string, { label: string; value: string }>()
    const order: string[] = []
    for (const a of existingAttrs) {
      const k = dedupeKey(a.label)
      if (k && a.label && a.value) {
        attrMap.set(k, { label: a.label, value: a.value })
        order.push(k)
      }
    }
    let changed = false
    for (const a of extraction.attributes) {
      const k = dedupeKey(a.label)
      if (!k || !a.value) continue
      const prev = attrMap.get(k)
      if (!prev) {
        order.push(k)
        changed = true
      } else if (prev.value !== a.value) {
        changed = true
      }
      attrMap.set(k, { label: a.label, value: a.value })
    }
    if (changed) {
      update.custom_technical_attributes = order.map((k) => attrMap.get(k)!)
    }
  } else {
    const existingKeys = new Set(existingAttrs.map((a) => dedupeKey(a.label)))
    const additions = extraction.attributes
      .filter((a) => a.label && a.value && !existingKeys.has(dedupeKey(a.label)))
      .map((a) => ({ label: a.label, value: a.value }))
    if (additions.length > 0) {
      update.custom_technical_attributes = [...existingAttrs, ...additions]
    }
  }

  return update
}

export interface StagingWriteSummary {
  systemUpdated: boolean
  updatedFields: string[]
  profilesInserted: number
  profilesSkippedDupes: number
  coloursInserted: number
  componentsInserted: number
  componentsBackfilledSku: number
  componentsSkippedDupes: number
  assertionsInserted: number
  assertionsSkippedDupes: number
  documentSummarySaved: boolean
}

export async function writeDuoExtractionToStaging(opts: {
  supabase: SupabaseClient
  manufacturerId: string
  stagedSystemId: string
  sourceDocumentId: string
  systemName: string
  result: DuoExtractionResult
  refreshUnverified?: boolean
}): Promise<StagingWriteSummary> {
  const { supabase, manufacturerId, stagedSystemId, sourceDocumentId, systemName, result } = opts
  const refreshUnverified = opts.refreshUnverified === true
  const merged = result.merged

  // 1) Read existing system + protected manufacturer-verified fields
  const { data: sysRow, error: sysErr } = await supabase
    .from('staged_systems')
    .select(
      'id, name, slug, description, category, subcategory, deck_type, bal_rating, fire_rating, acoustic_rating, moisture_resistant, structural_grade, australian_made, custom_technical_attributes',
    )
    .eq('id', stagedSystemId)
    .single()

  if (sysErr || !sysRow) {
    throw new Error(`staged_systems row ${stagedSystemId} not found: ${sysErr?.message ?? 'missing'}`)
  }

  const protectedFields = new Set<string>()
  const { data: fvRows } = await supabase
    .from('field_verifications')
    .select('field_name, status')
    .eq('entity_type', 'staged_system')
    .eq('entity_id', stagedSystemId)
    .in('status', ['approved', 'edited'])

  for (const r of (fvRows ?? []) as Array<{ field_name?: string }>) {
    if (r.field_name) protectedFields.add(r.field_name)
  }

  const systemUpdate = buildSystemUpdatePayload({
    existing: sysRow as ExistingStagedSystem,
    extraction: merged,
    systemName,
    refreshUnverified,
    protectedFields,
  })

  if (Object.keys(systemUpdate).length > 0) {
    const { error: patchErr } = await supabase
      .from('staged_systems')
      .update(systemUpdate)
      .eq('id', stagedSystemId)
    if (patchErr) {
      throw new Error(`Failed updating staged_systems: ${patchErr.message}`)
    }
  }

  // 2) Profiles (deduped by SKU & profile_name)
  const { data: existingProfiles } = await supabase
    .from('staged_system_profiles')
    .select('profile_name, product_code')
    .eq('staged_system_id', stagedSystemId)

  const seenProfNames = new Set(
    ((existingProfiles ?? []) as Array<{ profile_name?: string | null }>)
      .map((r) => dedupeKey(r.profile_name))
      .filter(Boolean),
  )
  const seenProfCodes = new Set(
    ((existingProfiles ?? []) as Array<{ product_code?: string | null }>)
      .map((r) => dedupeKey(r.product_code))
      .filter(Boolean),
  )

  const newProfiles: Record<string, unknown>[] = []
  merged.profiles.forEach((p: ExtractedProfile, idx: number) => {
    const pName = dedupeKey(p.profile_name)
    const pCode = dedupeKey(p.product_code)
    if ((pCode && seenProfCodes.has(pCode)) || (pName && seenProfNames.has(pName))) return
    if (pCode) seenProfCodes.add(pCode)
    if (pName) seenProfNames.add(pName)

    const uomFixed = enforceCustomerUom(p.uom, p.profile_name, p.pack_format || p.description, 'board')
    newProfiles.push({
      staged_system_id: stagedSystemId,
      profile_name: p.profile_name || 'Profile',
      product_code: p.product_code,
      dimensions: p.dimensions,
      length_mm: p.length_mm,
      width_mm: p.width_mm,
      height_mm: p.height_mm,
      thickness_mm: p.thickness_mm,
      length_m: p.length_m,
      weight_kg: p.weight_kg,
      uom: uomFixed.uom,
      pack_format: p.pack_format ?? uomFixed.description,
      supplier_pack_qty: p.supplier_pack_qty,
      supplier_pack_uom: p.supplier_pack_uom,
      bal_rating: p.bal_rating,
      sort_order: idx,
      parser_notes: JSON.stringify({
        engine: 'duo_native_pdf_v1',
        page_number: p.page_number,
        quote: p.quote,
        product_scope: p.product_scope,
        review_status: p.review_status ?? 'needs_human_review',
        source_pass: p.source_pass ?? 'gemini',
        audit_note: p.audit_note ?? null,
      }),
    })
  })

  if (newProfiles.length > 0) {
    const { error: profErr } = await supabase.from('staged_system_profiles').insert(newProfiles)
    if (profErr) throw new Error(`Failed inserting staged_system_profiles: ${profErr.message}`)
  }

  // 3) Colours (deduped including suffix/prefix matches)
  const { data: existingColours } = await supabase
    .from('staged_system_colours')
    .select('colour_name')
    .eq('staged_system_id', stagedSystemId)

  const seenColours = new Set(
    ((existingColours ?? []) as Array<{ colour_name?: string | null }>)
      .map((r) => dedupeKey(r.colour_name))
      .filter(Boolean),
  )

  const newColours: Record<string, unknown>[] = []
  merged.colours.forEach((c, idx) => {
    const cKey = dedupeKey(c.colour_name)
    if (!cKey) return
    for (const ex of Array.from(seenColours)) {
      if (cKey === ex || cKey.endsWith(` ${ex}`) || ex.endsWith(` ${cKey}`)) return
    }
    seenColours.add(cKey)
    newColours.push({
      staged_system_id: stagedSystemId,
      colour_name: c.colour_name,
      sku_suffix: c.sku_suffix,
      is_stocked: c.is_stocked === null ? true : Boolean(c.is_stocked),
      sort_order: idx,
    })
  })

  if (newColours.length > 0) {
    const { error: colErr } = await supabase.from('staged_system_colours').insert(newColours)
    if (colErr) throw new Error(`Failed inserting staged_system_colours: ${colErr.message}`)
  }

  // 4) Components + system-component links (SKU'd first, backfill missing SKUs)
  const { data: existingLinks } = await supabase
    .from('staged_system_components')
    .select('staged_components(id, name, sku)')
    .eq('staged_system_id', stagedSystemId)

  const seenCompNames = new Map<string, { id?: string; name?: string | null; sku?: string | null }>()
  const seenCompSkus = new Set<string>()
  for (const row of (existingLinks ?? []) as Array<{ staged_components?: { id?: string; name?: string | null; sku?: string | null } | null }>) {
    const sc = row.staged_components
    if (!sc) continue
    if (sc.name) seenCompNames.set(dedupeKey(sc.name), sc)
    if (sc.sku) seenCompSkus.add(dedupeKey(sc.sku))
  }

  const skuCompTokenSets: Set<string>[] = []
  for (const sc of Array.from(seenCompNames.values())) {
    if (sc.sku && sc.name) skuCompTokenSets.push(new Set(dedupeKey(sc.name).split(' ')))
  }
  for (const c of merged.components) {
    if (c.sku && c.name) skuCompTokenSets.push(new Set(dedupeKey(c.name).split(' ')))
  }

  const orderedComponents = [...merged.components].sort(
    (a, b) => (a.sku?.trim() ? 0 : 1) - (b.sku?.trim() ? 0 : 1),
  )

  let componentsInserted = 0
  let componentsBackfilledSku = 0
  let componentsSkippedDupes = 0

  for (let i = 0; i < orderedComponents.length; i++) {
    const c: ExtractedComponent = orderedComponents[i]
    if (isVagueComponentDuplicate(c.name, c.sku, skuCompTokenSets, systemName)) {
      componentsSkippedDupes++
      continue
    }
    const cName = dedupeKey(c.name)
    const cSku = dedupeKey(c.sku)
    if (cSku && seenCompSkus.has(cSku)) {
      componentsSkippedDupes++
      continue
    }
    if (cName && seenCompNames.has(cName)) {
      const existingSc = seenCompNames.get(cName)!
      if (cSku && !existingSc.sku && existingSc.id) {
        await supabase.from('staged_components').update({ sku: c.sku }).eq('id', existingSc.id)
        existingSc.sku = c.sku
        seenCompSkus.add(cSku)
        componentsBackfilledSku++
      } else {
        componentsSkippedDupes++
      }
      continue
    }

    const uomFixed = enforceCustomerUom(c.uom, c.name, c.description, 'each')
    const confidence = c.review_status === 'ai_cross_verified' ? 0.95 : 0.75

    const { data: insertedComp, error: compErr } = await supabase
      .from('staged_components')
      .insert({
        manufacturer_id: manufacturerId,
        source_document_id: sourceDocumentId,
        sku: c.sku,
        name: c.name || 'Component',
        category: c.category,
        uom: uomFixed.uom,
        description: uomFixed.description,
        sort_order: i,
        extraction_confidence: confidence,
        parser_notes: JSON.stringify({
          engine: 'duo_native_pdf_v1',
          page_number: c.page_number,
          quote: c.quote,
          review_status: c.review_status ?? 'needs_human_review',
          source_pass: c.source_pass ?? 'gemini',
          audit_note: c.audit_note ?? null,
        }),
      })
      .select('id')
      .single()

    if (compErr || !insertedComp) {
      throw new Error(`Failed inserting staged_components (${c.name}): ${compErr?.message ?? 'missing id'}`)
    }

    if (cSku) seenCompSkus.add(cSku)
    if (cName) seenCompNames.set(cName, { id: insertedComp.id as string, name: c.name, sku: c.sku })

    const { error: linkErr } = await supabase.from('staged_system_components').insert({
      staged_system_id: stagedSystemId,
      staged_component_id: insertedComp.id,
      role: c.role || 'accessory',
      sort_order: i,
      extraction_confidence: confidence,
    })
    if (linkErr) {
      throw new Error(`Failed linking staged_system_components (${c.name}): ${linkErr.message}`)
    }
    componentsInserted++
  }

  // 5) Knowledge Assertions + Evidence (fails soft if pre-065 env)
  let assertionsInserted = 0
  let assertionsSkippedDupes = 0
  if (merged.knowledge_assertions.length > 0) {
    try {
      const { data: existingAssertions } = await supabase
        .from('knowledge_assertions')
        .select('predicate, object_value')
        .eq('staged_system_id', stagedSystemId)

      const seenAssertions = new Set<string>()
      for (const ea of (existingAssertions ?? []) as Array<{ predicate?: string; object_value?: unknown }>) {
        const ov = ea.object_value as { value?: unknown } | null
        const val = ov && typeof ov === 'object' && 'value' in ov ? ov.value : ea.object_value
        seenAssertions.add(`${dedupeKey(ea.predicate)}|${dedupeKey(String(val ?? ''))}`)
      }

      for (const ka of merged.knowledge_assertions) {
        const predicate = ka.predicate?.startsWith('bq:') ? ka.predicate : `bq:${slugify(ka.predicate || ka.claim_type).replace(/-/g, '_')}`
        const key = `${dedupeKey(predicate)}|${dedupeKey(ka.statement)}`
        if (seenAssertions.has(key)) {
          assertionsSkippedDupes++
          continue
        }
        seenAssertions.add(key)

        const { data: insertedKa, error: kaErr } = await supabase
          .from('knowledge_assertions')
          .insert({
            manufacturer_id: manufacturerId,
            staged_system_id: stagedSystemId,
            subject_kind: 'system',
            predicate,
            object_kind: 'literal',
            object_value: { value: ka.statement, condition: ka.conditions },
            claim_type: ka.claim_type,
            origin: 'document_extracted',
            epistemic_status: 'unverified',
            confidence: 0.85,
            reviewer_notes: ka.product_scope === 'ambiguous'
              ? `[Review product scope — confirm this applies to ${systemName}]`
              : null,
          })
          .select('id')
          .single()

        if (kaErr || !insertedKa) continue
        assertionsInserted++

        await supabase.from('assertion_evidence').insert({
          assertion_id: insertedKa.id,
          source_kind: 'document',
          source_document_id: sourceDocumentId,
          page_start: ka.page_number,
          quote: ka.quote,
        })
      }
    } catch {
      // Non-fatal on environments without migration 065
    }
  }

  // 6) Save Claude audit summary / concise system summary onto system_sources.ai_summary (migration 067)
  let documentSummarySaved = false
  const summaryText = result.claude_audit?.summary || merged.description || null
  if (summaryText) {
    try {
      const { data: srcRow } = await supabase
        .from('system_sources')
        .select('id')
        .eq('staged_system_id', stagedSystemId)
        .eq('source_document_id', sourceDocumentId)
        .maybeSingle()

      if (srcRow && (srcRow as { id?: string }).id) {
        const { error: sumErr } = await supabase
          .from('system_sources')
          .update({
            ai_summary: summaryText,
            ai_summary_generated_at: new Date().toISOString(),
          })
          .eq('id', (srcRow as { id: string }).id)
        if (!sumErr) documentSummarySaved = true
      }
    } catch {
      // Non-fatal pre-067
    }
  }

  return {
    systemUpdated: Object.keys(systemUpdate).length > 0,
    updatedFields: Object.keys(systemUpdate),
    profilesInserted: newProfiles.length,
    profilesSkippedDupes: merged.profiles.length - newProfiles.length,
    coloursInserted: newColours.length,
    componentsInserted,
    componentsBackfilledSku,
    componentsSkippedDupes,
    assertionsInserted,
    assertionsSkippedDupes,
    documentSummarySaved,
  }
}
