/**
 * Duo Native PDF Extraction Engine (Phase 1 Prototype — 2026)
 * ==========================================================
 * Pass 1: Gemini (Native PDF via Files API + Interactions API, resolution: "high", strict JSON Schema)
 *   - Reads the raw PDF visually & structurally (no PyMuPDF, no Docling, no table stitcher, no OOMs).
 *   - Extracts System Identity, Profiles (with SKUs & strict customer UOMs), Colours,
 *     Purchasable Components/Accessories, Technical Attributes, and Knowledge Assertions
 *     with exact page numbers & verbatim quotes.
 *
 * Pass 2: Claude (Independent Hostile Auditor on the SAME native PDF)
 *   - Independently cross-checks every SKU, UOM, description, component, and compliance spec
 *     directly against the original PDF pages.
 *   - Catches missed SKUs/components, flags sibling-product bleed or UOM violations,
 *     and triages items into `ai_cross_verified` vs `needs_human_review` (exception-only review).
 *
 * Zero database writes — outputs a clean, typed Dry-Run Plan + Audit Report so accuracy,
 * latency, and cost can be benchmarked against existing golden fixtures before production rollout.
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { GoogleGenAI } from '@google/genai'
import Anthropic from '@anthropic-ai/sdk'

// ── Types ────────────────────────────────────────────────────────────────────

export type ProductScope = 'exact_product' | 'all_brand_products' | 'other_product' | 'ambiguous'
export type ReviewStatus = 'ai_cross_verified' | 'needs_human_review'

export interface ExtractedProfile {
  profile_name: string
  product_code: string | null
  dimensions: string | null
  length_mm: number | null
  width_mm: number | null
  height_mm: number | null
  thickness_mm: number | null
  length_m: number | null
  weight_kg: number | null
  uom: string
  description: string | null
  pack_format: string | null
  supplier_pack_qty: number | null
  supplier_pack_uom: string | null
  bal_rating: string | null
  product_scope: ProductScope
  page_number: number | null
  quote: string
  // Populated after Pass 2 (Claude Audit)
  review_status?: ReviewStatus
  source_pass?: 'gemini' | 'claude_auditor_patch'
  audit_note?: string | null
}

export interface ExtractedColour {
  colour_name: string
  sku_suffix: string | null
  is_stocked: boolean | null
  product_scope: ProductScope
  page_number: number | null
  quote: string
  review_status?: ReviewStatus
  source_pass?: 'gemini' | 'claude_auditor_patch'
}

export interface ExtractedComponent {
  name: string
  sku: string | null
  category: string | null
  uom: string
  role: 'required' | 'optional' | 'accessory' | null
  description: string | null
  supplier_pack_qty: number | null
  supplier_pack_uom: string | null
  product_scope: ProductScope
  page_number: number | null
  quote: string
  review_status?: ReviewStatus
  source_pass?: 'gemini' | 'claude_auditor_patch'
  audit_note?: string | null
}

export interface ExtractedAttribute {
  label: string
  value: string
  product_scope: ProductScope
  page_number: number | null
  quote: string
  review_status?: ReviewStatus
  source_pass?: 'gemini' | 'claude_auditor_patch'
}

export interface ExtractedKnowledgeAssertion {
  claim_type:
    | 'installation_method'
    | 'installation_requirement'
    | 'application'
    | 'limitation'
    | 'performance_claim'
    | 'environmental_constraint'
    | 'regulatory_relationship'
    | 'certification'
    | 'maintenance'
    | 'safety'
  predicate: string
  statement: string
  conditions: string | null
  product_scope: ProductScope
  page_number: number | null
  quote: string
  review_status?: ReviewStatus
}

export interface SystemIdentityExtraction {
  system_name: string
  description: string | null
  category: string | null
  subcategory: string | null
  deck_type:
    | 'composite'
    | 'hardwood'
    | 'fibre-cement'
    | 'tiles'
    | 'modified'
    | 'subfloor'
    | 'care'
    | 'outdoor'
    | null
  bal_rating: string | null
  fire_rating: string | null
  acoustic_rating: string | null
  moisture_resistant: boolean | null
  structural_grade: string | null
  australian_made: boolean | null
  profiles: ExtractedProfile[]
  colours: ExtractedColour[]
  components: ExtractedComponent[]
  attributes: ExtractedAttribute[]
  knowledge_assertions: ExtractedKnowledgeAssertion[]
  warnings: string[]
}

export interface AuditFieldIssue {
  severity: 'critical' | 'warning' | 'info'
  section: 'system' | 'profiles' | 'colours' | 'components' | 'attributes' | 'knowledge_assertions'
  item_name: string
  field: string
  extracted_value: string | null
  pdf_value: string | null
  page_number: number | null
  reason: string
}

export interface ClaudeAuditReport {
  verdict: 'pass' | 'pass_with_patches' | 'needs_review'
  confidence_score: number
  summary: string
  field_issues: AuditFieldIssue[]
  missed_profiles: ExtractedProfile[]
  missed_components: ExtractedComponent[]
  missed_attributes: ExtractedAttribute[]
  incorrect_items_to_flag: Array<{
    section: 'profiles' | 'colours' | 'components' | 'attributes'
    item_name: string
    reason: string
    page_number: number | null
  }>
}

export interface DuoRunTelemetry {
  gemini: {
    model: string
    duration_ms: number
    input_tokens: number | null
    output_tokens: number | null
    total_tokens: number | null
    file_upload_ms: number
  }
  claude: {
    model: string
    duration_ms: number
    input_tokens: number | null
    output_tokens: number | null
    skipped_reason?: string
  }
  total_duration_ms: number
  pdf_bytes: number
}

export interface DuoExtractionResult {
  manufacturer: string
  target_system: string
  excluded_siblings: string[]
  pdf_filename: string
  extracted_at: string
  gemini_raw: SystemIdentityExtraction
  claude_audit: ClaudeAuditReport | null
  merged: SystemIdentityExtraction
  review_summary: {
    total_profiles: number
    profiles_with_sku: number
    profiles_cross_verified: number
    profiles_needing_human_review: number
    total_components: number
    components_with_sku: number
    components_cross_verified: number
    components_needing_human_review: number
    total_attributes: number
    total_knowledge_assertions: number
    critical_issues: number
    warnings: number
    patches_added_by_claude: number
  }
  telemetry: DuoRunTelemetry
}

export interface DuoExtractOptions {
  /** Local file path (CLI mode). Provide either pdfPath or pdfBytes + pdfFilename. */
  pdfPath?: string
  /** In-memory PDF bytes (Serverless / R2 mode). */
  pdfBytes?: Uint8Array | Buffer
  /** Original filename when using pdfBytes. */
  pdfFilename?: string
  manufacturerName: string
  targetSystemName: string
  excludedSiblings?: string[]
  geminiApiKey?: string
  anthropicApiKey?: string
  geminiModel?: string
  claudeModel?: string
  skipAudit?: boolean
  resolution?: 'low' | 'medium' | 'high'
  thinkingLevel?: 'minimal' | 'low' | 'medium' | 'high'
  log?: (msg: string) => void
  onProgress?: (stage: string, detail: string) => void | Promise<void>
}

// ── Deterministic Guardrails (UOM + Generic Tools/PPE) ───────────────────────

const PACK_UOMS = new Set(['pack', 'box', 'roll', 'carton', 'bag', 'kit', 'tub', 'bucket', 'bundle', 'pouch'])
const PACK_COUNT_RE =
  /\b\d+(?:\.\d+)?\s*(?:pk|pcs?|pieces?|lengths?|boards?|clips?|screws?|fasteners?|plugs?|strips?|sheets?|units?|caps?|washers?|joiners?|brackets?|anchors?|m\b|lm\b|mm\b|metres?|meters?|kg\b|g\b|l\b|ml\b)|\b(?:pack|box|roll|carton|bag|kit|tub|bucket|bundle)\s+of\s+\d+|\bper\s+(?:pack|box|roll|carton|bag|kit|tub|bucket|bundle)\b/i

const GENERIC_TOOL_OR_PPE_RE =
  /^(?:mitre saw|miter saw|circular saw|drop saw|jigsaw|hand saw|cordless drill|drill|impact driver|driver|vacuum|tape measure|spirit level|level|chalk line|pencil|marker|broom|hose|bucket|rags?|cloth|brush|roller|roller tray|paint tray|safety glasses|safety goggles|eye protection|dust mask|respirator|p2 mask|ear muffs|hearing protection|gloves|protective gloves|ppe|workbench|sawhorse|clamps?|caulking gun|utility knife|stanley knife|hammer|mallet|screwdriver|square|carpenter'?s square|string line)$/i

const SAFETY_CRITICAL_ATTR_RE =
  /\b(bal|bushfire|fire|combustib|as\s*3959|as\s*1530|slip|as\s*4586|span|joist|load|structural|wind|clearance|ncc|warranty|limitation)\b/i

export function enforceCustomerUom(
  uom: string | null | undefined,
  name: string,
  description: string | null | undefined,
  defaultUnit: 'each' | 'board' = 'each',
): { uom: string; description: string | null } {
  const raw = (uom || '').trim()
  const lc = raw.toLowerCase()
  const desc = (description || '').trim() || null

  if (!raw) {
    const pkMatch = name.match(/\b(\d+)\s*(?:pk|pack|pcs?)\b/i)
    if (pkMatch) {
      const note = `${pkMatch[1]} pieces per pack`
      return { uom: 'pack', description: desc ? `${desc} (${note})` : note }
    }
    return { uom: defaultUnit, description: desc }
  }

  if (!PACK_UOMS.has(lc)) {
    return { uom: lc === 'ea' ? 'each' : raw, description: desc }
  }

  if (PACK_COUNT_RE.test(`${name} ${desc || ''}`)) {
    return { uom: lc, description: desc }
  }

  return { uom: defaultUnit, description: desc }
}

function isGenericWorkshopToolOrPpe(name: string, sku: string | null): boolean {
  // Never filter out an item that has an official manufacturer SKU
  if (sku && sku.trim().length > 0) return false
  const cleaned = name.replace(/[™®©]/g, '').trim()
  return GENERIC_TOOL_OR_PPE_RE.test(cleaned)
}

function normKey(s: string | null | undefined): string {
  return (s || '')
    .replace(/[™®©]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

// ── Strict JSON Schema for Gemini Pass 1 ─────────────────────────────────────

const PRODUCT_SCOPE_ENUM = ['exact_product', 'all_brand_products', 'other_product', 'ambiguous']

export const SYSTEM_CARD_EXTRACTION_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    system_name: { type: 'string' },
    description: { type: ['string', 'null'] },
    category: { type: ['string', 'null'] },
    subcategory: { type: ['string', 'null'] },
    deck_type: {
      type: ['string', 'null'],
      enum: ['composite', 'hardwood', 'fibre-cement', 'tiles', 'modified', 'subfloor', 'care', 'outdoor', null],
    },
    bal_rating: { type: ['string', 'null'] },
    fire_rating: { type: ['string', 'null'] },
    acoustic_rating: { type: ['string', 'null'] },
    moisture_resistant: { type: ['boolean', 'null'] },
    structural_grade: { type: ['string', 'null'] },
    australian_made: { type: ['boolean', 'null'] },
    profiles: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          profile_name: { type: 'string' },
          product_code: { type: ['string', 'null'] },
          dimensions: { type: ['string', 'null'] },
          length_mm: { type: ['number', 'null'] },
          width_mm: { type: ['number', 'null'] },
          height_mm: { type: ['number', 'null'] },
          thickness_mm: { type: ['number', 'null'] },
          length_m: { type: ['number', 'null'] },
          weight_kg: { type: ['number', 'null'] },
          uom: { type: 'string' },
          description: { type: ['string', 'null'] },
          pack_format: { type: ['string', 'null'] },
          supplier_pack_qty: { type: ['number', 'null'] },
          supplier_pack_uom: { type: ['string', 'null'] },
          bal_rating: { type: ['string', 'null'] },
          product_scope: { type: 'string', enum: PRODUCT_SCOPE_ENUM },
          page_number: { type: ['integer', 'null'] },
          quote: { type: 'string' },
        },
        required: ['profile_name', 'product_code', 'dimensions', 'uom', 'product_scope', 'page_number', 'quote'],
      },
    },
    colours: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          colour_name: { type: 'string' },
          sku_suffix: { type: ['string', 'null'] },
          is_stocked: { type: ['boolean', 'null'] },
          product_scope: { type: 'string', enum: PRODUCT_SCOPE_ENUM },
          page_number: { type: ['integer', 'null'] },
          quote: { type: 'string' },
        },
        required: ['colour_name', 'product_scope', 'page_number', 'quote'],
      },
    },
    components: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          sku: { type: ['string', 'null'] },
          category: { type: ['string', 'null'] },
          uom: { type: 'string' },
          role: { type: ['string', 'null'], enum: ['required', 'optional', 'accessory', null] },
          description: { type: ['string', 'null'] },
          supplier_pack_qty: { type: ['number', 'null'] },
          supplier_pack_uom: { type: ['string', 'null'] },
          product_scope: { type: 'string', enum: PRODUCT_SCOPE_ENUM },
          page_number: { type: ['integer', 'null'] },
          quote: { type: 'string' },
        },
        required: ['name', 'sku', 'uom', 'product_scope', 'page_number', 'quote'],
      },
    },
    attributes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          label: { type: 'string' },
          value: { type: 'string' },
          product_scope: { type: 'string', enum: PRODUCT_SCOPE_ENUM },
          page_number: { type: ['integer', 'null'] },
          quote: { type: 'string' },
        },
        required: ['label', 'value', 'product_scope', 'page_number', 'quote'],
      },
    },
    knowledge_assertions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          claim_type: {
            type: 'string',
            enum: [
              'installation_method',
              'installation_requirement',
              'application',
              'limitation',
              'performance_claim',
              'environmental_constraint',
              'regulatory_relationship',
              'certification',
              'maintenance',
              'safety',
            ],
          },
          predicate: { type: 'string' },
          statement: { type: 'string' },
          conditions: { type: ['string', 'null'] },
          product_scope: { type: 'string', enum: PRODUCT_SCOPE_ENUM },
          page_number: { type: ['integer', 'null'] },
          quote: { type: 'string' },
        },
        required: ['claim_type', 'predicate', 'statement', 'product_scope', 'page_number', 'quote'],
      },
    },
    warnings: {
      type: 'array',
      items: { type: 'string' },
    },
  },
  required: [
    'system_name',
    'description',
    'category',
    'profiles',
    'colours',
    'components',
    'attributes',
    'knowledge_assertions',
    'warnings',
  ],
}

// ── Prompts ──────────────────────────────────────────────────────────────────

const GEMINI_SYSTEM_INSTRUCTION = `You are BuildQuote Data Studio's native multimodal PDF extraction engine for Australian construction products.
You inspect the ACTUAL PDF pages (tables, diagrams, part-code tables, footnotes, colour charts, callout boxes) and extract complete, accurate, verbatim System Card data for ONE target product.

CRITICAL ACCURACY RULES:
1. ZERO DROPPED SKUs: Scan EVERY table (including "Components", "Accessories", "Product Codes", "Board Sizes", "Fasteners", "Tools", and appendix/back-page tables). Extract EVERY SKU / product code / part number verbatim. Never invent a SKU; if none is printed, use null.
2. STRICT SINGLE-PRODUCT ISOLATION: Never mix sibling products from multi-column comparison tables. Only extract rows/columns explicitly belonging to the target product (or explicitly marked for all products in the range). Tag product_scope accurately.
3. VERBATIM DESCRIPTIONS: Preserve the manufacturer's factual technical product description verbatim (do not paraphrase or write marketing fluff).
4. STRICT CUSTOMER UOM RULE (CRITICAL):
   - Builders order individual boards/sheets/lengths/pieces ("each", "board", "sheet", "length"), even if manufacturers ship wholesale bundles/pallets to stores (put wholesale pack counts in supplier_pack_qty + supplier_pack_uom, NOT customer uom).
   - ONLY set customer uom to "pack", "box", "kit", "roll", "bag", "tub", "carton", or "bucket" if sold to the end-buyer as that multi-unit container AND state the exact quantity/size inside description (e.g. "250 screws per box", "50 m per roll", "100 clips per pack").
   - Otherwise set uom to "each" (or "board"/"sheet"/"length" for primary boards/sheets).
5. PROFILES vs COMPONENTS:
   - profiles = the primary sellable boards, sheets, panels, or lengths with concrete dimensions and/or SKUs. Never emit generic headings with no SKU and no dimensions.
   - components = EVERY purchasable accessory, joiner, snap-lock/clip, fastener/screw, plug, edge trim, flashing, joist tape, adhesive/sealant/coating, AND brand-proprietary specialty tools (e.g. HardieBlade saw blade, proprietary router bit, setting tool) — especially anything with a manufacturer SKU!
   - NEVER extract generic workshop power tools or PPE with no manufacturer SKU (e.g. Cordless Drill, Mitre Saw, Spirit Level, Tape Measure, Safety Glasses, Dust Mask, Gloves, Broom).
6. TECHNICAL ATTRIBUTES & KNOWLEDGE ASSERTIONS:
   - Extract BAL rating (with AS 3959 conditions), Fire rating (AS 1530.1 / NCC), Slip rating (AS 4586), Max joist spacing (residential/commercial/stairs), Min ground/subfloor clearance, Edge/butt/wall expansion gaps, Fixing requirements, Sealing/coating rules, Coastal/pool rules, Load rating, Warranty, and explicit Limitations / Exclusions ("Do not use for...").
7. PROVENANCE: Every profile, colour, component, attribute, and assertion MUST include its PDF page_number (1-indexed) and a concise 6–20 word verbatim quote from that page.

Return ONLY valid JSON matching this exact shape (every array present, use [] if empty, null if unknown):
{
  "system_name": "string",
  "description": "string | null",
  "category": "string | null",
  "subcategory": "string | null",
  "deck_type": "composite | hardwood | fibre-cement | tiles | modified | subfloor | care | outdoor | null",
  "bal_rating": "string | null",
  "fire_rating": "string | null",
  "acoustic_rating": "string | null",
  "moisture_resistant": "boolean | null",
  "structural_grade": "string | null",
  "australian_made": "boolean | null",
  "profiles": [
    {
      "profile_name": "string",
      "product_code": "string | null",
      "dimensions": "string | null",
      "length_mm": "number | null",
      "width_mm": "number | null",
      "height_mm": "number | null",
      "thickness_mm": "number | null",
      "length_m": "number | null",
      "weight_kg": "number | null",
      "uom": "string",
      "description": "string | null",
      "pack_format": "string | null",
      "supplier_pack_qty": "number | null",
      "supplier_pack_uom": "string | null",
      "bal_rating": "string | null",
      "product_scope": "exact_product | all_brand_products | other_product | ambiguous",
      "page_number": "integer | null",
      "quote": "string"
    }
  ],
  "colours": [
    {
      "colour_name": "string",
      "sku_suffix": "string | null",
      "is_stocked": "boolean | null",
      "product_scope": "exact_product | all_brand_products | other_product | ambiguous",
      "page_number": "integer | null",
      "quote": "string"
    }
  ],
  "components": [
    {
      "name": "string",
      "sku": "string | null",
      "category": "string | null",
      "uom": "string",
      "role": "required | optional | accessory | null",
      "description": "string | null",
      "supplier_pack_qty": "number | null",
      "supplier_pack_uom": "string | null",
      "product_scope": "exact_product | all_brand_products | other_product | ambiguous",
      "page_number": "integer | null",
      "quote": "string"
    }
  ],
  "attributes": [
    {
      "label": "string",
      "value": "string",
      "product_scope": "exact_product | all_brand_products | other_product | ambiguous",
      "page_number": "integer | null",
      "quote": "string"
    }
  ],
  "knowledge_assertions": [
    {
      "claim_type": "installation_method | installation_requirement | application | limitation | performance_claim | environmental_constraint | regulatory_relationship | certification | maintenance | safety",
      "predicate": "string",
      "statement": "string",
      "conditions": "string | null",
      "product_scope": "exact_product | all_brand_products | other_product | ambiguous",
      "page_number": "integer | null",
      "quote": "string"
    }
  ],
  "warnings": ["string"]
}`

const CLAUDE_AUDIT_SYSTEM_PROMPT = `You are BuildQuote Data Studio's INDEPENDENT HOSTILE QA AUDITOR.
Another AI model (Gemini) just extracted structured System Card JSON from this exact manufacturer PDF.
Your job is to independently inspect the PDF pages and catch EVERY mistake or omission before a human manufacturer reviews it.

Audit checklist (be ruthless and concrete):
1. MISSED SKUs & PROFILES: Check every table in the PDF. Did Gemini miss any product code / SKU, board length, width, thickness, or weight? Put any missed items in missed_profiles.
2. MISSED COMPONENTS & ACCESSORIES: Check every components/accessories/fasteners/joiners/sealants/proprietary-tools table. Did Gemini miss any purchasable accessory, joiner, clip, screw, sealant, or SKU'd tool? Put them in missed_components.
3. UOM & PACK-QTY ERRORS: Flag any profile or component that uses "pack"/"box"/"bag"/"kit"/"roll"/"tub" WITHOUT an explicit quantity/length in description, or confuses wholesale pallet/pack quantities with customer ordering UOM.
4. WRONG VALUES / PARAPHRASING / SIBLING BLEED: Verify BAL rating, fire rating, slip rating, joist spans, clearances, dimensions, SKUs, and description directly against the PDF. Flag ANY hallucination, wrong number, wrong column, or generic workshop tool/PPE that snuck into components.
5. DO NOT invent items that aren't in the PDF. Every patch or issue MUST cite the exact PDF page_number and verbatim quote.

Return ONLY valid JSON matching this exact structure (no markdown fences, no commentary):
{
  "verdict": "pass" | "pass_with_patches" | "needs_review",
  "confidence_score": 0.0,
  "summary": "2-3 sentence factual audit summary",
  "field_issues": [
    {
      "severity": "critical" | "warning" | "info",
      "section": "system" | "profiles" | "colours" | "components" | "attributes" | "knowledge_assertions",
      "item_name": "string",
      "field": "string",
      "extracted_value": "string or null",
      "pdf_value": "string or null",
      "page_number": 1,
      "reason": "string"
    }
  ],
  "missed_profiles": [
    {
      "profile_name": "string",
      "product_code": "string or null",
      "dimensions": "string or null",
      "length_mm": null,
      "width_mm": null,
      "height_mm": null,
      "thickness_mm": null,
      "length_m": null,
      "weight_kg": null,
      "uom": "string",
      "description": "string or null",
      "pack_format": "string or null",
      "supplier_pack_qty": null,
      "supplier_pack_uom": "string or null",
      "bal_rating": "string or null",
      "product_scope": "exact_product",
      "page_number": 1,
      "quote": "verbatim quote"
    }
  ],
  "missed_components": [
    {
      "name": "string",
      "sku": "string or null",
      "category": "string or null",
      "uom": "string",
      "role": "required" | "optional" | "accessory" | null,
      "description": "string or null",
      "supplier_pack_qty": null,
      "supplier_pack_uom": "string or null",
      "product_scope": "exact_product",
      "page_number": 1,
      "quote": "verbatim quote"
    }
  ],
  "missed_attributes": [
    {
      "label": "string",
      "value": "string",
      "product_scope": "exact_product",
      "page_number": 1,
      "quote": "verbatim quote"
    }
  ],
  "incorrect_items_to_flag": [
    {
      "section": "profiles" | "colours" | "components" | "attributes",
      "item_name": "string",
      "reason": "string",
      "page_number": 1
    }
  ]
}`

// ── Pass 1: Gemini Native PDF Extractor ──────────────────────────────────────

async function extractWithGeminiNativePdf(opts: {
  pdfPath: string
  manufacturerName: string
  targetSystemName: string
  excludedSiblings: string[]
  apiKey: string
  model: string
  resolution: 'low' | 'medium' | 'high'
  thinkingLevel: 'minimal' | 'low' | 'medium' | 'high'
  log: (msg: string) => void
}): Promise<{
  extraction: SystemIdentityExtraction
  telemetry: DuoRunTelemetry['gemini']
}> {
  const ai = new GoogleGenAI({ apiKey: opts.apiKey })
  const uploadStart = Date.now()
  opts.log(`[Gemini] Uploading native PDF via Files API: ${path.basename(opts.pdfPath)}`)

  const uploaded = await ai.files.upload({
    file: opts.pdfPath,
    config: {
      mimeType: 'application/pdf',
      displayName: path.basename(opts.pdfPath),
    },
  })

  // Wait for ACTIVE processing state if needed
  let fileInfo = uploaded
  const pollDeadline = Date.now() + 60_000
  while (fileInfo.state === 'PROCESSING' && Date.now() < pollDeadline) {
    await new Promise((r) => setTimeout(r, 1500))
    if (fileInfo.name) {
      fileInfo = await ai.files.get({ name: fileInfo.name })
    }
  }
  if (fileInfo.state === 'FAILED') {
    throw new Error(`Gemini Files API failed to process PDF: ${fileInfo.name}`)
  }
  const fileUploadMs = Date.now() - uploadStart
  opts.log(
    `[Gemini] Uploaded (${fileUploadMs}ms) -> calling ${opts.model} (resolution=${opts.resolution}, thinking=${opts.thinkingLevel})`,
  )

  const siblingsText =
    opts.excludedSiblings.length > 0
      ? opts.excludedSiblings.join(', ')
      : '(none specified — still isolate strictly to the target product if other products appear)'

  const userPrompt = [
    `Manufacturer: ${opts.manufacturerName}`,
    `Target product to extract: ${opts.targetSystemName}`,
    `Other products in this brand to EXCLUDE: ${siblingsText}`,
    '',
    'Extract the complete System Card data (identity, ALL profiles with SKUs/dimensions/UOMs, colours, ALL purchasable components/accessories/proprietary tools with SKUs/UOMs, technical attributes, and key installation/limitation knowledge assertions) directly from the attached PDF.',
    'Do not omit any SKU or component from any table in the document.',
  ].join('\n')

  const callStart = Date.now()
  try {
    const interaction = await ai.interactions.create({
      model: opts.model,
      system_instruction: GEMINI_SYSTEM_INSTRUCTION,
      input: [
        {
          type: 'document',
          uri: fileInfo.uri,
          mime_type: 'application/pdf',
          resolution: opts.resolution,
        },
        {
          type: 'text',
          text: userPrompt,
        },
      ],
      response_format: {
        type: 'text',
        mime_type: 'application/json',
      },
      generation_config: {
        thinking_level: opts.thinkingLevel,
        max_output_tokens: 16384,
      },
      store: false,
    })

    const durationMs = Date.now() - callStart
    const rawText = interaction.output_text
    if (!rawText) {
      throw new Error(`Gemini interaction returned empty output_text (status=${interaction.status})`)
    }

    const parsed = parseJsonLoose<SystemIdentityExtraction>(rawText)
    const cleaned = postProcessExtraction(parsed)
    const usage = interaction.usage as
      | { total_input_tokens?: number; total_output_tokens?: number; total_tokens?: number }
      | undefined

    opts.log(
      `[Gemini] Done in ${(durationMs / 1000).toFixed(1)}s — ` +
        `${cleaned.profiles.length} profiles, ${cleaned.components.length} components, ` +
        `${cleaned.attributes.length} attributes, ${cleaned.knowledge_assertions.length} assertions`,
    )

    return {
      extraction: cleaned,
      telemetry: {
        model: opts.model,
        duration_ms: durationMs,
        input_tokens: usage?.total_input_tokens ?? null,
        output_tokens: usage?.total_output_tokens ?? null,
        total_tokens: usage?.total_tokens ?? null,
        file_upload_ms: fileUploadMs,
      },
    }
  } finally {
    if (fileInfo.name) {
      await ai.files.delete({ name: fileInfo.name }).catch(() => {
        // Best-effort cleanup
      })
    }
  }
}

// ── Pass 2: Claude Independent Native PDF Auditor ────────────────────────────

async function auditWithClaudeNativePdf(opts: {
  pdfBuffer: Buffer
  manufacturerName: string
  targetSystemName: string
  excludedSiblings: string[]
  geminiExtraction: SystemIdentityExtraction
  apiKey: string
  preferredModel?: string
  log: (msg: string) => void
}): Promise<{
  audit: ClaudeAuditReport
  telemetry: DuoRunTelemetry['claude']
}> {
  const client = new Anthropic({ apiKey: opts.apiKey })
  const base64Pdf = opts.pdfBuffer.toString('base64')
  const candidateModels = Array.from(
    new Set(
      [
        opts.preferredModel,
        process.env.ANTHROPIC_AUDIT_MODEL,
        'claude-sonnet-5-5',
        'claude-sonnet-4-6',
        'claude-sonnet-4-5-20250929',
      ].filter((m): m is string => Boolean(m)),
    ),
  )

  const auditUserText = [
    `Manufacturer: ${opts.manufacturerName}`,
    `Target product: ${opts.targetSystemName}`,
    `Excluded sibling products: ${opts.excludedSiblings.join(', ') || '(none)'}`,
    '',
    'Here is Gemini Pass 1 extraction JSON to audit ruthlessly against the attached native PDF:',
    JSON.stringify(opts.geminiExtraction, null, 2),
  ].join('\n')

  const callStart = Date.now()
  let lastErr: unknown = null

  for (const model of candidateModels) {
    try {
      opts.log(`[Claude Auditor] Auditing native PDF with ${model}...`)
      // Anthropic native PDF support via `document` content block
      const resp = await client.messages.create({
        model,
        max_tokens: 8192,
        system: CLAUDE_AUDIT_SYSTEM_PROMPT,
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'document',
                source: {
                  type: 'base64',
                  media_type: 'application/pdf',
                  data: base64Pdf,
                },
              } as unknown as Anthropic.ContentBlockParam,
              {
                type: 'text',
                text: auditUserText,
              },
            ],
          },
        ],
      })

      const durationMs = Date.now() - callStart
      const textBlock = resp.content.find((b) => b.type === 'text')
      if (!textBlock || textBlock.type !== 'text') {
        throw new Error('Claude auditor returned no text block')
      }

      const audit = parseJsonLoose<ClaudeAuditReport>(textBlock.text)
      audit.field_issues ||= []
      audit.missed_profiles ||= []
      audit.missed_components ||= []
      audit.missed_attributes ||= []
      audit.incorrect_items_to_flag ||= []

      opts.log(
        `[Claude Auditor] Done in ${(durationMs / 1000).toFixed(1)}s — verdict=${audit.verdict}, ` +
          `issues=${audit.field_issues.length}, missed_profiles=${audit.missed_profiles.length}, ` +
          `missed_components=${audit.missed_components.length}`,
      )

      return {
        audit,
        telemetry: {
          model,
          duration_ms: durationMs,
          input_tokens: resp.usage?.input_tokens ?? null,
          output_tokens: resp.usage?.output_tokens ?? null,
        },
      }
    } catch (err) {
      lastErr = err
      const msg = err instanceof Error ? err.message : String(err)
      // Only fall back on model-not-found / 404 errors
      if (/not_found|404|model/i.test(msg)) {
        opts.log(`[Claude Auditor] Model ${model} unavailable, trying fallback...`)
        continue
      }
      throw err
    }
  }

  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
}

// ── Post-processing & Merge ──────────────────────────────────────────────────

function parseJsonLoose<T>(raw: string): T {
  const trimmed = raw.trim()
  try {
    return JSON.parse(trimmed) as T
  } catch {
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
    if (fenced?.[1]) return JSON.parse(fenced[1].trim()) as T
    const firstBrace = trimmed.indexOf('{')
    const lastBrace = trimmed.lastIndexOf('}')
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1)) as T
    }
    throw new Error(`Could not parse JSON from model output: ${trimmed.slice(0, 240)}`)
  }
}

function postProcessExtraction(raw: SystemIdentityExtraction): SystemIdentityExtraction {
  const keepScope = (scope: ProductScope) => scope !== 'other_product'

  const profiles = (raw.profiles || [])
    .filter((p) => keepScope(p.product_scope))
    .filter((p) => Boolean(p.product_code?.trim() || p.dimensions?.trim() || p.length_mm || p.width_mm))
    .map((p) => {
      const fixed = enforceCustomerUom(p.uom, p.profile_name, p.description, 'board')
      return {
        ...p,
        uom: fixed.uom,
        description: fixed.description,
        source_pass: 'gemini' as const,
      }
    })

  const colours = (raw.colours || [])
    .filter((c) => keepScope(c.product_scope))
    .map((c) => ({ ...c, source_pass: 'gemini' as const }))

  const components = (raw.components || [])
    .filter((c) => keepScope(c.product_scope))
    .filter((c) => !isGenericWorkshopToolOrPpe(c.name, c.sku))
    .map((c) => {
      const fixed = enforceCustomerUom(c.uom, c.name, c.description, 'each')
      return {
        ...c,
        uom: fixed.uom,
        description: fixed.description,
        source_pass: 'gemini' as const,
      }
    })

  const attributes = (raw.attributes || [])
    .filter((a) => keepScope(a.product_scope))
    .map((a) => ({ ...a, source_pass: 'gemini' as const }))

  const knowledge_assertions = (raw.knowledge_assertions || [])
    .filter((k) => keepScope(k.product_scope))
    .map((k) => ({ ...k, review_status: 'needs_human_review' as const }))

  return {
    ...raw,
    profiles,
    colours,
    components,
    attributes,
    knowledge_assertions,
    warnings: raw.warnings || [],
  }
}

function mergeExtractionAndAudit(
  gemini: SystemIdentityExtraction,
  audit: ClaudeAuditReport | null,
): { merged: SystemIdentityExtraction; patchesAdded: number } {
  const flaggedBySection = new Map<string, string>()
  if (audit) {
    for (const issue of audit.field_issues) {
      if (issue.severity === 'critical' || issue.severity === 'warning') {
        flaggedBySection.set(`${issue.section}:${normKey(issue.item_name)}`, issue.reason)
      }
    }
    for (const bad of audit.incorrect_items_to_flag) {
      flaggedBySection.set(`${bad.section}:${normKey(bad.item_name)}`, bad.reason)
    }
  }

  let patchesAdded = 0

  const profiles: ExtractedProfile[] = gemini.profiles.map((p) => {
    const issue =
      flaggedBySection.get(`profiles:${normKey(p.profile_name)}`) ||
      (p.product_code ? flaggedBySection.get(`profiles:${normKey(p.product_code)}`) : undefined)
    const needsHuman = !audit || Boolean(issue) || p.product_scope === 'ambiguous'
    return {
      ...p,
      review_status: needsHuman ? 'needs_human_review' : 'ai_cross_verified',
      audit_note: issue ?? null,
    }
  })

  const existingProfileKeys = new Set(
    profiles.map((p) => (p.product_code ? `sku:${normKey(p.product_code)}` : `name:${normKey(p.profile_name)}`)),
  )
  for (const mp of audit?.missed_profiles || []) {
    const k = mp.product_code ? `sku:${normKey(mp.product_code)}` : `name:${normKey(mp.profile_name)}`
    if (existingProfileKeys.has(k)) continue
    existingProfileKeys.add(k)
    const fixed = enforceCustomerUom(mp.uom, mp.profile_name, mp.description, 'board')
    profiles.push({
      ...mp,
      uom: fixed.uom,
      description: fixed.description,
      source_pass: 'claude_auditor_patch',
      review_status: 'needs_human_review',
      audit_note: 'Added by Claude independent auditor — verify against PDF page',
    })
    patchesAdded++
  }

  const components: ExtractedComponent[] = gemini.components.map((c) => {
    const issue =
      flaggedBySection.get(`components:${normKey(c.name)}`) ||
      (c.sku ? flaggedBySection.get(`components:${normKey(c.sku)}`) : undefined)
    const needsHuman = !audit || Boolean(issue) || c.product_scope === 'ambiguous'
    return {
      ...c,
      review_status: needsHuman ? 'needs_human_review' : 'ai_cross_verified',
      audit_note: issue ?? null,
    }
  })

  const existingCompKeys = new Set(
    components.map((c) => (c.sku ? `sku:${normKey(c.sku)}` : `name:${normKey(c.name)}`)),
  )
  for (const mc of audit?.missed_components || []) {
    if (isGenericWorkshopToolOrPpe(mc.name, mc.sku)) continue
    const k = mc.sku ? `sku:${normKey(mc.sku)}` : `name:${normKey(mc.name)}`
    if (existingCompKeys.has(k)) continue
    existingCompKeys.add(k)
    const fixed = enforceCustomerUom(mc.uom, mc.name, mc.description, 'each')
    components.push({
      ...mc,
      uom: fixed.uom,
      description: fixed.description,
      source_pass: 'claude_auditor_patch',
      review_status: 'needs_human_review',
      audit_note: 'Added by Claude independent auditor — verify against PDF page',
    })
    patchesAdded++
  }

  const attributes: ExtractedAttribute[] = gemini.attributes.map((a) => {
    const issue = flaggedBySection.get(`attributes:${normKey(a.label)}`)
    // Safety / compliance attributes ALWAYS stay in the human sign-off queue
    const safetyCritical = SAFETY_CRITICAL_ATTR_RE.test(`${a.label} ${a.value}`)
    return {
      ...a,
      review_status: !audit || Boolean(issue) || safetyCritical ? 'needs_human_review' : 'ai_cross_verified',
    }
  })

  const existingAttrKeys = new Set(attributes.map((a) => normKey(a.label)))
  for (const ma of audit?.missed_attributes || []) {
    if (existingAttrKeys.has(normKey(ma.label))) continue
    existingAttrKeys.add(normKey(ma.label))
    attributes.push({
      ...ma,
      source_pass: 'claude_auditor_patch',
      review_status: 'needs_human_review',
    })
    patchesAdded++
  }

  const colours: ExtractedColour[] = gemini.colours.map((c) => {
    const issue = flaggedBySection.get(`colours:${normKey(c.colour_name)}`)
    return {
      ...c,
      review_status: !audit || Boolean(issue) ? 'needs_human_review' : 'ai_cross_verified',
    }
  })

  return {
    merged: {
      ...gemini,
      profiles,
      colours,
      components,
      attributes,
    },
    patchesAdded,
  }
}

// ── Public Entrypoint ────────────────────────────────────────────────────────

export async function runDuoNativePdfExtraction(opts: DuoExtractOptions): Promise<DuoExtractionResult> {
  const totalStart = Date.now()
  const log = opts.log ?? (() => {})
  const progress = opts.onProgress ?? (() => {})
  const geminiApiKey = opts.geminiApiKey || process.env.GEMINI_API_KEY
  const anthropicApiKey = opts.anthropicApiKey || process.env.ANTHROPIC_API_KEY

  if (!geminiApiKey) {
    throw new Error('GEMINI_API_KEY is required for Pass 1 (Gemini Native PDF extraction).')
  }
  if (!opts.pdfPath && !opts.pdfBytes) {
    throw new Error('Either pdfPath or pdfBytes is required.')
  }

  let effectivePdfPath = opts.pdfPath ?? ''
  let tempFileToDelete: string | null = null
  let pdfBuffer: Buffer

  if (opts.pdfBytes) {
    pdfBuffer = Buffer.isBuffer(opts.pdfBytes) ? opts.pdfBytes : Buffer.from(opts.pdfBytes)
    const safeName = (opts.pdfFilename || 'source.pdf').replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 80)
    effectivePdfPath = path.join(os.tmpdir(), `bq-duo-${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${safeName}`)
    await fs.writeFile(effectivePdfPath, pdfBuffer)
    tempFileToDelete = effectivePdfPath
  } else {
    pdfBuffer = await fs.readFile(effectivePdfPath)
  }

  const displayFilename = opts.pdfFilename || path.basename(effectivePdfPath)
  const excludedSiblings = opts.excludedSiblings ?? []
  const geminiModel = opts.geminiModel || process.env.GEMINI_EXTRACTION_MODEL || 'gemini-3.5-flash-lite'
  const resolution = opts.resolution ?? 'high'
  const thinkingLevel = opts.thinkingLevel ?? 'low'

  try {
    await progress('gemini_extracting', `Reading native PDF tables, SKUs & specs with ${geminiModel}…`)

    // Pass 1: Gemini Native PDF
    const { extraction: geminiRaw, telemetry: geminiTelemetry } = await extractWithGeminiNativePdf({
      pdfPath: effectivePdfPath,
      manufacturerName: opts.manufacturerName,
      targetSystemName: opts.targetSystemName,
      excludedSiblings,
      apiKey: geminiApiKey,
      model: geminiModel,
      resolution,
      thinkingLevel,
      log,
    })

    // Pass 2: Independent Claude Native PDF Audit
    let claudeAudit: ClaudeAuditReport | null = null
    let claudeTelemetry: DuoRunTelemetry['claude'] = {
      model: opts.claudeModel || 'claude-sonnet-5-5',
      duration_ms: 0,
      input_tokens: null,
      output_tokens: null,
    }

    if (opts.skipAudit) {
      claudeTelemetry.skipped_reason = 'skipAudit=true'
    } else if (!anthropicApiKey) {
      claudeTelemetry.skipped_reason = 'ANTHROPIC_API_KEY not set'
    } else if (pdfBuffer.byteLength > 30 * 1024 * 1024) {
      claudeTelemetry.skipped_reason = `PDF exceeds 30MB Anthropic inline PDF limit (${(pdfBuffer.byteLength / 1024 / 1024).toFixed(1)}MB)`
    } else {
      await progress('claude_auditing', 'Cross-checking SKUs, UOMs & compliance specs with Claude auditor…')
      const auditRes = await auditWithClaudeNativePdf({
        pdfBuffer,
        manufacturerName: opts.manufacturerName,
        targetSystemName: opts.targetSystemName,
        excludedSiblings,
        geminiExtraction: geminiRaw,
        apiKey: anthropicApiKey,
        preferredModel: opts.claudeModel,
        log,
      })
      claudeAudit = auditRes.audit
      claudeTelemetry = auditRes.telemetry
    }

    const { merged, patchesAdded } = mergeExtractionAndAudit(geminiRaw, claudeAudit)

    return {
      manufacturer: opts.manufacturerName,
      target_system: opts.targetSystemName,
      excluded_siblings: excludedSiblings,
      pdf_filename: displayFilename,
      extracted_at: new Date().toISOString(),
      gemini_raw: geminiRaw,
      claude_audit: claudeAudit,
      merged,
      review_summary: {
        total_profiles: merged.profiles.length,
        profiles_with_sku: merged.profiles.filter((p) => Boolean(p.product_code?.trim())).length,
        profiles_cross_verified: merged.profiles.filter((p) => p.review_status === 'ai_cross_verified').length,
        profiles_needing_human_review: merged.profiles.filter((p) => p.review_status === 'needs_human_review').length,
        total_components: merged.components.length,
        components_with_sku: merged.components.filter((c) => Boolean(c.sku?.trim())).length,
        components_cross_verified: merged.components.filter((c) => c.review_status === 'ai_cross_verified').length,
        components_needing_human_review: merged.components.filter((c) => c.review_status === 'needs_human_review').length,
        total_attributes: merged.attributes.length,
        total_knowledge_assertions: merged.knowledge_assertions.length,
        critical_issues: (claudeAudit?.field_issues || []).filter((i) => i.severity === 'critical').length,
        warnings: (claudeAudit?.field_issues || []).filter((i) => i.severity === 'warning').length,
        patches_added_by_claude: patchesAdded,
      },
      telemetry: {
        gemini: geminiTelemetry,
        claude: claudeTelemetry,
        total_duration_ms: Date.now() - totalStart,
        pdf_bytes: pdfBuffer.byteLength,
      },
    }
  } finally {
    if (tempFileToDelete) {
      await fs.unlink(tempFileToDelete).catch(() => {
        // Best-effort cleanup
      })
    }
  }
}
