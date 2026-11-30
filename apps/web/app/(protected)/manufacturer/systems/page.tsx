import { getStudioSession } from '@/lib/studio-auth/session'
import { resolveWorkspaceContextFromRequest, getManufacturerVerificationData } from '@/lib/studio-manufacturer/workspace'
import { createStudioServerClient } from '@/lib/supabase/server'
import { StudioShell } from '@/components/studio/StudioShell'
import { SystemsTable, type SystemRow } from './SystemsTable'

// The Systems list (design doc addendum 3 §C5) — replaces /manufacturer/cms
// as the "Systems" nav destination. Spreadsheet-style: name (inline-
// editable), a live count of photos and linked documents, and a plain-
// English setup status, so a manufacturer can see at a glance which of
// their systems still need attention and click straight into the one that
// does. Row click goes to the guided setup flow (/manufacturer/systems/
// [id]/setup), not the Verify-systems workspace — this list is about
// getting a system's assets and documents in, not correcting extracted
// facts.

export const dynamic = 'force-dynamic'

function setupStatus(s: {
  photosCount: number
  linksCount: number
  documentsCount: number
  hasStructuredData: boolean
}): SystemRow['setupStatus'] {
  if (s.photosCount === 0 && s.linksCount === 0 && s.documentsCount === 0) return 'not_started'
  if (s.hasStructuredData) return 'ready_to_verify'
  return 'in_progress'
}

export default async function SystemsListPage() {
  const session = await getStudioSession()
  const ctx = await resolveWorkspaceContextFromRequest(session)

  if (!ctx.found) {
    return (
      <StudioShell role="manufacturer" subtitle="Systems">
        <h1 style={{ fontSize: '1.25rem', marginBottom: '1rem' }}>Systems</h1>
        <div className="studio-info">
          {ctx.reason === 'admin_no_context'
            ? 'Admin support access — select a manufacturer workspace from the admin panel first.'
            : 'No manufacturer workspace assigned. Contact BuildQuote admin.'}
        </div>
      </StudioShell>
    )
  }

  const result = await getManufacturerVerificationData(ctx.manufacturerId)
  if (!result.ok) {
    return (
      <StudioShell role="manufacturer" subtitle="Systems">
        <h1 style={{ fontSize: '1.25rem', marginBottom: '1rem' }}>Systems</h1>
        <div className="studio-warn">Could not load systems: {result.error}</div>
      </StudioShell>
    )
  }

  const { manufacturer, systems } = result

  // Documents-linked-per-system count (system_sources, migration 051) +
  // latest extraction job timestamps/in-flight state (pipeline_jobs).
  // Both degrade gracefully so pre-migration environments never break.
  const documentCounts = new Map<string, number>()
  const lastExtractedMap = new Map<string, string>()
  const extractingSystems = new Set<string>()
  try {
    const supabase = createStudioServerClient()
    const [sourcesRes, jobsRes] = await Promise.all([
      supabase
        .from('system_sources')
        .select('staged_system_id')
        .eq('manufacturer_id', ctx.manufacturerId),
      supabase
        .from('pipeline_jobs')
        .select('status, job_type, payload, completed_at, created_at, started_at, heartbeat_at')
        .eq('manufacturer_id', ctx.manufacturerId)
        .in('job_type', ['docling', 'system_identity_parser', 'knowledge_parser'])
        .order('created_at', { ascending: false })
        .limit(200),
    ])
    if (!sourcesRes.error) {
      for (const row of (sourcesRes.data ?? []) as { staged_system_id: string | null }[]) {
        if (!row.staged_system_id) continue
        documentCounts.set(row.staged_system_id, (documentCounts.get(row.staged_system_id) ?? 0) + 1)
      }
    }
    if (!jobsRes.error) {
      const staleCutoffMs = Date.now() - 15 * 60 * 1000
      for (const job of (jobsRes.data ?? []) as {
        status: string
        job_type: string
        payload: Record<string, unknown> | null
        completed_at: string | null
        created_at: string
        started_at?: string | null
        heartbeat_at?: string | null
      }[]) {
        const sid = typeof job.payload?.staged_system_id === 'string' ? job.payload.staged_system_id : null
        if (!sid) continue
        if (job.status === 'pending') {
          extractingSystems.add(sid)
        } else if (job.status === 'running') {
          const beat = job.heartbeat_at ?? job.started_at ?? job.created_at
          if (!beat || Date.parse(beat) >= staleCutoffMs) {
            extractingSystems.add(sid)
          }
        } else if (job.status === 'done' && job.completed_at) {
          const prev = lastExtractedMap.get(sid)
          if (!prev || job.completed_at > prev) {
            lastExtractedMap.set(sid, job.completed_at)
          }
        }
      }
    }
  } catch {
    /* optional tables not available yet */
  }

  const rows: SystemRow[] = systems.map((s) => {
    const photosCount = s.gallery_images?.length ?? 0
    const linksCount = s.custom_document_links?.length ?? 0
    const documentsCount = documentCounts.get(s.id) ?? 0
    const hasStructuredData =
      s.profiles.length > 0 || s.colours.length > 0 || s.components.length > 0 ||
      (s.custom_technical_attributes?.length ?? 0) > 0
    const lastExtractedAt = lastExtractedMap.get(s.id) ?? null
    // Pick the most recent action timestamp between staged_systems.updated_at and last completed extraction
    const lastUpdatedAt =
      lastExtractedAt && (!s.updated_at || lastExtractedAt > s.updated_at)
        ? lastExtractedAt
        : (s.updated_at ?? null)
    const isExtracting = extractingSystems.has(s.id)
    return {
      id: s.id,
      name: s.name,
      photosCount,
      linksCount,
      documentsCount,
      setupStatus: isExtracting
        ? 'extracting'
        : setupStatus({ photosCount, linksCount, documentsCount, hasStructuredData }),
      lastUpdatedAt,
      lastExtractedAt,
      lastPublishedAt: s.last_published_at ?? null,
      publishedVersion: s.published_version ?? null,
      publishStatus: s.publish_status ?? null,
    }
  })

  return (
    <StudioShell role="manufacturer" subtitle={`${manufacturer.name} · Systems`}>
      <div style={{ marginBottom: '0.5rem' }}>
        <h1 style={{ fontSize: '1.25rem', margin: 0 }}>Systems</h1>
        <p style={{ fontSize: '0.875rem', color: 'var(--ds-text-muted)', margin: '0.5rem 0 0', lineHeight: 1.65, maxWidth: 640 }}>
          List every building product you want turned into a System Card.
          Step 1. Add a System Name. Step 2. Open System to add source
          documents, photos and links.
        </p>
      </div>

      <SystemsTable manufacturerId={ctx.manufacturerId} initialRows={rows} />
    </StudioShell>
  )
}
