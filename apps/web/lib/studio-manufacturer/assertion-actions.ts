'use server'

// Assertion-aware server actions for the System Workspace (design doc §9.3
// — the five fact-row actions: Correct, Fix, Not applicable, Don't know,
// Dispute) and the answer-policy override (§5a.3/§5a.12).
//
// Sits beside verification-actions.ts, not inside it — that file already
// owns the field_verifications/staged_systems write path; this one owns
// knowledge_assertions. Both share the same assertManufacturerAccess() gate
// so a manufacturer can only ever write their own workspace's facts.
//
// Upserts by (staged_system_id, predicate): a fact the generator currently
// derives live (Step 1) may not have a knowledge_assertions row yet — the
// manufacturer confirming or correcting it here is exactly the event that
// should create one, not a precondition that blocks the action.
//
// Degrades gracefully (42P01/42703) if migration 065 hasn't been applied to
// this environment yet, same convention as every other pre-migration guard
// in this codebase (see e.g. updateColourSwatchAsset in verification-actions.ts).

import { createStudioServerClient } from '@/lib/supabase/server'
import { assertManufacturerAccess } from './verification-actions'
import { isTighteningOverride, resolveAnswerPolicy } from '@/lib/knowledge/vocabulary'
import type { AnswerPolicy, ClaimType, EpistemicStatus } from '@/lib/knowledge/vocabulary'
import { SYSTEM_FIELD_DESCRIPTORS } from '@/lib/knowledge/buildSystemKnowledge'

export type AssertionActionResult = { ok: true; id: string } | { ok: false; error: string }

const DESCRIPTOR_BY_PREDICATE = new Map(SYSTEM_FIELD_DESCRIPTORS.map((d) => [d.predicate, d]))

function coerceBooleanField(val: unknown): boolean | null {
  if (typeof val === 'boolean') return val
  if (val == null) return null
  const s = String(val).trim().toLowerCase()
  if (s === 'true' || s === 'yes' || s === '1') return true
  if (s === 'false' || s === 'no' || s === '0') return false
  return null
}

/**
 * Keep `staged_systems` and `field_verifications` in lockstep when a core
 * system predicate (name, category, subcategory, description, bal_rating, etc.)
 * is verified or corrected in the System Workspace. Without this, Customer card
 * preview, Publish live, and Clean re-extract read stale `staged_systems` columns
 * while `knowledge_assertions` holds the manufacturer's newer value.
 */
async function syncCoreFieldToStagedSystem(
  supabase: ReturnType<typeof createStudioServerClient>,
  systemId: string,
  userId: string,
  predicate: string,
  value: unknown,
  status: 'approved' | 'edited',
  extractedValue?: unknown,
): Promise<void> {
  const desc = DESCRIPTOR_BY_PREDICATE.get(predicate)
  if (!desc) return

  const now = new Date().toISOString()
  const typedValue = desc.isBoolean
    ? coerceBooleanField(value)
    : (value == null ? null : String(value).trim() || null)
  const verifiedText = typedValue == null ? null : String(typedValue)
  const extractedText = extractedValue == null ? null : String(extractedValue)

  try {
    await supabase
      .from('field_verifications')
      .upsert(
        {
          entity_type: 'staged_system',
          entity_id: systemId,
          field_name: desc.fieldName,
          extracted_value: extractedText,
          verified_value: verifiedText,
          status,
          reviewer_id: userId,
          reviewed_at: now,
          updated_at: now,
        },
        { onConflict: 'entity_type,entity_id,field_name' },
      )
  } catch {
    // Non-fatal — knowledge_assertions row is already persisted
  }

  if (status === 'edited') {
    try {
      await supabase
        .from('staged_systems')
        .update({ [desc.fieldName]: typedValue, updated_at: now })
        .eq('id', systemId)
      await supabase
        .from('staged_systems')
        .update({ publish_status: 'published_with_changes' })
        .eq('id', systemId)
        .eq('publish_status', 'published')
    } catch {
      // Non-fatal
    }
  }
}

function isMissingSchemaError(message: string | undefined): boolean {
  return /knowledge_assertions|does not exist|42P01|42703/i.test(message ?? '')
}

async function findOrCreateAssertion(
  supabase: ReturnType<typeof createStudioServerClient>,
  systemId: string,
  manufacturerId: string,
  predicate: string,
  claimType: ClaimType,
  objectValue: unknown,
  origin: string,
): Promise<{ ok: true; id: string; currentStatus: EpistemicStatus } | { ok: false; error: string }> {
  const { data: existingRows, error: findErr } = await supabase
    .from('knowledge_assertions')
    .select('id, epistemic_status')
    .eq('staged_system_id', systemId)
    .eq('predicate', predicate)
    .neq('epistemic_status', 'superseded')
    .order('created_at', { ascending: false })
    .limit(1)
  if (findErr) {
    if (isMissingSchemaError(findErr.message)) {
      return { ok: false, error: 'The AI knowledge layer needs migration 065 applied to this project first.' }
    }
    return { ok: false, error: findErr.message }
  }
  const existing = existingRows?.[0]
  if (existing) return { ok: true, id: existing.id, currentStatus: existing.epistemic_status as EpistemicStatus }

  const { data: created, error: insErr } = await supabase
    .from('knowledge_assertions')
    .insert({
      manufacturer_id: manufacturerId,
      staged_system_id: systemId,
      subject_kind: 'system',
      predicate,
      claim_type: claimType,
      object_kind: typeof objectValue === 'boolean' ? 'boolean' : 'literal',
      object_value: objectValue,
      origin,
      epistemic_status: 'unverified',
    })
    .select('id')
    .single()
  if (insErr || !created) {
    if (isMissingSchemaError(insErr?.message)) {
      return { ok: false, error: 'The AI knowledge layer needs migration 065 applied to this project first.' }
    }
    return { ok: false, error: insErr?.message ?? 'Could not create assertion.' }
  }
  return { ok: true, id: created.id, currentStatus: 'unverified' }
}

// ─── ✓ Correct — confirm the extracted value as-is ─────────────────────────

async function verifyAssertionCore(
  supabase: ReturnType<typeof createStudioServerClient>,
  systemId: string,
  manufacturerId: string,
  userId: string,
  predicate: string,
  claimType: ClaimType,
  objectValue: unknown,
  origin: string,
  assertionId?: string | null,
): Promise<AssertionActionResult> {
  const now = new Date().toISOString()
  if (assertionId) {
    const { error } = await supabase
      .from('knowledge_assertions')
      .update({
        epistemic_status: 'manufacturer_verified',
        verified_by: userId,
        verified_at: now,
        updated_at: now,
      })
      .eq('id', assertionId)
      .eq('staged_system_id', systemId)
    if (error) return { ok: false, error: error.message }
    await syncCoreFieldToStagedSystem(supabase, systemId, userId, predicate, objectValue, 'approved', objectValue)
    return { ok: true, id: assertionId }
  }

  const found = await findOrCreateAssertion(supabase, systemId, manufacturerId, predicate, claimType, objectValue, origin)
  if (!found.ok) return found

  const { error } = await supabase
    .from('knowledge_assertions')
    .update({
      epistemic_status: 'manufacturer_verified',
      verified_by: userId,
      verified_at: now,
      updated_at: now,
    })
    .eq('id', found.id)
  if (error) return { ok: false, error: error.message }
  await syncCoreFieldToStagedSystem(supabase, systemId, userId, predicate, objectValue, 'approved', objectValue)
  return { ok: true, id: found.id }
}

export async function verifyAssertion(
  systemId: string,
  manufacturerId: string,
  predicate: string,
  claimType: ClaimType,
  objectValue: unknown,
  origin: string,
  assertionId?: string | null,
): Promise<AssertionActionResult> {
  const auth = await assertManufacturerAccess(manufacturerId)
  if (!auth.allowed) return { ok: false, error: auth.error }

  const supabase = createStudioServerClient()
  return verifyAssertionCore(supabase, systemId, manufacturerId, auth.userId, predicate, claimType, objectValue, origin, assertionId)
}

// ─── Evidence-group bulk verify — design doc §9.2 workload-killer #1 ──────
// Batch-updates rows that already have a knowledge_assertions.id in a single
// SQL UPDATE (0.2s for 80+ facts instead of 80 sequential round trips), and
// falls back to verifyAssertionCore for generator-derived rows without an id.

export type BulkVerifyItem = {
  assertionId?: string | null
  predicate: string
  claimType: ClaimType
  objectValue: unknown
  origin: string
}

export type BulkVerifyResult = {
  ok: boolean
  results: { predicate: string; ok: boolean; error?: string }[]
}

export async function bulkVerifyAssertions(
  systemId: string,
  manufacturerId: string,
  items: BulkVerifyItem[],
): Promise<BulkVerifyResult> {
  const auth = await assertManufacturerAccess(manufacturerId)
  if (!auth.allowed) {
    return { ok: false, results: items.map((i) => ({ predicate: i.predicate, ok: false, error: auth.error })) }
  }

  const supabase = createStudioServerClient()
  const now = new Date().toISOString()
  const results: { predicate: string; ok: boolean; error?: string }[] = []

  const withId = items.filter((i) => i.assertionId)
  const withoutId = items.filter((i) => !i.assertionId)

  if (withId.length > 0) {
    const ids = withId.map((i) => i.assertionId as string)
    const { error } = await supabase
      .from('knowledge_assertions')
      .update({
        epistemic_status: 'manufacturer_verified',
        verified_by: auth.userId,
        verified_at: now,
        updated_at: now,
      })
      .in('id', ids)
      .eq('staged_system_id', systemId)
    for (const item of withId) {
      if (!error) {
        await syncCoreFieldToStagedSystem(supabase, systemId, auth.userId, item.predicate, item.objectValue, 'approved', item.objectValue)
      }
      results.push(error ? { predicate: item.predicate, ok: false, error: error.message } : { predicate: item.predicate, ok: true })
    }
  }

  for (const item of withoutId) {
    const res = await verifyAssertionCore(
      supabase, systemId, manufacturerId, auth.userId, item.predicate, item.claimType, item.objectValue, item.origin,
    )
    results.push(res.ok ? { predicate: item.predicate, ok: true } : { predicate: item.predicate, ok: false, error: res.error })
  }
  return { ok: results.every((r) => r.ok), results }
}

// ─── ✎ Fix — manufacturer supplies a corrected value ───────────────────────
// The original assertion is superseded, not overwritten — §9.4 relies on the
// old value staying resolvable for the "was X → now Y" re-verification diff.

export async function correctAssertion(
  systemId: string,
  manufacturerId: string,
  predicate: string,
  claimType: ClaimType,
  originalValue: unknown,
  correctedValue: unknown,
  origin: string,
): Promise<AssertionActionResult> {
  const auth = await assertManufacturerAccess(manufacturerId)
  if (!auth.allowed) return { ok: false, error: auth.error }

  const supabase = createStudioServerClient()
  const found = await findOrCreateAssertion(supabase, systemId, manufacturerId, predicate, claimType, originalValue, origin)
  if (!found.ok) return found

  const now = new Date().toISOString()
  await supabase.from('knowledge_assertions').update({ epistemic_status: 'superseded', updated_at: now }).eq('id', found.id)

  const { data: created, error } = await supabase
    .from('knowledge_assertions')
    .insert({
      manufacturer_id: manufacturerId,
      staged_system_id: systemId,
      subject_kind: 'system',
      predicate,
      claim_type: claimType,
      object_kind: typeof correctedValue === 'boolean' ? 'boolean' : 'literal',
      object_value: correctedValue,
      origin: 'manufacturer_supplied',
      epistemic_status: 'manufacturer_corrected',
      supersedes_assertion_id: found.id,
      verified_by: auth.userId,
      verified_at: now,
    })
    .select('id')
    .single()
  if (error || !created) return { ok: false, error: error?.message ?? 'Could not save the correction.' }
  await syncCoreFieldToStagedSystem(supabase, systemId, auth.userId, predicate, correctedValue, 'edited', originalValue)
  return { ok: true, id: created.id }
}

// ─── ✗ Not applicable / ? Don't know — first-class declared gaps ──────────

async function setStatus(
  systemId: string,
  manufacturerId: string,
  predicate: string,
  claimType: ClaimType,
  objectValue: unknown,
  origin: string,
  status: EpistemicStatus,
  notes: string | null,
): Promise<AssertionActionResult> {
  const auth = await assertManufacturerAccess(manufacturerId)
  if (!auth.allowed) return { ok: false, error: auth.error }

  const supabase = createStudioServerClient()
  const found = await findOrCreateAssertion(supabase, systemId, manufacturerId, predicate, claimType, objectValue, origin)
  if (!found.ok) return found

  const { error } = await supabase
    .from('knowledge_assertions')
    .update({
      epistemic_status: status,
      verified_by: auth.userId,
      verified_at: new Date().toISOString(),
      reviewer_notes: notes,
      updated_at: new Date().toISOString(),
    })
    .eq('id', found.id)
  if (error) return { ok: false, error: error.message }
  return { ok: true, id: found.id }
}

export async function markAssertionNotApplicable(
  systemId: string, manufacturerId: string, predicate: string, claimType: ClaimType, objectValue: unknown, origin: string, notes: string | null,
): Promise<AssertionActionResult> {
  return setStatus(systemId, manufacturerId, predicate, claimType, objectValue, origin, 'not_applicable', notes)
}

export async function markAssertionUnknown(
  systemId: string, manufacturerId: string, predicate: string, claimType: ClaimType, objectValue: unknown, origin: string, notes: string | null,
): Promise<AssertionActionResult> {
  return setStatus(systemId, manufacturerId, predicate, claimType, objectValue, origin, 'unknown', notes)
}

// ─── ⚑ Dispute — suppress from the AI reading surface immediately ─────────

export async function disputeAssertion(
  systemId: string, manufacturerId: string, predicate: string, claimType: ClaimType, objectValue: unknown, origin: string, notes: string | null,
): Promise<AssertionActionResult> {
  return setStatus(systemId, manufacturerId, predicate, claimType, objectValue, origin, 'disputed', notes)
}

// ─── Answer policy override — BuildQuote staff or manufacturer admin, ─────
// tightening only (design doc §5a.12, resolved decision).

export async function overrideAnswerPolicy(
  assertionId: string,
  manufacturerId: string,
  currentEpistemicStatus: EpistemicStatus,
  currentClaimType: ClaimType,
  nextPolicy: AnswerPolicy,
): Promise<AssertionActionResult> {
  const auth = await assertManufacturerAccess(manufacturerId)
  if (!auth.allowed) return { ok: false, error: auth.error }
  // assertManufacturerAccess already restricts to buildquote_admin or an
  // active member of this manufacturer's workspace — the tightening check
  // below is the additional business rule §5a.12 requires beyond membership.

  const currentDefault = resolveAnswerPolicy(currentEpistemicStatus, currentClaimType)
  if (!isTighteningOverride(currentDefault, nextPolicy)) {
    return { ok: false, error: 'An answer policy can only be tightened, never loosened.' }
  }

  const supabase = createStudioServerClient()
  const { error } = await supabase
    .from('knowledge_assertions')
    .update({ answer_policy: nextPolicy, updated_at: new Date().toISOString() })
    .eq('id', assertionId)
  if (error) {
    if (isMissingSchemaError(error.message)) {
      return { ok: false, error: 'The AI knowledge layer needs migration 065 applied to this project first.' }
    }
    return { ok: false, error: error.message }
  }
  return { ok: true, id: assertionId }
}
