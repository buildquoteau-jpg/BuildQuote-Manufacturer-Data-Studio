#!/usr/bin/env python3
"""
scripts/parser/run_system_identity_parser.py

The system-identity parser (design doc addendum 3 "One workflow:
System-by-system self-serve onboarding", §C3): fills in ONE already-named
system's System Card fields (description, category, profiles, colours,
components, attributes) from that system's own linked documents'
document_chunks. Sibling of run_knowledge_parser.py — same operating
conventions, same input (document_chunks, not a raw PDF or a manufacturer
hints file) — but writes System Card identity instead of knowledge_assertions.

Why this exists instead of reusing run_parser.py (the bulk catalogue
parser): run_parser.py solves a *discovery* problem ("here's an entire
catalogue, find however many products it contains") and always inserts a
fresh staged_systems row per system its own AI response names — traced the
actual insert_parser_output_plan_v1 RPC before writing this file; there is
no lookup against an existing row by id or name. It also requires a
manufacturer-specific hints file (prompts/manufacturer-hints/{slug}.md) that
most manufacturers don't have. This flow has no discovery problem — the
manufacturer already created and named the system, and confirmed which
document(s) are about it — so this script writes directly to that known
staged_system_id via UPDATE/INSERT-with-known-parent, never resolves a name
match, and needs no hints file.

Same operating conventions as run_knowledge_parser.py:
  - dry-run plan saved to .local/parser-dry-run/identity_plan_*.json BEFORE
    writing — a failed write is retried with --from-plan (no re-extraction).
  - Reports to pipeline_jobs via lib.pipeline_report.PipelineReporter,
    whether run standalone or worker-spawned (PIPELINE_JOB_ID in env).
  - --dry-run still needs Supabase read credentials — input is
    document_chunks read from the DB, not a local file; only the final
    write is skipped.

Extraction-is-default, manufacturer-edits-are-authoritative: the UPDATE to
staged_systems only fills fields that are currently null/empty. It never
overwrites a value already there, whether that value came from a prior
extraction or a manufacturer's own edit — same principle as every other
parser in this pipeline.

NOT executed or verified against real data by the session that wrote this
file — no ANTHROPIC_API_KEY, no live Supabase project, no real manufacturer
PDFs were available. Written to the same standard as run_knowledge_parser.py
and ready to run once those are available; treat a first real run as a
trial, same as any new parser stage.

Usage:
    python scripts/parser/run_system_identity_parser.py \\
        --source-document-id <uuid> \\
        --staged-system-id <uuid> \\
        --manufacturer-id <uuid> \\
        --system-name "ShieldClad 180" \\
        --dry-run

    # After reviewing the plan:
    python scripts/parser/run_system_identity_parser.py --from-plan .local/parser-dry-run/identity_plan_....json
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

import requests

REPO_ROOT = Path(__file__).parent.parent.parent
sys.path.insert(0, str(REPO_ROOT / "scripts"))
from lib.pipeline_report import PipelineReporter  # noqa: E402

PROMPT_PATH = REPO_ROOT / "prompts" / "system_identity_extraction.md"
DRY_RUN_DIR = REPO_ROOT / ".local" / "parser-dry-run"


# ── Env / Supabase REST (same shape as run_knowledge_parser.py's helpers) ──

def load_env() -> tuple[str | None, str | None, str | None]:
    try:
        from dotenv import dotenv_values
        env_file = REPO_ROOT / ".env.local"
        if env_file.exists():
            for k, v in dotenv_values(str(env_file)).items():
                if v is not None:
                    os.environ[k] = v
    except ImportError:
        pass
    return (
        os.environ.get("ANTHROPIC_API_KEY"),
        os.environ.get("NEXT_PUBLIC_SUPABASE_URL"),
        os.environ.get("SUPABASE_SERVICE_ROLE_KEY"),
    )


def sb_headers(service_key: str) -> dict:
    return {
        "apikey": service_key,
        "Authorization": f"Bearer {service_key}",
        "Content-Type": "application/json",
        "Prefer": "return=representation",
    }


def sb_get(supabase_url: str, headers: dict, table: str, params: str) -> list:
    r = requests.get(f"{supabase_url}/rest/v1/{table}?{params}", headers=headers)
    r.raise_for_status()
    return r.json()


def sb_post(supabase_url: str, headers: dict, table: str, rows: list) -> list:
    if not rows:
        return []
    r = requests.post(f"{supabase_url}/rest/v1/{table}", headers=headers, json=rows)
    if r.status_code >= 400:
        raise RuntimeError(f"POST {table} failed ({r.status_code}): {r.text[:500]}")
    return r.json()


def sb_patch(supabase_url: str, headers: dict, table: str, match: str, fields: dict) -> list:
    if not fields:
        return []
    r = requests.patch(f"{supabase_url}/rest/v1/{table}?{match}", headers=headers, json=fields)
    if r.status_code >= 400:
        raise RuntimeError(f"PATCH {table} failed ({r.status_code}): {r.text[:500]}")
    return r.json()


# ── Claude call (identical shape to run_knowledge_parser.py's call_claude) ─

# Hybrid cost-optimised default: Haiku 4.5 for structured identity/SKU/table extraction
# (~3x cheaper than Sonnet with prompt caching). Override anytime via ANTHROPIC_IDENTITY_MODEL.
DEFAULT_MODEL = os.environ.get("ANTHROPIC_IDENTITY_MODEL") or "claude-haiku-4-5"
FALLBACK_MODELS = ("claude-haiku-4-5-20251001", "claude-sonnet-4-6")

PACK_UOMS = {"pack", "box", "roll", "carton", "bag", "kit", "tub", "bucket", "bundle"}
_PACK_COUNT_RE = re.compile(
    r"\b\d+(?:\.\d+)?\s*(?:pcs?|pieces?|lengths?|boards?|clips?|screws?|fasteners?|strips?|sheets?|units?|caps?|m\b|lm\b|metres?|meters?|kg\b|g\b|l\b|ml\b)"
    r"|\b(?:pack|box|roll|carton|bag|kit|tub)\s+of\s+\d+"
    r"|\bper\s+(?:pack|box|roll|carton|bag|kit|tub)\b",
    re.IGNORECASE,
)


def _enforce_uom_rule(
    uom: str | None,
    description: str | None,
    name: str | None = None,
    supplier_pack_qty=None,
    supplier_pack_uom: str | None = None,
    pack_format: str | None = None,
) -> tuple[str | None, str | None]:
    """Enforce customer-facing UOM clarity:
    If uom is pack/box/roll/carton/etc., description MUST state how many pieces/lengths/m
    are in it (e.g. '5 lengths per pack', '250 pieces per box', '50 m per roll').
    Otherwise normalize uom to 'each' (per piece)."""
    raw_uom = (uom or "").strip()
    uom_lc = raw_uom.lower()
    desc = (description or "").strip() or None
    if uom_lc not in PACK_UOMS:
        return (raw_uom or None), desc

    combined = f"{name or ''} {desc or ''} {pack_format or ''}"
    if _PACK_COUNT_RE.search(combined):
        return raw_uom, desc

    if supplier_pack_qty:
        unit_label = (supplier_pack_uom or "pieces").strip()
        qty_str = str(int(supplier_pack_qty)) if float(supplier_pack_qty).is_integer() else str(supplier_pack_qty)
        note = f"{qty_str} {unit_label} per {uom_lc}"
        desc = f"{desc} ({note})" if desc else note
        return raw_uom, desc

    # No pack count stated anywhere — default to 'each' (per piece)
    return "each", desc


MAX_OUTPUT_TOKENS = 16384
MAX_CHUNK_CHARS = 12000
MIN_CHUNK_CHARS = 120


def split_oversized_chunks(chunks: list[dict], max_chars: int = MAX_CHUNK_CHARS) -> list[dict]:
    """Sub-split giant Docling chunks (>7,500 chars) on paragraph/line boundaries
    so Claude never hits output token limits on dense multi-page PDFs."""
    out: list[dict] = []
    for chunk in chunks:
        text = chunk.get("raw_text") or ""
        if len(text) <= max_chars:
            out.append(chunk)
            continue
        paragraphs = re.split(r"\n{2,}", text)
        buf = ""
        part_idx = 0
        for para in paragraphs:
            para = para.strip()
            if not para:
                continue
            if len(para) > max_chars:
                for line in para.splitlines():
                    if buf and len(buf) + len(line) + 1 > max_chars:
                        part_idx += 1
                        out.append({**chunk, "raw_text": buf, "_subpart": part_idx})
                        buf = line
                    else:
                        buf = f"{buf}\n{line}" if buf else line
            elif buf and len(buf) + len(para) + 2 > max_chars:
                part_idx += 1
                out.append({**chunk, "raw_text": buf, "_subpart": part_idx})
                buf = para
            else:
                buf = f"{buf}\n\n{para}" if buf else para
        if buf:
            part_idx += 1
            out.append({**chunk, "raw_text": buf, "_subpart": part_idx})
    return out


def _salvage_truncated_identity_json(raw: str) -> dict | None:
    """Recover complete items from top-level arrays/scalars if JSON output was
    truncated near max_tokens."""
    decoder = json.JSONDecoder()
    salvaged: dict = {}
    found_any = False
    for key in ("profiles", "colours", "components", "attributes"):
        m = re.search(rf'"{re.escape(key)}"\s*:\s*\[', raw)
        if not m:
            continue
        pos = m.end()
        items: list = []
        n = len(raw)
        while pos < n:
            while pos < n and raw[pos] in " \t\r\n,":
                pos += 1
            if pos >= n or raw[pos] == "]":
                break
            try:
                obj, next_pos = decoder.raw_decode(raw, pos)
                items.append(obj)
                pos = next_pos
            except json.JSONDecodeError:
                break
        if items:
            salvaged[key] = items
            found_any = True
    for scalar_key in ("description", "category", "subcategory", "deck_type", "bal_rating", "fire_rating", "acoustic_rating", "structural_grade"):
        m = re.search(rf'"{re.escape(scalar_key)}"\s*:\s*', raw)
        if not m:
            continue
        try:
            val, _ = decoder.raw_decode(raw, m.end())
            if val is not None:
                salvaged[scalar_key] = val
                found_any = True
        except json.JSONDecodeError:
            pass
    return salvaged if found_any else None


def call_claude(client, system_prompt: str, user_prompt: str, label: str, max_retries: int = 3):
    delay = 30
    last_truncated_raw: str | None = None
    # Ephemeral prompt caching gives 90% off repeated system-prompt tokens across chunks
    cached_system = [{"type": "text", "text": system_prompt, "cache_control": {"type": "ephemeral"}}]
    for attempt in range(1, max_retries + 1):
        model_id = getattr(client, "_model", DEFAULT_MODEL)
        try:
            with client.messages.stream(
                model=model_id,
                max_tokens=MAX_OUTPUT_TOKENS,
                system=cached_system,
                messages=[{"role": "user", "content": user_prompt}],
            ) as stream:
                response = stream.get_final_message()
        except Exception as e:
            err = str(e)
            if "404" in err or "not_found" in err.lower():
                next_model = next((m for m in FALLBACK_MODELS if m != model_id), None)
                if next_model:
                    print(f"    [MODEL FALLBACK] {model_id} unavailable — switching to {next_model}")
                    client._model = next_model
                    continue
            if "429" in err or "rate limit" in err.lower():
                if attempt < max_retries:
                    print(f"    [RATE LIMIT] {label} attempt {attempt} — waiting {delay}s")
                    time.sleep(delay)
                    continue
            if any(k in err.lower() for k in ("credit balance", "billing", "invalid x-api-key", "authentication_error", "401")):
                print(f"    [FATAL API ERROR] ({label}): {e}")
                raise RuntimeError(f"Anthropic API error: {e}")
            print(f"    [ERROR] API error ({label}): {e}")
            return None

        usage = getattr(response, "usage", None)
        if usage is not None:
            totals = getattr(client, "_usage_totals", None)
            if totals is None:
                totals = {"input": 0, "cache_create": 0, "cache_read": 0, "output": 0}
                client._usage_totals = totals
            totals["input"] += getattr(usage, "input_tokens", 0) or 0
            totals["cache_create"] += getattr(usage, "cache_creation_input_tokens", 0) or 0
            totals["cache_read"] += getattr(usage, "cache_read_input_tokens", 0) or 0
            totals["output"] += getattr(usage, "output_tokens", 0) or 0

        if response.stop_reason == "refusal":
            print(f"    [ERROR] {label}: model refused")
            return None

        raw = next((b.text for b in response.content if b.type == "text"), "").strip()
        raw = re.sub(r'^```(?:json)?\s*', '', raw)
        raw = re.sub(r'\s*```$', '', raw)
        try:
            return json.loads(raw)
        except json.JSONDecodeError as e:
            stop_note = f" [stop_reason={response.stop_reason}]" if response.stop_reason else ""
            print(f"    [WARN] Invalid JSON ({label}) attempt {attempt}/{max_retries}{stop_note}: {e}")
            last_truncated_raw = raw
            if response.stop_reason == "max_tokens":
                salvaged = _salvage_truncated_identity_json(raw)
                if salvaged:
                    print(f"    [SALVAGE] Recovered partial identity payload from truncated output ({label})")
                    return salvaged
            if attempt < max_retries:
                time.sleep(5)
                continue
    if last_truncated_raw:
        salvaged = _salvage_truncated_identity_json(last_truncated_raw)
        if salvaged:
            print(f"    [SALVAGE] Recovered partial identity payload after retries ({label})")
            return salvaged
    return None


# ── Extraction ───────────────────────────────────────────────────────────

def user_prompt_for_chunk(
    chunk: dict,
    system_name: str,
    manufacturer_name: str,
    document_name: str,
    sibling_products: list[str] | None = None,
) -> str:
    page = chunk.get("page_number")
    heading = chunk.get("heading") or ""
    text = chunk.get("raw_text") or ""
    sibling_line = (
        f"Other products in this brand to EXCLUDE (unless explicitly shared across all ranges): "
        f"{', '.join(sibling_products)}\n"
        if sibling_products
        else ""
    )
    return (
        f"Product you are extracting: {system_name}\n"
        f"{sibling_line}"
        f"Manufacturer: {manufacturer_name}\n"
        f"Document: {document_name}\n"
        f"Page: {page}\n"
        f"Section heading: {heading}\n\n"
        f"--- CHUNK TEXT ---\n{text}\n--- END CHUNK ---\n\n"
        f"Extract every System Card identity fact this chunk states about "
        f"{system_name} specifically, per the system prompt. "
        f"NEVER attach specs, colours, profiles, or components belonging to another product. "
        f"page_number in your output MUST be {page} for facts from this chunk. "
        f"Return JSON only."
    )


def extract_identity(
    client,
    chunks: list,
    system_name: str,
    manufacturer_name: str,
    document_name: str,
    reporter: PipelineReporter | None,
    sibling_products: list[str] | None = None,
) -> list[dict]:
    system_prompt = PROMPT_PATH.read_text(encoding="utf-8")
    results: list[dict] = []
    work_chunks = [c for c in split_oversized_chunks(chunks) if len((c.get("raw_text") or "").strip()) >= MIN_CHUNK_CHARS]
    if len(work_chunks) > len(chunks):
        print(f"  [identity-parser] Split {len(chunks)} oversized chunk(s) into {len(work_chunks)} manageable slices (<={MAX_CHUNK_CHARS} chars)")
    total = len(work_chunks)
    for i, chunk in enumerate(work_chunks, start=1):
        sub = f".{chunk['_subpart']}" if chunk.get("_subpart") else ""
        label = f"chunk {i}/{total} (p.{chunk.get('page_number')}{sub})"
        print(f"  [identity-parser] {label}")
        if reporter:
            reporter.progress({"stage": "extracting", "chunk": i, "totalChunks": total}, log_line=label)

        result = call_claude(
            client,
            system_prompt,
            user_prompt_for_chunk(chunk, system_name, manufacturer_name, document_name, sibling_products),
            label,
        )
        if result:
            results.append(result)
    totals = getattr(client, "_usage_totals", None)
    if totals:
        print(
            f"  [identity-parser] Model={getattr(client, '_model', DEFAULT_MODEL)} tokens: "
            f"in={totals['input']:,} cache_create={totals['cache_create']:,} "
            f"cache_read={totals['cache_read']:,} out={totals['output']:,}"
        )
    return results


# ── Merge across chunks ─────────────────────────────────────────────────
# A document usually states description/category once, but lists
# profiles/colours/components repeatedly across a table and surrounding
# prose — dedupe by normalized name, first occurrence wins for scalar
# fields.

def _norm(s: str | None) -> str:
    return re.sub(r'\s+', ' ', (s or '').strip().lower())


def _slugify(name: str) -> str:
    s = re.sub(r"[™®©]", "", name or "").lower()
    return re.sub(r"[^a-z0-9]+", "-", s).strip("-")


def _is_other_product(item: dict) -> bool:
    return _norm(item.get("product_scope")) == "other_product"


SCALAR_SYSTEM_FIELDS = (
    "description", "category", "subcategory", "deck_type",
    "bal_rating", "fire_rating", "acoustic_rating",
    "moisture_resistant", "structural_grade", "australian_made",
)


def merge_chunk_results(chunk_results: list[dict]) -> dict:
    scalars: dict[str, object] = {f: None for f in SCALAR_SYSTEM_FIELDS}
    profiles: dict[str, dict] = {}
    colours: dict[str, dict] = {}
    components: dict[str, dict] = {}
    attributes: dict[str, dict] = {}
    rejected_other = 0

    for r in chunk_results:
        for f in SCALAR_SYSTEM_FIELDS:
            if scalars[f] is None and r.get(f) is not None and r.get(f) != "":
                scalars[f] = r[f]
        for p in r.get("profiles") or []:
            if _is_other_product(p):
                rejected_other += 1
                continue
            key = _norm(p.get("product_code")) or _norm(p.get("profile_name"))
            if key and key not in profiles:
                profiles[key] = p
        for c in r.get("colours") or []:
            if _is_other_product(c):
                rejected_other += 1
                continue
            key = _norm(c.get("colour_name"))
            if key and key not in colours:
                colours[key] = c
        for comp in r.get("components") or []:
            if _is_other_product(comp):
                rejected_other += 1
                continue
            key = _norm(comp.get("sku")) or _norm(comp.get("name"))
            if key and key not in components:
                components[key] = comp
        for a in r.get("attributes") or []:
            if _is_other_product(a):
                rejected_other += 1
                continue
            key = _norm(a.get("label"))
            if key and key not in attributes:
                attributes[key] = a

    return {
        **scalars,
        "profiles": list(profiles.values()),
        "colours": list(colours.values()),
        "components": list(components.values()),
        "attributes": list(attributes.values()),
        "rejected_other_product": rejected_other,
    }


# ── Plan → staged_systems UPDATE + staged_system_profiles/colours/components ─

VALID_DECK_TYPES = {
    "composite", "hardwood", "fibre-cement", "tiles",
    "modified", "subfloor", "care", "outdoor",
}


def build_plan(
    merged: dict,
    manufacturer_id: str,
    staged_system_id: str,
    source_document_id: str,
    existing_system: dict,
    system_name: str = "",
    refresh_unverified: bool = False,
    protected_fields: set[str] | None = None,
) -> dict:
    # By default, only fill fields the system doesn't already have a value for.
    # With refresh_unverified=True (Clean Re-extract), allow updating unverified
    # AI-extracted scalar fields while NEVER clobbering manufacturer-verified or
    # manually-edited fields (protected_fields from field_verifications).
    protected = protected_fields or set()
    system_update = {}
    for f in SCALAR_SYSTEM_FIELDS:
        is_empty = existing_system.get(f) is None or existing_system.get(f) == ""
        can_refresh = refresh_unverified and f not in protected
        if is_empty or can_refresh:
            val = merged.get(f)
            if f == "deck_type" and isinstance(val, str):
                val = val.strip().lower().replace("_", "-")
                if val not in VALID_DECK_TYPES:
                    val = None
            if val is not None and val != "":
                system_update[f] = val
    if not existing_system.get("slug") and system_name:
        slug = _slugify(system_name)
        if slug:
            system_update["slug"] = slug

    existing_attrs = existing_system.get("custom_technical_attributes") or []
    if refresh_unverified and "custom_technical_attributes" not in protected:
        # Refresh matching attribute values from the new extraction while preserving any extra labels.
        attr_map: dict[str, dict] = {}
        attr_order: list[str] = []
        for a in existing_attrs:
            k = _norm(a.get("label"))
            if k and a.get("value"):
                attr_map[k] = {"label": a["label"], "value": a["value"]}
                attr_order.append(k)
        changed = False
        for a in merged["attributes"]:
            k = _norm(a.get("label"))
            if not k or not a.get("value"):
                continue
            if k not in attr_map:
                attr_order.append(k)
                changed = True
            elif attr_map[k].get("value") != a["value"]:
                changed = True
            attr_map[k] = {"label": a["label"], "value": a["value"]}
        if changed:
            system_update["custom_technical_attributes"] = [attr_map[k] for k in attr_order]
    else:
        existing_attr_labels = {_norm(a.get("label")) for a in existing_attrs}
        new_attrs = [
            {"label": a["label"], "value": a["value"]}
            for a in merged["attributes"]
            if a.get("label") and a.get("value") and _norm(a["label"]) not in existing_attr_labels
        ]
        if new_attrs:
            system_update["custom_technical_attributes"] = existing_attrs + new_attrs

    profiles = []
    for i, p in enumerate(merged["profiles"]):
        prof_uom, prof_pack_fmt = _enforce_uom_rule(
            p.get("uom"),
            p.get("pack_format"),
            name=p.get("profile_name"),
            supplier_pack_qty=p.get("supplier_pack_qty"),
            supplier_pack_uom=p.get("supplier_pack_uom"),
            pack_format=p.get("pack_format"),
        )
        profiles.append({
            "staged_system_id": staged_system_id,
            "profile_name": p.get("profile_name") or "Profile",
            "product_code": p.get("product_code"),
            "dimensions": p.get("dimensions"),
            "length_mm": p.get("length_mm"),
            "width_mm": p.get("width_mm"),
            "height_mm": p.get("height_mm"),
            "thickness_mm": p.get("thickness_mm"),
            "length_m": p.get("length_m"),
            "weight_kg": p.get("weight_kg"),
            "uom": prof_uom,
            "pack_format": prof_pack_fmt,
            "supplier_pack_qty": p.get("supplier_pack_qty"),
            "supplier_pack_uom": p.get("supplier_pack_uom"),
            "bal_rating": p.get("bal_rating"),
            "sort_order": i,
            "parser_notes": json.dumps({
                "page_number": p.get("page_number"),
                "quote": p.get("quote"),
                "product_scope": p.get("product_scope"),
            }),
        })
    colours = [
        {
            "staged_system_id": staged_system_id,
            "colour_name": c["colour_name"],
            "sku_suffix": c.get("sku_suffix"),
            "is_stocked": True if c.get("is_stocked") is None else bool(c.get("is_stocked")),
            "sort_order": i,
        }
        for i, c in enumerate(merged["colours"]) if c.get("colour_name")
    ]
    components = []
    for i, c in enumerate(merged["components"]):
        comp_uom, comp_desc = _enforce_uom_rule(
            c.get("uom"),
            c.get("description"),
            name=c.get("name"),
            supplier_pack_qty=c.get("supplier_pack_qty"),
            supplier_pack_uom=c.get("supplier_pack_uom"),
            pack_format=c.get("pack_format"),
        )
        components.append({
            "manufacturer_id": manufacturer_id,
            "source_document_id": source_document_id,
            "sku": c.get("sku"),
            "name": c.get("name") or "Component",
            "category": c.get("category"),
            "uom": comp_uom,
            "description": comp_desc,
            "sort_order": i,
            "extraction_confidence": 0.8,
            # role/notes attach to the staged_system_components link row,
            # created after this row's real id is known — see insert_plan.
            "_role": c.get("role") or "accessory",
        })

    return {
        "kind": "system_identity_parser_plan_v1",
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "manufacturer_id": manufacturer_id,
        "staged_system_id": staged_system_id,
        "source_document_id": source_document_id,
        "system_name": system_name,
        "system_update": system_update,
        "profiles": profiles,
        "colours": colours,
        "components": components,
    }


def _dedupe_key(value: str | None) -> str:
    """Aggressive normalization for cross-PDF dedupe (strips ™, ®, punctuation, normalizes & -> and)."""
    if not value:
        return ""
    s = re.sub(r"[™®©]", "", str(value)).lower()
    s = s.replace("&", " and ")
    s = re.sub(r"[^a-z0-9]+", " ", s).strip()
    return s


# Generic workshop/power tools and PPE that are NOT purchasable manufacturer accessories
_GENERIC_WORKSHOP_TOOLS = {
    "jigsaw", "vacuum", "vacuum cleaner", "shop vac", "router", "cordless drill",
    "drill", "power drill", "mitre saw", "miter saw", "drop saw", "circular saw",
    "table saw", "hand saw", "handsaw", "saw", "impact driver", "driver",
    "screwdriver", "tape measure", "measuring tape", "spirit level", "level",
    "chalk line", "string line", "pencil", "carpenter pencil", "square",
    "combination square", "speed square", "rubber mallet", "mallet", "hammer",
    "safety glasses", "eye protection", "goggles", "dust mask", "respirator",
    "p2 mask", "p2 respirator", "hearing protection", "ear muffs", "earmuffs",
    "ear plugs", "gloves", "work gloves", "ppe", "broom", "stiff broom",
    "bucket", "hose", "garden hose", "pressure washer", "brush", "soft brush",
    "roller", "paint brush", "paintbrush", "rags", "cloth", "clamps", "clamp",
    "spacer", "spacers", "extension cord", "ladder", "sawhorse", "sawhorses",
}

_PROSE_UMBRELLA_WORDS = {
    "system", "fastener", "fasteners", "hidden", "clip", "clips", "screw",
    "screws", "plug", "plugs", "colour", "color", "matched", "decking",
    "stainless", "steel", "fixing", "fixings", "and", "or", "with", "the",
    "equivalent", "bit", "cutting", "slot", "groove", "6mm",
}


def _is_generic_workshop_tool(name: str | None, sku: str | None) -> bool:
    """Reject generic workshop/power tools & PPE (unless an explicit SKU is present)."""
    if (sku or "").strip():
        return False
    key = _dedupe_key(name)
    if not key:
        return True
    return key in _GENERIC_WORKSHOP_TOOLS


def _is_vague_component_duplicate(
    name: str | None,
    sku: str | None,
    sku_comp_token_sets: list[set[str]],
    system_name: str = "",
) -> bool:
    """When SKU'd components already exist, drop blank-SKU vague prose mentions
    like 'CONCEALoc clips', 'Cortex plugs', 'Cortex screws', 'Colour-matched plugs',
    or '<System Name> fasteners' whose tokens are all generic umbrella words or
    already covered by a SKU'd item.
    NEVER drops any item that has its own SKU, and preserves brand-proprietary
    specialty tools (e.g. 'Cortex Setting Tool', 'CONCEALoc Groove Cutting Router Bit')."""
    if (sku or "").strip() or not sku_comp_token_sets:
        return False
    key = _dedupe_key(name)
    if not key:
        return True
    tokens = set(key.split())
    # Drop verbose prose variants like "... or equivalent 6mm slot cutting bit"
    if "equivalent" in tokens:
        return True
    # Preserve named brand-proprietary tools (setting tool, router bit, drill bit, jig, etc.)
    if tokens & {"tool", "jig", "gauge", "applicator"}:
        return False
    if "router" in tokens and "bit" in tokens:
        return False
    sys_tokens = set(_dedupe_key(system_name).split()) if system_name else set()
    umbrella = _PROSE_UMBRELLA_WORDS | sys_tokens
    # If every word in the name is a generic umbrella/fastener/system-name word, drop it
    if tokens <= umbrella:
        return True
    # If every non-umbrella brand word appears inside an existing SKU'd component
    # and the rest are generic fastener words (e.g. "concealoc clips", "cortex plugs",
    # "concealoc hidden fastener system", "cortex stainless steel screw"), drop it.
    non_generic = tokens - umbrella
    if non_generic and any(non_generic <= sku_tokens for sku_tokens in sku_comp_token_sets):
        return True
    return False


def insert_plan(supabase_url: str, headers: dict, plan: dict) -> dict:
    staged_system_id = plan["staged_system_id"]
    match = f"id=eq.{staged_system_id}"

    if plan["system_update"]:
        sb_patch(supabase_url, headers, "staged_systems", match, plan["system_update"])

    # Fetch existing rows on this system so uploading multiple overlapping PDFs
    # (e.g. install guide + sealing guide + best practice guide) never creates
    # duplicate profiles, colours, or components.
    existing_profiles = sb_get(
        supabase_url, headers, "staged_system_profiles",
        f"staged_system_id=eq.{staged_system_id}&select=profile_name,product_code",
    )
    seen_prof_names = {_dedupe_key(r.get("profile_name")) for r in existing_profiles if r.get("profile_name")}
    seen_prof_codes = {_dedupe_key(r.get("product_code")) for r in existing_profiles if r.get("product_code")}

    has_real_profiles = any(
        r.get("product_code") for r in existing_profiles
    ) or any(
        p.get("product_code") or p.get("length_mm") or p.get("width_mm") or p.get("dimensions")
        for p in plan["profiles"]
    )

    new_profiles = []
    for p in plan["profiles"]:
        p_name = _dedupe_key(p.get("profile_name"))
        p_code = _dedupe_key(p.get("product_code"))
        has_dims = any(p.get(k) for k in ("length_mm", "width_mm", "height_mm", "thickness_mm", "dimensions"))
        if has_real_profiles and not p_code and not has_dims:
            continue
        if (p_code and p_code in seen_prof_codes) or (p_name and p_name in seen_prof_names):
            continue
        if p_code:
            seen_prof_codes.add(p_code)
        if p_name:
            seen_prof_names.add(p_name)
        new_profiles.append(p)
    if new_profiles:
        sb_post(supabase_url, headers, "staged_system_profiles", new_profiles)

    existing_colours = sb_get(
        supabase_url, headers, "staged_system_colours",
        f"staged_system_id=eq.{staged_system_id}&select=colour_name",
    )
    seen_colours = {_dedupe_key(r.get("colour_name")) for r in existing_colours if r.get("colour_name")}
    new_colours = []
    for c in plan["colours"]:
        c_key = _dedupe_key(c.get("colour_name"))
        if not c_key:
            continue
        # Avoid duplicating e.g. "Vintage Collection Weathered Teak" when "Weathered Teak" already exists
        if any(c_key == ex or c_key.endswith(" " + ex) or ex.endswith(" " + c_key) for ex in seen_colours):
            continue
        seen_colours.add(c_key)
        c_row = dict(c)
        if c_row.get("is_stocked") is None:
            c_row["is_stocked"] = True
        new_colours.append(c_row)
    if new_colours:
        sb_post(supabase_url, headers, "staged_system_colours", new_colours)

    existing_comp_links = sb_get(
        supabase_url, headers, "staged_system_components",
        f"staged_system_id=eq.{staged_system_id}&select=staged_components(id,name,sku)",
    )
    seen_comp_names: dict[str, dict] = {}
    seen_comp_skus: set[str] = set()
    for link in existing_comp_links:
        sc = link.get("staged_components")
        if isinstance(sc, dict):
            if sc.get("name"):
                seen_comp_names[_dedupe_key(sc["name"])] = sc
            if sc.get("sku"):
                seen_comp_skus.add(_dedupe_key(sc["sku"]))

    sku_comp_token_sets: list[set[str]] = []
    for sc in seen_comp_names.values():
        if sc.get("sku") and sc.get("name"):
            sku_comp_token_sets.append(set(_dedupe_key(sc["name"]).split()))
    for comp in plan["components"]:
        if comp.get("sku") and comp.get("name"):
            sku_comp_token_sets.append(set(_dedupe_key(comp["name"]).split()))

    # Process SKU'd components first so blank-SKU prose duplicates get filtered against them
    ordered_components = sorted(
        plan["components"],
        key=lambda x: (0 if (x.get("sku") or "").strip() else 1, x.get("sort_order", 0)),
    )

    components_inserted = 0
    plan_sys_name = plan.get("system_name") or ""
    for comp in ordered_components:
        comp_copy = dict(comp)
        role = comp_copy.pop("_role")
        if _is_generic_workshop_tool(comp_copy.get("name"), comp_copy.get("sku")):
            continue
        if _is_vague_component_duplicate(comp_copy.get("name"), comp_copy.get("sku"), sku_comp_token_sets, plan_sys_name):
            continue
        c_name = _dedupe_key(comp_copy.get("name"))
        c_sku = _dedupe_key(comp_copy.get("sku"))
        if c_sku and c_sku in seen_comp_skus:
            continue
        if c_name and c_name in seen_comp_names:
            existing_sc = seen_comp_names[c_name]
            # Backfill missing SKU onto existing component instead of skipping it
            if c_sku and not existing_sc.get("sku") and existing_sc.get("id"):
                try:
                    sb_patch(supabase_url, headers, "staged_components", f"id=eq.{existing_sc['id']}", {"sku": comp_copy["sku"]})
                    existing_sc["sku"] = comp_copy["sku"]
                    seen_comp_skus.add(c_sku)
                except Exception:
                    pass
            continue
        # Also skip duplicate router bit phrasing ("... or equivalent 6mm slot cutting bit")
        if not c_sku and "equivalent" in c_name and any(
            ex_name and c_name.startswith(ex_name) for ex_name in seen_comp_names
        ):
            continue
        if c_sku:
            seen_comp_skus.add(c_sku)
        if c_name:
            seen_comp_names[c_name] = comp_copy
        rows = sb_post(supabase_url, headers, "staged_components", [comp_copy])
        if not rows:
            continue
        component_id = rows[0]["id"]
        components_inserted += 1
        sb_post(supabase_url, headers, "staged_system_components", [{
            "staged_system_id": staged_system_id,
            "staged_component_id": component_id,
            "role": role,
            "sort_order": comp_copy["sort_order"],
            "extraction_confidence": comp_copy["extraction_confidence"],
        }])

    return {
        "systemUpdated": bool(plan["system_update"]),
        "profilesInserted": len(new_profiles),
        "profilesSkippedDupes": len(plan["profiles"]) - len(new_profiles),
        "coloursInserted": len(new_colours),
        "componentsInserted": components_inserted,
        "componentsSkippedDupes": len(plan["components"]) - components_inserted,
    }


# ── Main ─────────────────────────────────────────────────────────────────

def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--source-document-id")
    parser.add_argument("--staged-system-id")
    parser.add_argument("--manufacturer-id")
    parser.add_argument("--manufacturer-name", default="")
    parser.add_argument("--system-name", default="")
    parser.add_argument("--model", default=DEFAULT_MODEL)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument(
        "--refresh-unverified",
        action="store_true",
        help="Update unverified scalar/attribute fields on staged_systems while preserving approved/edited field_verifications",
    )
    parser.add_argument("--from-plan", default=None, help="Skip extraction: write a previously saved plan JSON")
    args = parser.parse_args()

    anthropic_key, supabase_url, service_key = load_env()

    if args.from_plan:
        plan_file = Path(args.from_plan)
        if not plan_file.exists():
            sys.exit(f"[ERROR] Plan file not found: {plan_file}")
        plan = json.loads(plan_file.read_text(encoding="utf-8"))
        if not supabase_url or not service_key:
            sys.exit("[ERROR] NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY required to write")
        headers = sb_headers(service_key)
        try:
            result = insert_plan(supabase_url, headers, plan)
        except Exception as e:
            sys.exit(f"[ERROR] Write failed — plan preserved at {plan_file}: {e}")
        print(f"[identity-parser] Wrote from saved plan: {result}")
        return

    if not args.source_document_id or not args.staged_system_id or not args.manufacturer_id or not args.system_name:
        sys.exit("[ERROR] --source-document-id, --staged-system-id, --manufacturer-id and --system-name are required (unless --from-plan)")

    if not anthropic_key:
        sys.exit("[ERROR] ANTHROPIC_API_KEY required")
    # Same as run_knowledge_parser.py: --dry-run still needs Supabase read
    # credentials — input is document_chunks and the current staged_systems
    # row (to avoid clobbering existing values), both read live. Only the
    # final write is skipped.
    if not supabase_url or not service_key:
        sys.exit("[ERROR] NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY required — this script reads document_chunks and staged_systems from Supabase even in --dry-run")

    reporter = PipelineReporter.start(
        "system_identity_parser",
        payload={"source_document_id": args.source_document_id, "staged_system_id": args.staged_system_id},
        manufacturer_id=args.manufacturer_id,
    )

    try:
        import anthropic
        client = anthropic.Anthropic(api_key=anthropic_key)
        client._model = args.model

        headers = sb_headers(service_key)

        doc_rows = sb_get(supabase_url, headers, "source_documents", f"id=eq.{args.source_document_id}&select=document_name")
        document_name = doc_rows[0]["document_name"] if doc_rows else "(unknown document)"

        system_rows = sb_get(
            supabase_url, headers, "staged_systems",
            f"id=eq.{args.staged_system_id}&select=name,slug,description,category,subcategory,deck_type,bal_rating,fire_rating,acoustic_rating,moisture_resistant,structural_grade,australian_made,custom_technical_attributes",
        )
        if not system_rows:
            msg = f"staged_systems row {args.staged_system_id} not found"
            reporter.fail(msg)
            sys.exit(f"[ERROR] {msg}")
        existing_system = system_rows[0]
        system_name = args.system_name or existing_system.get("name") or ""

        # Fetch sibling products under this manufacturer so Claude strictly isolates
        # facts belonging to this product vs other ranges in shared brochures.
        brand_systems = sb_get(
            supabase_url, headers, "staged_systems",
            f"manufacturer_id=eq.{args.manufacturer_id}&select=id,name",
        )
        sibling_products = [
            s["name"] for s in brand_systems
            if s.get("id") != args.staged_system_id and s.get("name")
        ]

        chunks = sb_get(
            supabase_url, headers, "document_chunks",
            f"source_document_id=eq.{args.source_document_id}&select=id,page_number,heading,raw_text&order=chunk_index",
        )
        if not chunks:
            msg = "No document_chunks found for this source document — has docling run for it yet?"
            reporter.fail(msg)
            sys.exit(f"[ERROR] {msg}")

        print(f"[identity-parser] {document_name}: {len(chunks)} chunks for '{system_name}' (excluding {len(sibling_products)} sibling products)")
        chunk_results = extract_identity(
            client, chunks, system_name, args.manufacturer_name, document_name, reporter,
            sibling_products=sibling_products,
        )
        merged = merge_chunk_results(chunk_results)
        print(
            f"[identity-parser] Merged: description={'yes' if merged['description'] else 'no'}, "
            f"{len(merged['profiles'])} profiles, {len(merged['colours'])} colours, "
            f"{len(merged['components'])} components, {len(merged['attributes'])} attributes, "
            f"rejected_other_product={merged.get('rejected_other_product', 0)}"
        )

        protected_fields: set[str] = set()
        if args.refresh_unverified:
            predicate_to_field = {
                "bq:name": "name",
                "bq:category": "category",
                "bq:subcategory": "subcategory",
                "bq:description": "description",
                "bq:productCode": "product_code",
                "bq:websiteUrl": "website_url",
                "bq:balRating": "bal_rating",
                "bq:fireRating": "fire_rating",
                "bq:acousticRating": "acoustic_rating",
                "bq:structuralGrade": "structural_grade",
                "bq:moistureResistant": "moisture_resistant",
                "bq:countryOfOrigin": "australian_made",
            }
            try:
                fv_rows = sb_get(
                    supabase_url, headers, "field_verifications",
                    f"entity_type=in.(staged_system,system)&entity_id=eq.{args.staged_system_id}&status=in.(approved,edited)&select=field_name",
                )
                protected_fields = {r["field_name"] for r in fv_rows if r.get("field_name")}
                try:
                    ka_rows = sb_get(
                        supabase_url, headers, "knowledge_assertions",
                        f"staged_system_id=eq.{args.staged_system_id}&epistemic_status=in.(manufacturer_verified,manufacturer_corrected)&select=predicate",
                    )
                    for ka in ka_rows:
                        mapped = predicate_to_field.get(ka.get("predicate") or "")
                        if mapped:
                            protected_fields.add(mapped)
                except Exception:
                    pass
                print(f"[identity-parser] refresh-unverified mode: protecting {len(protected_fields)} verified/edited field(s): {sorted(protected_fields)}")
            except Exception as e:
                print(f"[identity-parser] warning: could not read field_verifications ({e}); falling back to fill-empty-only")
                args.refresh_unverified = False

        plan = build_plan(
            merged,
            args.manufacturer_id,
            args.staged_system_id,
            args.source_document_id,
            existing_system,
            system_name,
            refresh_unverified=args.refresh_unverified,
            protected_fields=protected_fields,
        )

        DRY_RUN_DIR.mkdir(parents=True, exist_ok=True)
        ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        plan_path = DRY_RUN_DIR / f"identity_plan_{ts}.json"
        plan_path.write_text(json.dumps(plan, indent=2), encoding="utf-8")
        print(f"[identity-parser] Plan saved to {plan_path}")

        if args.dry_run:
            print(f"\n[identity-parser] Dry run — no Supabase writes. Write later with:\n  --from-plan \"{plan_path}\"")
            reporter.done({"dryRun": True, "planPath": str(plan_path)})
            return

        try:
            result = insert_plan(supabase_url, headers, plan)
        except Exception as e:
            msg = f"Write failed — plan preserved at {plan_path}. Retry without re-extracting: --from-plan \"{plan_path}\". Error: {e}"
            reporter.fail(msg)
            sys.exit(f"[ERROR] {msg}")

        print(f"[identity-parser] {result}")
        reporter.done({**result, "planPath": str(plan_path)})

    except Exception as e:
        reporter.fail(str(e))
        raise


if __name__ == "__main__":
    main()
