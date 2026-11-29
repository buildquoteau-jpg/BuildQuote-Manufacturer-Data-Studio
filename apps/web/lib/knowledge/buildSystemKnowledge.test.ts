import { describe, it, expect } from 'vitest'
import { buildFromCanonical, applyVerifiedCoreFieldOverrides } from './buildSystemKnowledge'
import type { CanonicalSystemBundle } from './fetchCanonicalKnowledgeData'
import type { SystemCardSystem } from '@/components/system-card-renderer/types'

function makeSampleBundle(): CanonicalSystemBundle {
  return {
    system: {
      id: 'sys-1',
      name: 'TimberTech® Decking',
      slug: 'timbertech-decking',
      product_code: null,
      category: 'Decking',
      subcategory: 'PVC decking',
      description: 'Old description',
      australian_made: true,
      bal_rating: 'BAL-29',
      fire_rating: null,
      acoustic_rating: null,
      structural_grade: null,
      moisture_resistant: true,
      website_url: 'https://www.jameshardie.com.au/categories/decking/timbertech',
      tech_data_url: null,
      design_guide_url: null,
      install_guide_urls: null,
      custom_technical_attributes: [{ label: 'Slip Rating', value: 'P5' }],
      verification_status: 'in_review',
      verified_at: null,
      updated_at: '2026-11-29T00:00:00Z',
    },
    manufacturer: {
      id: 'm1',
      name: 'James Hardie',
      slug: 'james-hardie',
      abn: null,
      phone: null,
      website_url: null,
    },
    profiles: [],
    components: [],
    colours: [],
    fieldVerifications: [],
    parserEvidence: [],
    reviewerRoles: new Map(),
    systemSources: [],
    sourceDocuments: new Map(),
    documentSummaries: new Map(),
    knowledgeAssertions: [
      {
        id: 'ka-sub',
        staged_system_id: 'sys-1',
        subject_kind: 'system',
        subject_local_id: null,
        predicate: 'bq:subcategory',
        object_kind: 'literal',
        object_value: 'Engineered decking',
        claim_type: 'identity',
        origin: 'manufacturer_supplied',
        epistemic_status: 'manufacturer_corrected',
        answer_policy: null,
        confidence: null,
        verified_by: 'u1',
        verified_at: '2026-11-29T00:00:00Z',
        reviewer_notes: null,
        created_at: '2026-11-29T00:00:00Z',
      },
      {
        id: 'ka-lim',
        staged_system_id: 'sys-1',
        subject_kind: 'system',
        subject_local_id: null,
        predicate: 'bq:limitation',
        object_kind: 'literal',
        object_value: { value: 'Colours may change over time as part of natural weathering', condition: null },
        claim_type: 'limitation',
        origin: 'document_extracted',
        epistemic_status: 'manufacturer_verified',
        answer_policy: null,
        confidence: 0.9,
        verified_by: 'u1',
        verified_at: '2026-11-29T00:00:00Z',
        reviewer_notes: null,
        created_at: '2026-11-29T00:00:00Z',
      },
    ],
    assertionEvidence: new Map(),
    systemRelationships: [],
    relationshipTargets: new Map(),
  }
}

describe('buildFromCanonical core-field deduplication and sync', () => {
  it('prefers manufacturer_corrected core assertion over stale staged_systems column with zero duplicates', () => {
    const bundle = makeSampleBundle()
    const obj = buildFromCanonical(bundle)

    expect(obj.category).toBe('Decking > Engineered decking')

    const subAssertions = obj['bq:assertions'].filter((a) => a['bq:predicate'] === 'bq:subcategory')
    expect(subAssertions).toHaveLength(1)
    expect(subAssertions[0]['bq:objectValue']).toBe('Engineered decking')
    expect(subAssertions[0]['bq:epistemicStatus']).toBe('manufacturer_corrected')

    // 8 core fields (7 from staged_systems + 1 deduplicated bq:subcategory) + 1 customAttribute + 1 limitation = 10
    expect(obj['bq:assertions']).toHaveLength(10)
    expect(obj['bq:knowledge']['bq:atomicAssertions']).toHaveLength(10)
  })

  it('overlays manufacturer_corrected core fields onto Customer Card system object', () => {
    const bundle = makeSampleBundle()
    const card = {
      name: 'TimberTech® Decking',
      category: 'Decking',
      subcategory: 'PVC decking',
    } as unknown as SystemCardSystem

    applyVerifiedCoreFieldOverrides(card, bundle)
    expect(card.subcategory).toBe('Engineered decking')
  })
})
