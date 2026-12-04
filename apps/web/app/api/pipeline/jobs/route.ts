import { NextRequest, NextResponse } from 'next/server'
import { getStudioSession } from '@/lib/studio-auth/session'
import { createStudioServiceClient } from '@/lib/supabase/service'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// Live feed for the pipeline funnel (2026-07-18 audit): one endpoint that
// returns every recent pipeline_jobs row for a manufacturer — worker jobs AND
// manual terminal runs reported via scripts/lib/pipeline_report.py (those may
// have manufacturer_id null, e.g. standalone docling runs, so they are
// included when recent) — PLUS a globalQueue snapshot of what the single
// cloud worker is running and queued to run next across ALL manufacturers.
// The server timestamp lets the client compute "stalled" without trusting
// the browser clock.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function extractFilenameFromUrl(url: unknown): string | null {
  if (typeof url !== 'string' || !url.trim()) return null
  try {
    const parsed = new URL(url)
    const seg = parsed.pathname.split('/').filter(Boolean).pop()
    if (!seg) return parsed.hostname
    return decodeURIComponent(seg).replace(/\+/g, ' ')
  } catch {
    return null
  }
}

export async function GET(req: NextRequest) {
  const session = await getStudioSession()
  if (session.globalRole !== 'buildquote_admin') {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const manufacturerId = req.nextUrl.searchParams.get('manufacturerId')
  // Interpolated into a PostgREST `or` filter below — must be a plain UUID so
  // it can never inject extra filter terms.
  if (!manufacturerId || !UUID_RE.test(manufacturerId)) {
    return NextResponse.json({ error: 'manufacturerId must be a UUID' }, { status: 400 })
  }

  const supabase = createStudioServiceClient()
  const since = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString()

  const [mfrJobsRes, globalActiveRes] = await Promise.all([
    supabase
      .from('pipeline_jobs')
      .select('*')
      .or(`manufacturer_id.eq.${manufacturerId},manufacturer_id.is.null`)
      .gte('created_at', since)
      .order('created_at', { ascending: false })
      .limit(30),
    supabase
      .from('pipeline_jobs')
      .select(
        'id, manufacturer_id, job_type, status, created_at, started_at, completed_at, heartbeat_at, worker_id, document_id, payload, progress, result, error_message, log_lines',
        { count: 'exact' },
      )
      .in('status', ['running', 'pending'])
      .order('created_at', { ascending: true })
      .limit(60),
  ])

  if (mfrJobsRes.error) {
    return NextResponse.json({ error: mfrJobsRes.error.message }, { status: 500 })
  }

  const jobs = (mfrJobsRes.data ?? []) as any[]
  const globalRows = (globalActiveRes.error ? [] : (globalActiveRes.data ?? [])) as any[]
  const totalActiveCount = globalActiveRes.error ? 0 : (globalActiveRes.count ?? globalRows.length)

  // Batch-resolve human-friendly brand, product, and document names across both feeds
  const allRows = [...jobs, ...globalRows]
  const mfrIds = Array.from(
    new Set(allRows.map((j) => j.manufacturer_id).filter((id): id is string => typeof id === 'string' && UUID_RE.test(id))),
  )
  const sysIds = Array.from(
    new Set(
      allRows
        .map((j) => j.payload?.staged_system_id)
        .filter((id): id is string => typeof id === 'string' && UUID_RE.test(id)),
    ),
  )
  const docIds = Array.from(
    new Set(allRows.map((j) => j.document_id).filter((id): id is string => typeof id === 'string' && UUID_RE.test(id))),
  )

  const [mfrsRes, systemsRes, docsRes] = await Promise.all([
    mfrIds.length > 0
      ? supabase.from('data_studio_manufacturers').select('id, name').in('id', mfrIds)
      : Promise.resolve({ data: [] as any[] }),
    sysIds.length > 0
      ? supabase.from('staged_systems').select('id, name').in('id', sysIds)
      : Promise.resolve({ data: [] as any[] }),
    docIds.length > 0
      ? supabase.from('source_documents').select('id, document_name').in('id', docIds)
      : Promise.resolve({ data: [] as any[] }),
  ])

  const mfrNameById = new Map<string, string>()
  for (const m of (mfrsRes.data ?? []) as { id: string; name: string | null }[]) {
    if (m.id && m.name) mfrNameById.set(m.id, m.name)
  }
  const sysNameById = new Map<string, string>()
  for (const s of (systemsRes.data ?? []) as { id: string; name: string | null }[]) {
    if (s.id && s.name) sysNameById.set(s.id, s.name)
  }
  const docNameById = new Map<string, string>()
  for (const d of (docsRes.data ?? []) as { id: string; document_name: string | null }[]) {
    if (d.id && d.document_name) docNameById.set(d.id, d.document_name)
  }

  const resolveContext = (j: any) => {
    const payload = (j.payload ?? {}) as Record<string, any>
    const mfrId = typeof j.manufacturer_id === 'string' ? j.manufacturer_id : null
    const sysId = typeof payload.staged_system_id === 'string' ? payload.staged_system_id : null
    const docId = typeof j.document_id === 'string' ? j.document_id : null

    const manufacturerName =
      (mfrId ? mfrNameById.get(mfrId) : null) ??
      (typeof payload.manufacturer_name === 'string' && payload.manufacturer_name.trim()
        ? payload.manufacturer_name.trim()
        : null)

    const systemName =
      (sysId ? sysNameById.get(sysId) : null) ??
      (typeof payload.system_name === 'string' && payload.system_name.trim()
        ? payload.system_name.trim()
        : null)

    const documentName =
      (docId ? docNameById.get(docId) : null) ??
      (typeof payload.document_name === 'string' && payload.document_name.trim()
        ? payload.document_name.trim()
        : null) ??
      extractFilenameFromUrl(payload.source_url)

    return { manufacturerId: mfrId, manufacturerName, systemId: sysId, systemName, documentName }
  }

  const mapJob = (j: any, maxLogLines: number) => {
    const ctx = resolveContext(j)
    return {
      id: j.id,
      manufacturerId: ctx.manufacturerId,
      manufacturerName: ctx.manufacturerName,
      systemId: ctx.systemId,
      systemName: ctx.systemName,
      documentName: ctx.documentName,
      jobType: j.job_type,
      status: j.status,
      createdAt: j.created_at,
      startedAt: j.started_at,
      completedAt: j.completed_at,
      // heartbeat_at arrives with migration 059; null until then and the
      // client falls back to started_at for staleness.
      heartbeatAt: j.heartbeat_at ?? null,
      workerId: j.worker_id,
      documentId: j.document_id,
      progress: j.progress ?? {},
      result: j.result ?? {},
      errorMessage: j.error_message,
      logTail: maxLogLines > 0 ? (j.log_lines ?? []).slice(-maxLogLines) : [],
    }
  }

  const runningGlobal = globalRows
    .filter((j) => j.status === 'running')
    .sort((a, b) => Date.parse(b.started_at ?? b.created_at) - Date.parse(a.started_at ?? a.created_at))
    .map((j) => mapJob(j, 10))

  const pendingGlobal = globalRows
    .filter((j) => j.status === 'pending')
    .map((j) => mapJob(j, 0))

  const totalPending = Math.max(pendingGlobal.length, totalActiveCount - runningGlobal.length)

  return NextResponse.json({
    now: new Date().toISOString(),
    jobs: jobs.map((j) => mapJob(j, 15)),
    globalQueue: {
      running: runningGlobal,
      pending: pendingGlobal,
      totalPending,
    },
  })
}
