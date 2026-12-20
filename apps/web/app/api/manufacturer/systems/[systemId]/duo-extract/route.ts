// Native Multimodal Duo PDF Extraction Route (Gemini File API + Claude Independent Auditor)
//
// Runs directly in Node.js (Vercel Fluid Compute / local dev) — zero Railway worker,
// zero Python, zero PyMuPDF/Docling OOMs.
//
// Feature-flagged / opt-in:
//   - Call directly via POST /api/manufacturer/systems/[systemId]/duo-extract
//   - Or enable globally for self-serve Setup via USE_DUO_NATIVE_PDF_EXTRACTOR=1
//
// Writes live progress to `pipeline_jobs` (`job_type = 'duo_native_pdf'`) so the
// existing Setup UI polling (`/extraction-status`) and Admin Pipeline Funnel work
// out of the box with zero database migrations.

import { NextRequest, NextResponse } from 'next/server'
import { getStudioSession } from '@/lib/studio-auth/session'
import { createStudioServiceClient } from '@/lib/supabase/service'
import { getObjectFromR2 } from '@/lib/r2'
import { runDuoNativePdfExtraction } from '@/lib/parser/duo-native-pdf'
import { writeDuoExtractionToStaging, type StagingWriteSummary } from '@/lib/parser/duo-staging-writer'

export const runtime = 'nodejs'
export const maxDuration = 300

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const EXTRACTABLE_ROLES = ['install_guide', 'design_guide', 'tech_data', 'source_catalogue']

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ systemId: string }> },
) {
  const { systemId } = await params
  if (!UUID_RE.test(systemId)) {
    return NextResponse.json({ error: 'Invalid system id.' }, { status: 400 })
  }

  const session = await getStudioSession()
  if (!session.profile || !session.user) {
    return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 })
  }

  const body = (await req.json().catch(() => null)) as {
    manufacturerId?: string
    documentId?: string
    dryRun?: boolean
    forceReextract?: boolean
    skipAudit?: boolean
    resolution?: 'low' | 'medium' | 'high'
  } | null

  const manufacturerId = body?.manufacturerId
  const dryRun = body?.dryRun === true
  const forceReextract = body?.forceReextract === true
  if (!manufacturerId || !UUID_RE.test(manufacturerId)) {
    return NextResponse.json({ error: 'manufacturerId is required.' }, { status: 400 })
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

  if (!process.env.GEMINI_API_KEY) {
    return NextResponse.json(
      { error: 'GEMINI_API_KEY is not configured on this deployment.' },
      { status: 500 },
    )
  }

  let supabase: ReturnType<typeof createStudioServiceClient>
  try {
    supabase = createStudioServiceClient()
  } catch {
    return NextResponse.json({ error: 'Service role not configured.' }, { status: 500 })
  }

  const { data: system } = await supabase
    .from('staged_systems')
    .select('id, name')
    .eq('id', systemId)
    .eq('manufacturer_id', manufacturerId)
    .maybeSingle()

  if (!system) {
    return NextResponse.json({ error: 'System not found in this workspace.' }, { status: 404 })
  }
  const systemName = (system as { name: string | null }).name ?? ''

  const [{ data: mfr }, { data: brandSystems }] = await Promise.all([
    supabase
      .from('data_studio_manufacturers')
      .select('name')
      .eq('id', manufacturerId)
      .maybeSingle(),
    supabase
      .from('staged_systems')
      .select('id, name')
      .eq('manufacturer_id', manufacturerId),
  ])

  const manufacturerName = (mfr as { name: string | null } | null)?.name ?? ''
  const excludedSiblings = ((brandSystems ?? []) as Array<{ id: string; name: string | null }>)
    .filter((s) => s.id !== systemId && Boolean(s.name?.trim()))
    .map((s) => s.name!.trim())

  // Fetch linked PDF documents on this system
  const { data: sources, error: sourcesErr } = await supabase
    .from('system_sources')
    .select('id, role, source_document_id, source_documents(id, storage_key, document_name, file_mime_type, status)')
    .eq('manufacturer_id', manufacturerId)
    .eq('staged_system_id', systemId)

  if (sourcesErr) {
    return NextResponse.json({ error: sourcesErr.message }, { status: 500 })
  }

  type SourceDoc = {
    id: string
    storage_key: string | null
    document_name: string | null
    file_mime_type: string | null
    status: string | null
  }
  type SourceRow = {
    id: string
    role: string
    source_document_id: string | null
    source_documents: SourceDoc | SourceDoc[] | null
  }

  let docs = ((sources ?? []) as unknown as SourceRow[])
    .filter((r) => EXTRACTABLE_ROLES.includes(r.role) && r.source_document_id)
    .map((r) => ({
      documentId: r.source_document_id as string,
      doc: Array.isArray(r.source_documents) ? r.source_documents[0] : r.source_documents,
    }))
    .filter((r): r is { documentId: string; doc: SourceDoc } => Boolean(r.doc && r.doc.storage_key))

  if (body?.documentId && UUID_RE.test(body.documentId)) {
    docs = docs.filter((d) => d.documentId === body.documentId)
  }

  if (docs.length === 0) {
    return NextResponse.json(
      { error: 'No stored PDF documents found for this system yet. Upload a PDF first.' },
      { status: 400 },
    )
  }

  // Optional Clean Re-extract: clear ONLY unverified AI rows (never verified data or photos/swatches)
  const cleared: Record<string, number> = {}
  if (forceReextract && !dryRun) {
    const safeClear = async (
      label: string,
      fn: () => PromiseLike<{ count: number | null; error: { message: string } | null }>,
    ) => {
      try {
        const { count, error } = await fn()
        if (!error && typeof count === 'number') cleared[label] = count
      } catch {
        // Non-fatal
      }
    }
    await safeClear('unverifiedAssertions', () =>
      supabase
        .from('knowledge_assertions')
        .delete({ count: 'exact' })
        .eq('staged_system_id', systemId)
        .eq('epistemic_status', 'unverified'),
    )
    await safeClear('pendingProfiles', () =>
      supabase
        .from('staged_system_profiles')
        .delete({ count: 'exact' })
        .eq('staged_system_id', systemId)
        .eq('verification_status', 'pending_review'),
    )
    await safeClear('pendingComponents', () =>
      supabase
        .from('staged_system_components')
        .delete({ count: 'exact' })
        .eq('staged_system_id', systemId)
        .eq('verification_status', 'pending_review'),
    )
  }

  const outcomes: Array<{
    documentId: string
    documentName: string
    jobId: string | null
    ok: boolean
    error?: string
    reviewSummary?: unknown
    auditVerdict?: string | null
    writeSummary?: StagingWriteSummary | null
    telemetry?: unknown
  }> = []

  for (const { documentId, doc } of docs) {
    const docName = doc.document_name || `${documentId}.pdf`
    const nowIso = new Date().toISOString()

    const { data: jobRow } = await supabase
      .from('pipeline_jobs')
      .insert({
        manufacturer_id: manufacturerId,
        document_id: documentId,
        job_type: 'duo_native_pdf',
        status: 'running',
        worker_id: 'vercel-duo-native-pdf',
        started_at: nowIso,
        heartbeat_at: nowIso,
        progress: { stage: 'downloading_r2', detail: `Downloading ${docName} from R2…` },
        payload: {
          engine: 'duo_native_pdf_v1',
          manufacturer_id: manufacturerId,
          manufacturer_name: manufacturerName,
          staged_system_id: systemId,
          source_document_id: documentId,
          system_name: systemName,
          dry_run: dryRun,
          refresh_unverified: forceReextract,
        },
      })
      .select('id')
      .single()

    const jobId = (jobRow as { id?: string } | null)?.id ?? null

    const updateJobProgress = async (stage: string, detail: string) => {
      if (!jobId) return
      try {
        await supabase
          .from('pipeline_jobs')
          .update({
            heartbeat_at: new Date().toISOString(),
            progress: { stage, detail },
          })
          .eq('id', jobId)
      } catch {
        // Non-fatal
      }
    }

    try {
      const r2Res = await getObjectFromR2(doc.storage_key!)
      if (!r2Res.ok) {
        throw new Error(`R2 download failed: ${r2Res.error}`)
      }

      const extraction = await runDuoNativePdfExtraction({
        pdfBytes: r2Res.bytes,
        pdfFilename: docName,
        manufacturerName,
        targetSystemName: systemName,
        excludedSiblings,
        skipAudit: body?.skipAudit === true,
        resolution: body?.resolution ?? 'high',
        onProgress: updateJobProgress,
      })

      let writeSummary: StagingWriteSummary | null = null
      if (!dryRun) {
        await updateJobProgress('writing_staging', 'Saving cross-verified SKUs, UOMs & components to System Card…')
        writeSummary = await writeDuoExtractionToStaging({
          supabase,
          manufacturerId,
          stagedSystemId: systemId,
          sourceDocumentId: documentId,
          systemName,
          result: extraction,
          refreshUnverified: forceReextract,
        })
      }

      if (jobId) {
        await supabase
          .from('pipeline_jobs')
          .update({
            status: 'done',
            completed_at: new Date().toISOString(),
            heartbeat_at: new Date().toISOString(),
            progress: { stage: 'done', detail: 'Complete' },
            result: {
              engine: 'duo_native_pdf_v1',
              reviewSummary: extraction.review_summary,
              auditVerdict: extraction.claude_audit?.verdict ?? null,
              auditConfidence: extraction.claude_audit?.confidence_score ?? null,
              auditSummary: extraction.claude_audit?.summary ?? null,
              writeSummary,
              telemetry: extraction.telemetry,
            },
          })
          .eq('id', jobId)
      }

      outcomes.push({
        documentId,
        documentName: docName,
        jobId,
        ok: true,
        reviewSummary: extraction.review_summary,
        auditVerdict: extraction.claude_audit?.verdict ?? null,
        writeSummary,
        telemetry: extraction.telemetry,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (jobId) {
        await supabase
          .from('pipeline_jobs')
          .update({
            status: 'error',
            completed_at: new Date().toISOString(),
            heartbeat_at: new Date().toISOString(),
            error_message: msg.slice(0, 1000),
          })
          .eq('id', jobId)
      }
      outcomes.push({
        documentId,
        documentName: docName,
        jobId,
        ok: false,
        error: msg,
      })
    }
  }

  const allOk = outcomes.every((o) => o.ok)
  return NextResponse.json(
    {
      ok: allOk,
      engine: 'duo_native_pdf_v1',
      dryRun,
      ...(forceReextract ? { forceReextract: true, cleared } : {}),
      jobIds: outcomes.map((o) => o.jobId).filter((id): id is string => Boolean(id)),
      outcomes,
    },
    { status: allOk ? 200 : 207 },
  )
}
