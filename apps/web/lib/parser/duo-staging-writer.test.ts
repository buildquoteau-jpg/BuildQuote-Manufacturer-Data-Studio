import { describe, expect, it } from 'vitest'
import { buildSystemUpdatePayload, isVagueComponentDuplicate, type ExistingStagedSystem } from './duo-staging-writer'
import type { SystemIdentityExtraction } from './duo-native-pdf'

const baseExisting: ExistingStagedSystem = {
  id: 'sys-1',
  name: 'HardieDeck™',
  slug: null,
  description: 'Existing unverified description',
  category: 'Decking',
  subcategory: null,
  deck_type: null,
  bal_rating: 'BAL-29',
  fire_rating: null,
  acoustic_rating: null,
  moisture_resistant: null,
  structural_grade: null,
  australian_made: null,
  custom_technical_attributes: [{ label: 'Warranty', value: '10 years' }],
}

const baseExtraction: SystemIdentityExtraction = {
  system_name: 'HardieDeck™',
  description: 'Verbatim manufacturer description',
  category: 'Decking',
  subcategory: 'Fibre Cement Decking',
  deck_type: 'fibre-cement',
  bal_rating: 'BAL-FZ',
  fire_rating: 'Group 1 (AS/NZS 3837)',
  acoustic_rating: null,
  moisture_resistant: true,
  structural_grade: null,
  australian_made: true,
  profiles: [],
  colours: [],
  components: [],
  attributes: [
    { label: 'Warranty', value: '10 years residential', product_scope: 'exact_product', page_number: 6, quote: '10 year warranty' },
    { label: 'Min Joist Width', value: '45mm', product_scope: 'exact_product', page_number: 2, quote: '45mm minimum joist' },
  ],
  knowledge_assertions: [],
  warnings: [],
}

describe('buildSystemUpdatePayload', () => {
  it('fills only empty fields when refreshUnverified is false', () => {
    const patch = buildSystemUpdatePayload({
      existing: baseExisting,
      extraction: baseExtraction,
      systemName: 'HardieDeck™',
      refreshUnverified: false,
      protectedFields: new Set(),
    })

    expect(patch.description).toBeUndefined()
    expect(patch.bal_rating).toBeUndefined()
    expect(patch.subcategory).toBe('Fibre Cement Decking')
    expect(patch.deck_type).toBe('fibre-cement')
    expect(patch.fire_rating).toBe('Group 1 (AS/NZS 3837)')
    expect(patch.slug).toBe('hardiedeck')
    expect(patch.custom_technical_attributes).toEqual([
      { label: 'Warranty', value: '10 years' },
      { label: 'Min Joist Width', value: '45mm' },
    ])
  })

  it('refreshes unverified fields when refreshUnverified is true, but NEVER overwrites protected fields', () => {
    const patch = buildSystemUpdatePayload({
      existing: baseExisting,
      extraction: baseExtraction,
      systemName: 'HardieDeck™',
      refreshUnverified: true,
      protectedFields: new Set(['bal_rating']),
    })

    expect(patch.description).toBe('Verbatim manufacturer description')
    expect(patch.bal_rating).toBeUndefined() // protected!
    expect(patch.custom_technical_attributes).toEqual([
      { label: 'Warranty', value: '10 years residential' },
      { label: 'Min Joist Width', value: '45mm' },
    ])
  })
})

describe('isVagueComponentDuplicate', () => {
  const skuSets = [
    new Set(['concealoc', 'hidden', 'fasteners', '100pk']),
    new Set(['cortex', 'screws', 'and', 'plugs', '250pk']),
  ]

  it('filters vague prose umbrella duplicates when SKU items exist', () => {
    expect(isVagueComponentDuplicate('CONCEALoc™ clips', null, skuSets, 'TimberTech')).toBe(true)
    expect(isVagueComponentDuplicate('Cortex™ plugs', null, skuSets, 'TimberTech')).toBe(true)
  })

  it('never filters items with an explicit SKU or proprietary specialty tools', () => {
    expect(isVagueComponentDuplicate('CONCEALoc™ clips', '700043', skuSets, 'TimberTech')).toBe(false)
    expect(isVagueComponentDuplicate('Cortex™ Setting Tool', null, skuSets, 'TimberTech')).toBe(false)
    expect(isVagueComponentDuplicate('CONCEALoc™ Groove Cutting Router Bit', null, skuSets, 'TimberTech')).toBe(false)
  })
})
