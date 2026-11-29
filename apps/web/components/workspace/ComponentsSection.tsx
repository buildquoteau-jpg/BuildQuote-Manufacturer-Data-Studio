'use client'

// Components & accessories — design doc §7.3, replaces VerificationGrid's
// Components block. Role-based grouping (required/optional/accessory) isn't
// available from getManufacturerVerificationData yet (staged_system_
// components.role isn't selected there) — flat list for now, a small,
// separate follow-up once that query is extended.

import { useEffect, useRef, useState, useTransition, type ClipboardEvent, type DragEvent } from 'react'
import { useRouter } from 'next/navigation'
import {
  addMissingComponent,
  updateComponent,
  unlinkComponent,
  linkExistingComponent,
  getManufacturerComponents,
} from '@/lib/studio-manufacturer/verification-actions'
import type { VerificationSystemComponent } from '@/lib/studio-manufacturer/workspace'
import { InlineItemImagePicker } from './InlineItemImagePicker'

export function ComponentsSection({
  systemId, manufacturerId, initialComponents, websiteUrl,
}: {
  systemId: string
  manufacturerId: string
  initialComponents: VerificationSystemComponent[]
  websiteUrl?: string | null
}) {
  const router = useRouter()
  const [components, setComponents] = useState(initialComponents)
  useEffect(() => { setComponents(initialComponents) }, [initialComponents])
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const [pullUrl, setPullUrl] = useState(websiteUrl ?? '')
  const [pulling, setPulling] = useState(false)
  const [pullMsg, setPullMsg] = useState<string | null>(null)
  const [extractingShot, setExtractingShot] = useState(false)
  const [shotDragOver, setShotDragOver] = useState(false)
  const shotInputRef = useRef<HTMLInputElement>(null)
  const [adding, setAdding] = useState(false)
  const [draft, setDraft] = useState({ name: '', sku: '' })
  const [linking, setLinking] = useState(false)
  const [existing, setExisting] = useState<{ id: string; name: string; sku: string | null; description: string | null }[] | null>(null)

  async function pullPicsFromPage() {
    const trimmed = pullUrl.trim()
    if (!trimmed) return
    setPulling(true)
    setError(null)
    setPullMsg(null)
    try {
      const res = await fetch(`/api/manufacturer/systems/${systemId}/import-from-url`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ manufacturerId, url: trimmed, mode: 'item_images', autoExtract: false }),
      })
      const data = await res.json()
      if (!res.ok) { setError(data.error ?? 'Could not pull component pics.'); return }
      const total = (data.componentPicsAdded ?? 0) + (data.profilePicsAdded ?? 0) + (data.componentSkusAdded ?? 0)
      setPullMsg(
        total > 0
          ? `Matched ${data.componentPicsAdded ?? 0} component pic${data.componentPicsAdded === 1 ? '' : 's'}${data.componentSkusAdded ? `, ${data.componentSkusAdded} SKU${data.componentSkusAdded === 1 ? '' : 's'}` : ''}${data.profilePicsAdded ? ` & ${data.profilePicsAdded} profile pic${data.profilePicsAdded === 1 ? '' : 's'}` : ''}.`
          : 'No matching accessory photos were found on that page — drag photos straight onto + Pic or use Import SKUs from screenshot.',
      )
      if (total > 0) router.refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setPulling(false)
    }
  }

  async function importFromScreenshot(file: File) {
    setExtractingShot(true)
    setError(null)
    setPullMsg(null)
    try {
      const fd = new FormData()
      fd.append('manufacturerId', manufacturerId)
      fd.append('image', file)
      const res = await fetch(`/api/manufacturer/systems/${systemId}/extract-components-from-image`, {
        method: 'POST',
        body: fd,
      })
      const data = await res.json()
      if (!res.ok) {
        setError(data.error ?? 'Could not extract accessories from screenshot.')
        return
      }
      const added = data.added ?? 0
      const updated = data.updated ?? 0
      setPullMsg(
        added + updated > 0
          ? `Extracted from screenshot: ${added} new item${added === 1 ? '' : 's'} added, ${updated} existing SKU${updated === 1 ? '' : 's'} updated.`
          : `Read ${data.totalExtracted ?? 0} item(s) — all already up to date.`,
      )
      if (added + updated > 0) router.refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setExtractingShot(false)
    }
  }

  function handleSectionPaste(e: ClipboardEvent<HTMLDivElement>) {
    // Only intercept image pastes when not inside a text input (InlineItemImagePicker handles its own)
    const tag = (e.target as HTMLElement | null)?.tagName
    if (tag === 'INPUT' || tag === 'TEXTAREA') return
    const imgItem = Array.from(e.clipboardData?.items ?? []).find((it) => it.type.startsWith('image/'))
    if (!imgItem) return
    const f = imgItem.getAsFile()
    if (f) {
      e.preventDefault()
      void importFromScreenshot(f)
    }
  }

  function handleShotDragOver(e: DragEvent<HTMLButtonElement>) {
    e.preventDefault()
    e.stopPropagation()
    e.dataTransfer.dropEffect = 'copy'
    if (!shotDragOver) setShotDragOver(true)
  }

  function handleShotDragLeave(e: DragEvent<HTMLButtonElement>) {
    e.preventDefault()
    e.stopPropagation()
    setShotDragOver(false)
  }

  function handleShotDrop(e: DragEvent<HTMLButtonElement>) {
    e.preventDefault()
    e.stopPropagation()
    setShotDragOver(false)
    if (extractingShot) return
    const file = Array.from(e.dataTransfer.files ?? []).find((f) => f.type.startsWith('image/') || /\.(png|jpe?g|webp|gif)$/i.test(f.name))
    if (file) {
      void importFromScreenshot(file)
      return
    }
    setError('Drop a screenshot image file (PNG, JPG, WebP) here — or press Win+Shift+S then Ctrl+V.')
  }

  function rename(id: string, field: 'name' | 'sku', value: string) {
    setComponents((prev) => prev.map((c) => (c.id === id ? { ...c, [field]: value } : c)))
    startTransition(async () => {
      const res = await updateComponent(id, manufacturerId, { [field]: value || null })
      if (!res.ok) setError(res.error)
    })
  }

  function saveImage(id: string, url: string | null) {
    setComponents((prev) => prev.map((c) => (c.id === id ? { ...c, image_url: url } : c)))
    startTransition(async () => {
      const res = await updateComponent(id, manufacturerId, { image_url: url })
      if (!res.ok) setError(res.error)
    })
  }

  function remove(id: string) {
    setComponents((prev) => prev.filter((c) => c.id !== id))
    startTransition(async () => {
      const res = await unlinkComponent(id, systemId, manufacturerId)
      if (!res.ok) setError(res.error)
    })
  }

  function addRow() {
    if (!draft.name.trim()) return
    startTransition(async () => {
      const res = await addMissingComponent(systemId, manufacturerId, { name: draft.name.trim(), sku: draft.sku.trim() || undefined })
      if (!res.ok) { setError(res.error); return }
      setComponents((prev) => [...prev, {
        id: res.id, name: draft.name.trim(), sku: draft.sku || null, description: null,
        category: null, uom: null, supplier_pack_qty: null, supplier_pack_uom: null,
        sort_order: components.length, procurement_route: null,
      }])
      setDraft({ name: '', sku: '' })
      setAdding(false)
    })
  }

  async function openLinkExisting() {
    setLinking(true)
    if (!existing) {
      const res = await getManufacturerComponents(manufacturerId)
      setExisting(res.ok ? res.components : [])
    }
  }

  function pickExisting(componentId: string) {
    const found = existing?.find((c) => c.id === componentId)
    startTransition(async () => {
      const res = await linkExistingComponent(systemId, componentId, manufacturerId)
      if (!res.ok) { setError(res.error); return }
      if (found) setComponents((prev) => [...prev, { ...found, category: null, uom: null, supplier_pack_qty: null, supplier_pack_uom: null, sort_order: components.length, procurement_route: null }])
      setLinking(false)
    })
  }

  return (
    <div onPaste={handleSectionPaste}>
      <input
        ref={shotInputRef}
        type="file"
        accept=".png,.jpg,.jpeg,.webp,.gif"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0]
          if (f) void importFromScreenshot(f)
          e.target.value = ''
        }}
      />
      <div style={{ display: 'flex', gap: '0.4rem', marginBottom: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
        <input
          type="url"
          value={pullUrl}
          onChange={(e) => setPullUrl(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); pullPicsFromPage() } }}
          placeholder="Product or accessories page URL…"
          disabled={pulling}
          style={{ flex: 1, minWidth: 160, padding: '0.32rem 0.5rem', border: '1px solid var(--ds-border, #d1d5db)', borderRadius: 6, fontSize: '0.8rem' }}
        />
        <button
          type="button"
          onClick={pullPicsFromPage}
          disabled={pulling || !pullUrl.trim()}
          style={{
            fontSize: '0.75rem', fontWeight: 700, color: '#185D7A',
            background: 'rgba(24,93,122,0.08)', border: '1px solid rgba(24,93,122,0.35)',
            borderRadius: 6, padding: '0.32rem 0.6rem', cursor: pulling || !pullUrl.trim() ? 'default' : 'pointer',
            whiteSpace: 'nowrap',
          }}
        >
          {pulling ? 'Pulling…' : '⚡ Pull pics'}
        </button>
        <button
          type="button"
          onClick={() => shotInputRef.current?.click()}
          onDragOver={handleShotDragOver}
          onDragEnter={handleShotDragOver}
          onDragLeave={handleShotDragLeave}
          onDrop={handleShotDrop}
          disabled={extractingShot}
          title="Drag & drop a screenshot here, click to upload, or press Ctrl+V to extract all accessory names, SKUs, and pack sizes via AI Vision"
          style={{
            fontSize: '0.75rem', fontWeight: 700,
            color: shotDragOver ? '#0f4c64' : '#fff',
            background: extractingShot ? '#94a3b8' : shotDragOver ? '#e0f2fe' : '#185D7A',
            border: shotDragOver ? '2px dashed #0284c7' : '1.5px dashed rgba(255,255,255,0.45)',
            borderRadius: 6, padding: '0.36rem 0.7rem', cursor: extractingShot ? 'default' : 'pointer',
            whiteSpace: 'nowrap', transition: 'all 120ms ease',
          }}
        >
          {extractingShot
            ? 'Reading screenshot…'
            : shotDragOver
              ? '📥 Drop screenshot to import SKUs'
              : '📷 Drop or click screenshot to import SKUs'}
        </button>
      </div>
      <div style={{ fontSize: '0.7rem', color: 'var(--ds-text-muted, #64748b)', marginBottom: '0.5rem', lineHeight: 1.4 }}>
        Tip: <strong>drag &amp; drop</strong> an Accessories screenshot onto the blue button (or <strong>Win+Shift+S → Ctrl+V</strong> anywhere here) to pull all SKUs at once, and <strong>drag photos from another tab</strong> onto any <strong>+ Pic</strong> box.
      </div>
      {pullMsg && <div style={{ fontSize: '0.76rem', color: '#16a34a', marginBottom: '0.5rem', fontWeight: 600 }}>{pullMsg}</div>}
      {components.map((c) => (
        <div key={c.id} style={{ display: 'flex', gap: '0.4rem', alignItems: 'center', padding: '0.55rem 0', borderBottom: '1px solid var(--ds-border, #e5e7eb)' }}>
          <InlineItemImagePicker
            manufacturerId={manufacturerId}
            systemId={systemId}
            label={c.name}
            value={c.image_url}
            onSave={(url) => saveImage(c.id, url)}
          />
          <input defaultValue={c.name} onBlur={(e) => rename(c.id, 'name', e.target.value)}
            style={{ flex: 2, minWidth: 0, padding: '0.32rem 0.5rem', border: '1px solid var(--ds-border, #d1d5db)', borderRadius: 6, fontSize: '0.82rem' }} />
          <input defaultValue={c.sku ?? ''} placeholder="SKU" onBlur={(e) => rename(c.id, 'sku', e.target.value)}
            style={{ flex: 1, minWidth: 72, maxWidth: 110, padding: '0.32rem 0.5rem', border: '1px solid var(--ds-border, #d1d5db)', borderRadius: 6, fontSize: '0.82rem' }} />
          <button type="button" onClick={() => remove(c.id)} disabled={pending}
            style={{ fontSize: '0.74rem', color: '#b91c1c', background: 'none', border: 'none', cursor: 'pointer', whiteSpace: 'nowrap', flexShrink: 0, padding: '0 2px' }}>
            Remove
          </button>
        </div>
      ))}
      {components.length === 0 && !adding && (
        <div style={{ fontSize: '0.82rem', color: 'var(--ds-text-faint, #9ca3af)', fontStyle: 'italic', padding: '0.6rem 0' }}>No components yet.</div>
      )}

      {adding && (
        <div style={{ display: 'flex', gap: '0.4rem', marginTop: '0.6rem' }}>
          <input placeholder="Name" value={draft.name} onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
            style={{ flex: 2, padding: '0.35rem 0.6rem', border: '1.5px solid var(--ds-border, #d1d5db)', borderRadius: 6, fontSize: '0.85rem' }} />
          <input placeholder="SKU" value={draft.sku} onChange={(e) => setDraft((d) => ({ ...d, sku: e.target.value }))}
            style={{ flex: 1, padding: '0.35rem 0.6rem', border: '1.5px solid var(--ds-border, #d1d5db)', borderRadius: 6, fontSize: '0.85rem' }} />
          <button type="button" onClick={addRow} disabled={pending} style={{ padding: '0.35rem 0.7rem', borderRadius: 6, border: 'none', background: '#185D7A', color: '#fff', fontSize: '0.78rem', fontWeight: 700, cursor: 'pointer' }}>Add</button>
          <button type="button" onClick={() => setAdding(false)} style={{ padding: '0.35rem 0.7rem', borderRadius: 6, border: '1.5px solid #d1d5db', background: '#fff', fontSize: '0.78rem', fontWeight: 600, cursor: 'pointer' }}>Cancel</button>
        </div>
      )}

      {linking && (
        <div style={{ marginTop: '0.6rem' }}>
          {existing === null ? (
            <div style={{ fontSize: '0.8rem', color: 'var(--ds-text-faint, #9ca3af)' }}>Loading…</div>
          ) : existing.length === 0 ? (
            <div style={{ fontSize: '0.8rem', color: 'var(--ds-text-faint, #9ca3af)' }}>No other components in this workspace yet.</div>
          ) : (
            <select onChange={(e) => e.target.value && pickExisting(e.target.value)} defaultValue=""
              style={{ padding: '0.35rem 0.6rem', border: '1.5px solid var(--ds-border, #d1d5db)', borderRadius: 6, fontSize: '0.85rem' }}>
              <option value="" disabled>Choose a component…</option>
              {existing.map((c) => <option key={c.id} value={c.id}>{c.name}{c.sku ? ` (${c.sku})` : ''}</option>)}
            </select>
          )}
          <button type="button" onClick={() => setLinking(false)} style={{ marginLeft: '0.5rem', fontSize: '0.78rem', color: 'var(--ds-text-muted, #6b7280)', background: 'none', border: 'none', cursor: 'pointer' }}>Cancel</button>
        </div>
      )}

      {!adding && !linking && (
        <div style={{ display: 'flex', gap: '1rem', marginTop: '0.6rem' }}>
          <button type="button" onClick={() => setAdding(true)} style={{ fontSize: '0.8rem', fontWeight: 700, color: '#185D7A', background: 'none', border: 'none', cursor: 'pointer', padding: 0 }}>
            + Add new component
          </button>
          <button type="button" onClick={openLinkExisting} style={{ fontSize: '0.8rem', fontWeight: 700, color: '#185D7A', background: 'none', border: 'none', cursor: 'pointer', padding: 0 }}>
            + Reuse existing
          </button>
        </div>
      )}
      {error && <div style={{ fontSize: '0.78rem', color: '#b91c1c', marginTop: '0.4rem' }}>{error}</div>}
    </div>
  )
}
