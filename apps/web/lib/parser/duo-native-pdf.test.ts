import { describe, expect, it } from 'vitest'
import { enforceCustomerUom } from './duo-native-pdf'

describe('enforceCustomerUom', () => {
  it('keeps pack when description explicitly states pack quantity', () => {
    const res = enforceCustomerUom('pack', 'CONCEALoc™ Hidden Fasteners', '100 clips per pack')
    expect(res.uom).toBe('pack')
    expect(res.description).toBe('100 clips per pack')
  })

  it('keeps box when name explicitly states count', () => {
    const res = enforceCustomerUom('box', 'Cortex™ Fasteners 250pk', null)
    expect(res.uom).toBe('box')
  })

  it('converts vague pack without explicit unit count to default customer UOM', () => {
    const res = enforceCustomerUom('pack', 'HardieDeck™ Snap-In Top Strip', 'Aluminium joiner strip', 'each')
    expect(res.uom).toBe('each')
  })

  it('infers pack and notes count when UOM is blank but name has 400pk', () => {
    const res = enforceCustomerUom(null, 'TimberTech® Stainless Screws 400pk', null)
    expect(res.uom).toBe('pack')
    expect(res.description).toContain('400 pieces per pack')
  })

  it('normalises ea to each', () => {
    const res = enforceCustomerUom('ea', 'HardieBlade™ Saw Blade 185mm', 'Poly-diamond blade')
    expect(res.uom).toBe('each')
  })
})
