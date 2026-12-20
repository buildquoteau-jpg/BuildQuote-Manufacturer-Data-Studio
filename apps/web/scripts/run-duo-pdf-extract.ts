/**
 * CLI Benchmark Runner for Duo Native PDF Extraction (Gemini File API + Claude Auditor)
 *
 * Usage (from apps/web):
 *   npx tsx scripts/run-duo-pdf-extract.ts \
 *     --pdf "C:\Users\Melia Borg\Desktop\Decks WA\Hardie deck\Hardie_Deck_Installation_Guide.pdf" \
 *     --manufacturer "James Hardie" \
 *     --system "HardieDeck™" \
 *     [--exclude "TimberTech® Vintage,TimberTech® Reserve"] \
 *     [--gemini-model gemini-4-hydrogen] \
 *     [--claude-model claude-sonnet-4-6] \
 *     [--skip-audit]
 *
 * Writes dry-run JSON + Markdown report to <repo-root>/.local/duo-extract-runs/
 * Zero database writes.
 */

import fs from 'node:fs'
import path from 'node:path'
import { runDuoNativePdfExtraction, type DuoExtractionResult } from '../lib/parser/duo-native-pdf'

function loadEnvFile(filePath: string) {
  if (!fs.existsSync(filePath)) return
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) continue
    const idx = trimmed.indexOf('=')
    const key = trimmed.slice(0, idx).trim()
    const val = trimmed.slice(idx + 1).trim().replace(/^["']|["']$/g, '')
    if (!process.env[key] && val) {
      process.env[key] = val
    }
  }
}

function parseArgs(argv: string[]) {
  const args: Record<string, string | boolean> = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) continue
    const key = a.slice(2)
    const next = argv[i + 1]
    if (!next || next.startsWith('--')) {
      args[key] = true
    } else {
      args[key] = next
      i++
    }
  }
  return args
}

function renderMarkdownReport(res: DuoExtractionResult): string {
  const m = res.merged
  const s = res.review_summary
  const t = res.telemetry
  const lines: string[] = [
    `# Duo Native PDF Extraction Report — ${res.manufacturer} · ${res.target_system}`,
    '',
    `- **Source PDF:** \`${res.pdf_filename}\` (${(t.pdf_bytes / 1024 / 1024).toFixed(2)} MB)`,
    `- **Pass 1 (Gemini Native PDF):** \`${t.gemini.model}\` — ${(t.gemini.duration_ms / 1000).toFixed(1)}s (upload ${(t.gemini.file_upload_ms / 1000).toFixed(1)}s) · tokens in=${t.gemini.input_tokens ?? '?'} out=${t.gemini.output_tokens ?? '?'}`,
    `- **Pass 2 (Claude Auditor):** \`${t.claude.model}\` — ${t.claude.skipped_reason ? `SKIPPED (${t.claude.skipped_reason})` : `${(t.claude.duration_ms / 1000).toFixed(1)}s · tokens in=${t.claude.input_tokens ?? '?'} out=${t.claude.output_tokens ?? '?'}`}`,
    `- **Total Wall Time:** ${(t.total_duration_ms / 1000).toFixed(1)}s`,
    `- **Audit Verdict:** **${res.claude_audit?.verdict ?? 'N/A'}** (confidence: ${res.claude_audit?.confidence_score ?? 'N/A'})`,
    '',
    '## Summary',
    '',
    `| Metric | Count |`,
    `|---|---:|`,
    `| Profiles extracted | ${s.total_profiles} (${s.profiles_with_sku} with SKU) |`,
    `| Profiles auto cross-verified | ${s.profiles_cross_verified} / ${s.total_profiles} |`,
    `| Components / Accessories extracted | ${s.total_components} (${s.components_with_sku} with SKU) |`,
    `| Components auto cross-verified | ${s.components_cross_verified} / ${s.total_components} |`,
    `| Technical Attributes | ${s.total_attributes} |`,
    `| Knowledge Assertions | ${s.total_knowledge_assertions} |`,
    `| Claude Auditor Patches Added | ${s.patches_added_by_claude} |`,
    `| Claude Critical / Warning Issues | ${s.critical_issues} critical / ${s.warnings} warning |`,
    '',
    '## System Identity',
    `- **Description:** ${m.description ?? '*(null)*'}`,
    `- **Category / Subcategory / Deck Type:** ${m.category ?? '-'} / ${m.subcategory ?? '-'} / ${m.deck_type ?? '-'}`,
    `- **BAL Rating:** ${m.bal_rating ?? '-'} | **Fire:** ${m.fire_rating ?? '-'} | **Structural:** ${m.structural_grade ?? '-'}`,
    '',
    '## Profiles (Boards / Sheets / Primary SKUs)',
    '',
    '| Profile | SKU | Dimensions | UOM | Pack Info | Status | Pg |',
    '|---|---|---|---|---|---|---:|',
    ...m.profiles.map(
      (p) =>
        `| ${p.profile_name} | \`${p.product_code ?? '—'}\` | ${p.dimensions ?? '—'} | ${p.uom} | ${p.supplier_pack_qty ? `${p.supplier_pack_qty} ${p.supplier_pack_uom ?? ''}`.trim() : p.pack_format ?? '—'} | ${p.review_status}${p.source_pass === 'claude_auditor_patch' ? ' (Claude patch)' : ''} | ${p.page_number ?? '?'} |`,
    ),
    '',
    '## Components & Accessories',
    '',
    '| Component | SKU | Category | UOM | Role | Description / Pack | Status | Pg |',
    '|---|---|---|---|---|---|---|---:|',
    ...m.components.map(
      (c) =>
        `| ${c.name} | \`${c.sku ?? '—'}\` | ${c.category ?? '—'} | ${c.uom} | ${c.role ?? '—'} | ${(c.description ?? '—').replace(/\|/g, '/')} | ${c.review_status}${c.source_pass === 'claude_auditor_patch' ? ' (Claude patch)' : ''} | ${c.page_number ?? '?'} |`,
    ),
    '',
    '## Technical Attributes',
    '',
    '| Attribute | Value | Status | Pg |',
    '|---|---|---|---:|',
    ...m.attributes.map(
      (a) => `| ${a.label} | ${a.value.replace(/\|/g, '/')} | ${a.review_status} | ${a.page_number ?? '?'} |`,
    ),
    '',
  ]

  if (res.claude_audit) {
    lines.push('## Claude Independent Auditor Notes', '', res.claude_audit.summary, '')
    if (res.claude_audit.field_issues.length > 0) {
      lines.push('| Severity | Section | Item | Field | Gemini | PDF Actual | Pg | Reason |')
      lines.push('|---|---|---|---|---|---|---:|---|')
      for (const i of res.claude_audit.field_issues) {
        lines.push(
          `| **${i.severity}** | ${i.section} | ${i.item_name} | ${i.field} | ${i.extracted_value ?? '—'} | ${i.pdf_value ?? '—'} | ${i.page_number ?? '?'} | ${i.reason.replace(/\|/g, '/')} |`,
        )
      }
      lines.push('')
    }
  }

  return lines.join('\n')
}

async function main() {
  const repoRoot = path.resolve(__dirname, '..', '..', '..')
  loadEnvFile(path.join(repoRoot, '.env.local'))
  loadEnvFile(path.join(repoRoot, 'apps', 'web', '.env.local'))
  // Convenience fallback for local testing if GEMINI_API_KEY lives in Decks-WA/.env.local
  loadEnvFile(path.join('C:', 'Users', 'Melia Borg', 'Decks-WA', '.env.local'))

  const args = parseArgs(process.argv.slice(2))
  const pdfPath = String(args.pdf || '')
  const manufacturer = String(args.manufacturer || '')
  const system = String(args.system || '')

  if (!pdfPath || !manufacturer || !system) {
    console.error(
      'Usage: npx tsx scripts/run-duo-pdf-extract.ts --pdf <path> --manufacturer "<name>" --system "<name>" [--exclude "A,B"] [--gemini-model gemini-4-hydrogen] [--claude-model claude-sonnet-4-6] [--skip-audit]',
    )
    process.exit(1)
  }

  const excludedSiblings = typeof args.exclude === 'string'
    ? args.exclude.split(',').map((s) => s.trim()).filter(Boolean)
    : []

  const result = await runDuoNativePdfExtraction({
    pdfPath,
    manufacturerName: manufacturer,
    targetSystemName: system,
    excludedSiblings,
    geminiModel: typeof args['gemini-model'] === 'string' ? args['gemini-model'] : undefined,
    claudeModel: typeof args['claude-model'] === 'string' ? args['claude-model'] : undefined,
    resolution:
      args.resolution === 'low' || args.resolution === 'medium' || args.resolution === 'high'
        ? args.resolution
        : undefined,
    thinkingLevel:
      args.thinking === 'minimal' || args.thinking === 'low' || args.thinking === 'medium' || args.thinking === 'high'
        ? args.thinking
        : undefined,
    skipAudit: Boolean(args['skip-audit']),
    log: (msg) => console.log(msg),
  })

  const outDir = path.join(repoRoot, '.local', 'duo-extract-runs')
  fs.mkdirSync(outDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const safeSlug = `${manufacturer}-${system}`.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 60)
  const jsonPath = path.join(outDir, `${safeSlug}_${stamp}.json`)
  const mdPath = path.join(outDir, `${safeSlug}_${stamp}.md`)

  fs.writeFileSync(jsonPath, JSON.stringify(result, null, 2), 'utf8')
  fs.writeFileSync(mdPath, renderMarkdownReport(result), 'utf8')

  console.log('\n=== DUO EXTRACTION COMPLETE ===')
  console.log(`JSON report: ${jsonPath}`)
  console.log(`MD report:   ${mdPath}`)
  console.log(JSON.stringify(result.review_summary, null, 2))
}

main().catch((err) => {
  console.error('[run-duo-pdf-extract] FAILED:', err)
  process.exit(1)
})
