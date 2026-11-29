# ThirdEye AI — System Architecture

**Version:** Post-Hardening (Phases A–E + Product Hardening)  
**Last updated:** 2026-11-28  
**Status:** Accurate as of commit `5799aae`

---

## Table of Contents

1. [System Overview & Tech Stack](#1-system-overview--tech-stack)
2. [Feature Breakdown](#2-feature-breakdown)
3. [Database Schema & Data Model](#3-database-schema--data-model)
4. [API & Route Catalogue](#4-api--route-catalogue)
5. [RBAC & Security Model](#5-rbac--security-model)
6. [What is Explicitly Deferred](#6-what-is-explicitly-deferred)
7. [Known Limitations & Coverage Gaps](#7-known-limitations--coverage-gaps)
8. [Appendix A — Directory Inventory](#appendix-a--directory-inventory)

---

## 1. System Overview & Tech Stack

### Purpose

ThirdEye AI is a multi-tenant B2B SaaS platform for AML / KYC / Enhanced Due Diligence (EDD) investigations. Each customer is a separate **organisation** (tenant). Analysts, compliance managers, and decision-makers work together within an org to screen counterparties, document evidence, escalate concerns, record formal decisions, conduct periodic reviews, and produce PDF reports — all with full audit trails.

### Tech Stack

| Layer | Technology | Version |
|---|---|---|
| Framework | Next.js App Router | 16.4.5 |
| UI | React | 19.3.0 |
| Styling | Tailwind CSS | 4 |
| Database | Supabase PostgreSQL | Hosted (`kbhlnzxhjzhmwprxgbcn`) |
| Auth | Supabase Auth | — |
| Table grid | TanStack Table | v9 (`LegacyColumnDef` pattern) |
| Validation | Zod | — |
| PDF generation | @react-pdf/renderer | — |
| AI provider | Ollama (primary) → OpenRouter (fallback) | llama3 / meta-llama/llama-3.2-3b-instruct |
| Deployment | Vercel | — |
| Rate limiting | In-memory sliding window | (pre-production; Upstash Redis planned) |

### Deployment Targets

- **Frontend + API routes:** Vercel (serverless functions, Node.js runtime)
- **Database:** Supabase Cloud (PostgreSQL 15 with RLS, pgcrypto, vector, pg_trgm)
- **Storage:** Supabase Storage — `documents` bucket (private), `reports` bucket (private)
- **Scheduled cron:** Vercel Cron or external scheduler; two cron routes gated by `CRON_SECRET`

---

## 2. Feature Breakdown

### 2.1 Core Screening (Phase A + Product Hardening)

**What it does:** Runs four independent screening checks against a counterparty entity — Sanctions, PEP, Adverse Media, and UK Companies House registry — and aggregates the results into a risk score.

**Providers:**
| Type | Source | Notes |
|---|---|---|
| `sanctions` | OFAC SDN + EU + UN + OpenSanctions `/match/default` | Fuzzy name matching, threshold-filtered |
| `pep` | OpenSanctions `/match/default` | Politically exposed persons |
| `adverse_media` | GDELT + NewsAPI | Free-tier feeds; AI classifies article relevance |
| `registry` | UK Companies House API | Active PSCs + officers; non-UK returns no-data |

**Screening Hit Review Workflow (Hardening B):**

Each hit on `screening_hits` has a formal `disposition` field:

| Disposition | Meaning | Maps `is_confirmed` to |
|---|---|---|
| `unreviewed` | No analyst action taken | `null` |
| `confirmed` | Hit is a genuine match | `true` |
| `false_positive` | Hit is not the subject | `false` |
| `needs_review` | Escalation / further research required | `null` |
| `unable_to_determine` | Insufficient evidence | `null` |
| `not_applicable` | Outside risk scope | `null` |

The `review_rationale` column stores a free-text justification (min 20 chars, enforced by DB `CHECK`). The Review Hit Dialog is gated by `screening:review` permission. PATCH `/api/screening/hits/[id]` applies the disposition and writes a `screening.hit_reviewed` timeline event plus audit entry.

**Durable State Machine (Hardening D):**

| Feature | Implementation |
|---|---|
| Retry counting | `screening_results.retry_count` incremented on each re-run; prior hits deleted before retry |
| Freshness indicator | `screening_results.last_updated_at` stamped after every provider interaction; UI shows "Updated X ago" |
| Timeout recovery cron | `GET /api/cron/recover-screening` — CRON_SECRET-gated; finds `status='running' AND started_at < now()-10min`, marks them `failed` with `error_message='Timeout (server restart)'`, writes audit |
| Failed state UI | Red block with Retry Check button in ScreeningResults component |

**Key components & routes:**
- `src/lib/screening/orchestrator.ts` — per-provider try/catch, stamps `last_updated_at`
- `src/lib/screening/registry.ts` — emits `data.ownership_status: 'available' | 'unavailable'`
- `src/components/investigation/screening-results.tsx` — ScreeningResults, ReviewHitDialog, freshness indicator
- `POST /api/screening` — 202 fire-and-forget; increments retry on re-run
- `PATCH /api/screening/hits/[id]` — disposition workflow
- `GET /api/screening/[investigationId]/status` — polling endpoint
- `GET /api/cron/recover-screening` — dead-letter recovery

---

### 2.2 Onboarding & Decisions (Phase B)

**What it does:** Models a counterparty onboarding lifecycle — from initial application through to a formal Approve / Reject / Refer decision.

**Entity counterparty types (`entities.counterparty_type`):**
`merchant` | `partner` | `psp` | `vendor` | `respondent_institution` | `other`

**Application states:** `draft` → `submitted` → `under_review` → `decided`

**Decision types:** `approve` | `reject` | `refer`

The `decisions` table requires a `source_id` FK (enforced at the API layer — Zod + org-scoped source verification before INSERT). A decision without an evidential source cannot be recorded.

**Key components & routes:**
- `src/components/investigation/application-tab.tsx`
- `GET/POST /api/applications`
- `GET/PATCH /api/applications/[id]`
- `GET/POST /api/applications/[id]/decisions`

---

### 2.3 Provenance & Evidence (Hardening C)

**What it does:** Every consequential record — decisions, EDD assessments, escalations, reviews — must cite a named, traceable source. The `sources` table is the evidence ledger.

**`sources` table fields:**
| Column | Type | Description |
|---|---|---|
| `source_type` | `text CHECK(...)` | `registry`, `sanctions`, `pep`, `media`, `llm`, `manual` |
| `source_name` | `text` | Human-readable name |
| `source_url` | `text` | Optional URL |
| `authority_tier` | `text CHECK(...)` | `tier_1` (primary regulator), `tier_2` (established secondary), `tier_3` (other) |
| `retrieved_at` | `timestamptz` | When the evidence was accessed |
| `content_hash` | `text` | For deduplication |

**Enforcement:**
- `decisions.source_id` — required UUID; API validates the source belongs to the caller's org before INSERT
- `edd_assessments.source_id` — required when `status='completed'` (Zod `.refine()`)
- `escalations.source_id` — FK (nullable but encouraged by UI)
- `reviews.source_id` — FK (nullable)

**Key components & routes:**
- `src/components/sources/source-picker.tsx` — reusable dropdown + inline AddSourceDialog
- `GET/POST /api/sources` — list + create; writes `source.created` audit entry
- `src/lib/validation/schemas.ts` — `createSourceSchema`, `SOURCE_TYPES`, `AUTHORITY_TIERS`

---

### 2.4 Escalations (Phase C)

**What it does:** Any analyst (or above) can escalate an investigation to a compliance manager. Compliance managers can resolve escalations with resolution notes. This introduced the `compliance_manager` role.

**Escalation states:** `open` | `resolved`

The `reason` field has a minimum 20-char DB-level `CHECK` constraint, ensuring meaningful escalations.

**Key components & routes:**
- `src/components/investigation/create-escalation-dialog.tsx`
- `src/app/(dashboard)/escalations/page.tsx` — Compliance Manager inbox
- `GET/POST /api/escalations`
- `GET/PATCH /api/escalations/[id]`
- `GET/POST /api/investigations/[id]/escalations`

---

### 2.5 Enhanced Due Diligence — EDD (Phase D)

**What it does:** One EDD assessment per investigation. Analysts fill in a 5-factor risk checklist (`risk_factors` JSONB), attach documents, link a source, and mark the assessment complete. Completion requires a `source_id`.

**EDD states:** `draft` | `completed`

**Key components & routes:**
- `src/components/investigation/edd-tab.tsx` — dynamic risk factor checklist + document link
- `GET/PATCH /api/investigations/[id]/edd`
- `GET/PATCH /api/edd/[id]`

---

### 2.6 Periodic Reviews (Phase E)

**What it does:** Periodic compliance reviews are scheduled on investigations. A cron job marks overdue reviews automatically. Analysts and compliance managers can mark reviews complete.

**Review states:** `pending` | `in_progress` | `completed` | `overdue`

**Key components & routes:**
- `src/components/investigation/schedule-review-dialog.tsx`
- `src/app/(dashboard)/reviews/page.tsx` — reviews list
- `GET/POST /api/reviews`
- `GET/PATCH /api/reviews/[id]`
- `GET/POST /api/investigations/[id]/reviews`
- `GET /api/cron/check-reviews` — CRON_SECRET-gated; marks pending/in_progress reviews past `due_date` as `overdue`

---

### 2.7 Data Transparency & Disclaimers (Hardening E)

**What it does:** Surfaces explicit, non-dismissible warnings wherever data coverage gaps may mislead an analyst.

| Gap | Surface | Implementation |
|---|---|---|
| UK Companies House ownership unavailable | ScreeningResults card + Overview tab banner | `screening_hits.data.ownership_status === 'unavailable'`; `RegistryHitCard` amber block; `InvestigationWorkspace` UBO coverage banner |
| AI analysis data-source caveat | AI Analysis card footer + PDF report + HTML preview | Disclaimer text appended to all three render paths |

The `registry.ts` provider flags `ownership_status='unavailable'` when the Companies House response has zero active PSCs **and** zero active officers.

---

### 2.8 AI Analysis, Reports & Dashboard

**AI analysis:** `POST /api/investigations/[id]/ai-analysis` — rate-limited (5/min); tries Ollama first, falls back to OpenRouter; returns 503 with `code: 'AI_UNAVAILABLE'` on total failure (never invents a completion).

**Reports:** Four templates (`standard_dd`, `enhanced_dd`, `sanctions_alert`, `periodic_review`). PDF via `@react-pdf/renderer`. HTML preview rendered server-side. Both include the data-source disclaimer.

**Key routes:**
- `GET/POST /api/investigations/[id]/ai-analysis`
- `GET/POST /api/reports`
- `GET/PATCH/DELETE /api/reports/[id]`
- `POST /api/reports/[id]/generate`
- `GET /api/reports/[id]/download` (signed URL)
- `GET /api/reports/[id]/preview`
- `GET /api/analytics/dashboard`
- `GET /api/portfolio-monitoring`

---

### 2.9 Supporting Features

| Feature | Key Route(s) / Component(s) |
|---|---|
| Ownership graph | `GET /api/investigations/[id]/graph`; `OwnershipGraph` (D3 / force-directed) |
| Timeline | `GET /api/investigations/[id]/timeline` |
| Analyst notes | `GET/POST /api/investigations/[id]/notes` |
| Documents | `GET/POST /api/investigations/[id]/documents`, `DELETE /api/investigations/[id]/documents/[docId]` |
| Risk override | `PATCH /api/investigations/[id]/risk-override` |
| Notifications | `GET /api/notifications` (pull-based polling) |
| Alerts | `GET /api/alerts` |
| Health checks | `GET /api/health`, `GET /api/health/ready` |
| Entities | `GET/POST /api/entities`, `GET/PATCH /api/entities/[id]` |

---

## 3. Database Schema & Data Model

### 3.1 All Tables (20 total)

| # | Table | Added in | Purpose |
|---|---|---|---|
| 1 | `organisations` | 00001 | Tenant root; all other rows reference this via `org_id` |
| 2 | `users` | 00001 | Extends `auth.users`; holds role, org assignment, active flag |
| 3 | `entities` | 00001 | Counterparty subjects (individual, company, trust, etc.); `counterparty_type` added in 00008 |
| 4 | `investigations` | 00001 | Primary work unit; anchors all other records; `parent_investigation_id` added in 00006; risk override fields in 00007 |
| 5 | `screening_results` | 00001 | One row per screening type per investigation; `retry_count` + `last_updated_at` added in 00015 |
| 6 | `screening_hits` | 00001 | Individual name matches; `disposition` + `review_rationale` added in 00013 |
| 7 | `documents` | 00001 | References to Supabase Storage files in `documents` bucket |
| 8 | `reports` | 00001 | Generated report metadata; file in `reports` bucket |
| 9 | `timeline_events` | 00001 | Immutable event log per investigation (created by API mutations) |
| 10 | `analyst_notes` | 00001 | Free-text notes; pinnable |
| 11 | `api_keys` | 00001 | Schema-ready; no routes or UI yet (ADR 0008 D4) |
| 12 | `audit_log` | 00001 | Append-only org-scoped record of every mutating action |
| 13 | `risk_scoring_rules` | 00001 | Schema-ready per-org weight overrides; app uses hardcoded weights (ADR 0008 D4) |
| 14 | `ownership_links` | 00001 | Directed graph edges for ownership / control relationships |
| 15 | `sources` | 00008 | Evidence provenance ledger; `authority_tier` added in 00014 |
| 16 | `applications` | 00008 | Counterparty onboarding applications |
| 17 | `decisions` | 00008 | Approve / Reject / Refer records; references `sources` for provenance |
| 18 | `escalations` | 00010 | Compliance escalations; references `sources`; introduced `compliance_manager` role |
| 19 | `edd_assessments` | 00011 | One-per-investigation EDD; references `sources` |
| 20 | `reviews` | 00012 | Periodic compliance reviews; references `sources` |

### 3.2 Row Level Security Strategy

All tables (except `audit_log`, `api_keys`, and `risk_scoring_rules`) have RLS enabled. Policies use the `SECURITY DEFINER` function `get_org_id_for_user(auth.uid())`, which looks up `users.org_id` for the caller. Every SELECT / INSERT / UPDATE / DELETE policy checks `org_id = get_org_id_for_user(auth.uid())`, ensuring complete tenant isolation.

The admin client (`SUPABASE_SERVICE_ROLE_KEY`) bypasses RLS and is used only in server-side route handlers — never imported into client components.

### 3.3 Key Column Details

**`screening_hits` (after hardening):**
```
disposition         text NOT NULL DEFAULT 'unreviewed'
                    CHECK(disposition IN ('unreviewed','confirmed','false_positive',
                          'needs_review','unable_to_determine','not_applicable'))
review_rationale    text CHECK(review_rationale IS NULL OR char_length(review_rationale) >= 20)
is_confirmed        boolean  -- set by PATCH /api/screening/hits/[id] based on disposition
reviewed_by         uuid REFERENCES users
reviewed_at         timestamptz
```

**`screening_results` (after hardening):**
```
retry_count         integer NOT NULL DEFAULT 0 CHECK(retry_count >= 0)
last_updated_at     timestamptz NOT NULL DEFAULT now()
```

**`sources` (after hardening):**
```
source_type         text CHECK(source_type IN ('registry','sanctions','pep','media','llm','manual'))
authority_tier      text NOT NULL DEFAULT 'tier_3'
                    CHECK(authority_tier IN ('tier_1','tier_2','tier_3'))
```

### 3.4 Risk Scoring (Hardcoded Weights)

```
sanctions:     0.40
pep:           0.25
adverse_media: 0.20
registry:      0.15
```

Per-org rule overrides exist in `risk_scoring_rules` but are not consumed (ADR 0008 D4).

### 3.5 Migrations (15 total)

| # | File | Phase | Key changes |
|---|---|---|---|
| 00001 | `initial_schema.sql` | A | 14 core tables; custom types; indexes |
| 00002 | `rls_policies.sql` | A | RLS on all core tables |
| 00003 | `functions.sql` | A | `get_org_id_for_user()`, `update_updated_at()` |
| 00004 | `fix_trigger.sql` | A | Trigger patch |
| 00005 | `screening_results_unique.sql` | A | Unique constraint on (investigation_id, type) |
| 00006 | `parent_investigation.sql` | A | `investigations.parent_investigation_id` FK |
| 00007 | `risk_override.sql` | A | Risk override columns on `investigations` |
| 00008 | `phase_b_core.sql` | B | `sources`, `applications`, `decisions`; `entities.counterparty_type` |
| 00009 | `phase_a_schema_catchup.sql` | A′ | Schema catchup items from reconciliation |
| 00010 | `phase_c_escalations.sql` | C | `escalations`; `compliance_manager` enum value |
| 00011 | `phase_d_edd_assessments.sql` | D | `edd_assessments` |
| 00012 | `phase_e_reviews.sql` | E | `reviews` |
| 00013 | `screening_hit_disposition.sql` | Hardening B | `disposition`, `review_rationale` on `screening_hits` |
| 00014 | `sources_authority_tier.sql` | Hardening C | `authority_tier` on `sources` |
| 00015 | `screening_reliability.sql` | Hardening D | `retry_count`, `last_updated_at` on `screening_results` |

---

## 4. API & Route Catalogue

39 `route.ts` files across 14 domains.

### Investigations

| Method | Route | Permission | Description |
|---|---|---|---|
| GET | `/api/investigations` | `investigations:read` | List org investigations (paginated, filtered) |
| POST | `/api/investigations` | `investigations:create` | Create investigation + entity |
| GET | `/api/investigations/[id]` | `investigations:read` | Full investigation workspace data |
| PATCH | `/api/investigations/[id]` | `investigations:update` | Update status, assignment, summary |
| DELETE | `/api/investigations/[id]` | `investigations:delete` | Delete investigation |
| PATCH | `/api/investigations/[id]/risk-override` | `investigations:update` | Manual risk score override |
| GET | `/api/investigations/[id]/timeline` | `investigations:read` | Ordered timeline events |
| GET | `/api/investigations/[id]/graph` | `investigations:read` | Ownership graph nodes + edges |

### Screening

| Method | Route | Permission | Description |
|---|---|---|---|
| POST | `/api/screening` | `screening:run` | Fire-and-forget; 202; increments retry on re-run |
| GET | `/api/screening/[investigationId]/status` | `screening:run` | Poll current results |
| PATCH | `/api/screening/hits/[id]` | `screening:review` | Apply disposition + rationale |

### Sources (Provenance)

| Method | Route | Permission | Description |
|---|---|---|---|
| GET | `/api/sources` | `sources:read` | List org sources (filterable by type, searchable) |
| POST | `/api/sources` | `sources:create` | Create source record; writes audit entry |

### Applications & Decisions

| Method | Route | Permission | Description |
|---|---|---|---|
| GET | `/api/applications` | `applications:read` | List applications |
| POST | `/api/applications` | `applications:create` | Create application for investigation |
| GET | `/api/applications/[id]` | `applications:read` | Get application detail |
| PATCH | `/api/applications/[id]` | `applications:update` | Update status |
| GET | `/api/applications/[id]/decisions` | `decisions:read` | List decisions for application |
| POST | `/api/applications/[id]/decisions` | `decisions:create` | Record Approve/Reject/Refer decision (requires `source_id`) |

### Escalations

| Method | Route | Permission | Description |
|---|---|---|---|
| GET | `/api/escalations` | `escalations:create` | List org escalations (compliance manager inbox) |
| POST | `/api/escalations` | `escalations:create` | Create escalation |
| GET | `/api/escalations/[id]` | `escalations:create` | Get escalation detail |
| PATCH | `/api/escalations/[id]` | `escalations:resolve` | Resolve escalation |
| GET | `/api/investigations/[id]/escalations` | `escalations:create` | List escalations for investigation |
| POST | `/api/investigations/[id]/escalations` | `escalations:create` | Create escalation for investigation |

### EDD

| Method | Route | Permission | Description |
|---|---|---|---|
| GET | `/api/investigations/[id]/edd` | `edd:read` | Get EDD assessment (or null) |
| PATCH | `/api/investigations/[id]/edd` | `edd:update` | Upsert EDD; source_id required on completion |
| GET | `/api/edd/[id]` | `edd:read` | Get EDD by its own ID |
| PATCH | `/api/edd/[id]` | `edd:update` | Update EDD by its own ID |

### Reviews

| Method | Route | Permission | Description |
|---|---|---|---|
| GET | `/api/reviews` | `reviews:read` | List org reviews |
| POST | `/api/reviews` | `reviews:update` | Schedule a review |
| GET | `/api/reviews/[id]` | `reviews:read` | Get review detail |
| PATCH | `/api/reviews/[id]` | `reviews:update` | Complete review |
| GET | `/api/investigations/[id]/reviews` | `reviews:read` | List reviews for investigation |
| POST | `/api/investigations/[id]/reviews` | `reviews:update` | Schedule review for investigation |

### Reports

| Method | Route | Permission | Description |
|---|---|---|---|
| GET | `/api/reports` | `reports:read` | List org reports |
| POST | `/api/reports` | `reports:create` | Create report record |
| GET | `/api/reports/[id]` | `reports:read` | Get report metadata |
| PATCH | `/api/reports/[id]` | `reports:update` | Update report |
| DELETE | `/api/reports/[id]` | `reports:delete` | Delete report |
| POST | `/api/reports/[id]/generate` | `reports:create` | Generate PDF + HTML; store to Supabase Storage |
| GET | `/api/reports/[id]/download` | `reports:read` | Return signed URL for PDF |
| GET | `/api/reports/[id]/preview` | `reports:read` | Return HTML preview |

### Notes, Documents, AI

| Method | Route | Permission | Description |
|---|---|---|---|
| GET | `/api/investigations/[id]/notes` | `notes:read` | List analyst notes |
| POST | `/api/investigations/[id]/notes` | `notes:create` | Add note |
| GET | `/api/investigations/[id]/documents` | `documents:read` | List documents |
| POST | `/api/investigations/[id]/documents` | `documents:upload` | Upload document to Storage |
| DELETE | `/api/investigations/[id]/documents/[docId]` | `documents:delete` | Delete document |
| GET | `/api/investigations/[id]/ai-analysis` | `investigations:read` | Get cached AI analysis |
| POST | `/api/investigations/[id]/ai-analysis` | `investigations:read` | Generate AI risk analysis (rate-limited 5/min) |

### Entities

| Method | Route | Permission | Description |
|---|---|---|---|
| GET | `/api/entities` | `entities:read` | List org entities |
| POST | `/api/entities` | `entities:create` | Create entity |
| GET | `/api/entities/[id]` | `entities:read` | Get entity |
| PATCH | `/api/entities/[id]` | `entities:update` | Update entity |

### Analytics, Notifications, Portfolio

| Method | Route | Permission | Description |
|---|---|---|---|
| GET | `/api/analytics/dashboard` | `investigations:read` | Aggregate counts for dashboard |
| GET | `/api/notifications` | `investigations:read` | Pull-based notification polling |
| GET | `/api/alerts` | `investigations:read` | Active risk alerts |
| GET | `/api/portfolio-monitoring` | `investigations:read` | Portfolio-level risk summary |

### Cron (CRON_SECRET-gated)

| Method | Route | Auth | Description |
|---|---|---|---|
| GET | `/api/cron/check-reviews` | `Authorization: Bearer $CRON_SECRET` or `?secret=` | Mark pending/in_progress reviews past due_date as `overdue` |
| GET | `/api/cron/recover-screening` | `Authorization: Bearer $CRON_SECRET` or `?secret=` | Mark stuck `running` screenings (>10 min) as `failed`; writes audit |

### Health

| Method | Route | Description |
|---|---|---|
| GET | `/api/health` | Liveness check |
| GET | `/api/health/ready` | Readiness check (DB connectivity) |

---

## 5. RBAC & Security Model

### 5.1 Roles & Hierarchy

```
owner (5) > admin (4) > compliance_manager (3) > analyst (2) > viewer (1)
```

| Role | Added | Purpose |
|---|---|---|
| `owner` | Phase A | Full platform control including billing, org settings, user management |
| `admin` | Phase A | Full operational control; no billing |
| `compliance_manager` | Phase C (migration 00010) | Receives escalations; can resolve them; can approve reports; no user management |
| `analyst` | Phase A | Day-to-day investigation work; can escalate but not resolve |
| `viewer` | Phase A | Read-only across all features |

### 5.2 Permissions (51 total)

Permissions are defined in `src/lib/auth/rbac.ts` and grouped by domain:

| Domain | Permissions |
|---|---|
| Investigations | `read`, `create`, `update`, `delete` |
| Entities | `read`, `create`, `update`, `delete` |
| Screening | `run`, `review` |
| Reports | `read`, `create`, `update`, `delete`, `approve` |
| Documents | `read`, `upload`, `delete` |
| Notes | `read`, `create`, `update`, `delete` |
| Users | `read`, `invite`, `update_role`, `remove` |
| Org | `read`, `update`, `billing` |
| API Keys | `read`, `manage` |
| Audit Log | `read` |
| Settings | `read`, `update` |
| Applications | `read`, `create`, `update` |
| Decisions | `read`, `create` |
| Escalations | `create`, `resolve` |
| EDD | `read`, `update` |
| Reviews | `read`, `update` |
| Sources | `read`, `create` |

**Key permission restrictions:**
- `viewer` has no `screening:run`, no `create`/`update` on anything except read-only operations, and no `sources:create`
- `analyst` can create escalations but **cannot** resolve them (`escalations:resolve` requires `compliance_manager` or above)
- `reports:approve` requires `compliance_manager` or above
- `screening:review` (hit disposition workflow) requires `analyst` or above
- `org:billing` is `owner`-only

### 5.3 Auth & Middleware

- **Supabase Auth** (JWT) — every route calls `createServerClient()` from `src/lib/supabase/server.ts` and reads the session via `await cookies()`
- **`requirePermission(role, permission)`** — synchronous permission check; throws `Error('Forbidden: ...')` which the route handler catches and returns as 403
- **Rate limiting** — in-memory sliding window per IP (`src/lib/security/rate-limiter.ts`); screening 10/min, AI analysis 5/min; resets on deploy (not production-safe — see §7.4)
- **Zod** — all POST/PATCH bodies parsed through schemas in `src/lib/validation/schemas.ts`; malformed requests return 400 with structured error

### 5.4 Audit Log

Every mutating action writes to `audit_log` via `src/lib/security/audit.ts`. Recorded actions include:

```
investigation.created / updated / deleted / risk_overridden
screening.started / completed / failed / timed_out
hit.reviewed
source.created
escalation.created / resolved
edd.updated / completed
review.scheduled / completed / overdue
decision.created
document.uploaded / deleted
report.generated
```

---

## 6. What is Explicitly Deferred

Per **ADR 0007** (accepted 2026-11-03) and **ADR 0008** (accepted 2026-11-24):

### 6.1 Transaction Monitoring (ADR 0007 — Out of Scope)

Transaction-level monitoring (feature 5 of the expanded requirements) was explicitly excluded from the MVP scope. It requires a different data domain (payment transactions) and has no overlap with the third-party screening data model. No schema, routes, or UI have been built for it.

### 6.2 Procedure Management (ADR 0007 — Out of Scope)

Internal procedures and document governance (feature 8) are out of scope. The platform assumes procedures are managed externally.

### 6.3 Schema-Ready, Route-Deferred Features (ADR 0008 D4)

The following have full DB schemas and RBAC permissions but no backend routes or UI:

| Feature | Schema | Missing |
|---|---|---|
| User management (invite, role change, remove) | `users` table, `users:invite` etc. | Routes + UI |
| API key management | `api_keys` table, `api_keys:manage` | Routes + UI |
| Report approval flow | `reports.approved_by/approved_at`, `reports:approve` | `PATCH /reports/[id]/approve` + UI |
| Report share token | `reports.share_token` | Generation route + public consumption endpoint |
| Sub-investigation creation UI | `investigations.parent_investigation_id` | UI to create/view linked sub-investigations |
| Per-org risk weights | `risk_scoring_rules` table | Orchestrator integration (currently hardcoded weights) |
| Entity resolution AI | `ENTITY_RESOLUTION_PROMPT` in `prompts.ts` | No route calls it |
| Feature flag enforcement | `feature-flags.ts` with `isFeatureEnabled()` | Not called at any route/component |

### 6.4 Wired-But-Dormant (ADR 0008 D2)

| Item | Status |
|---|---|
| `ADVERSE_MEDIA_CLASSIFICATION_PROMPT` | Defined in `prompts.ts`; not wired to the adverse-media provider |
| `date_of_birth` entity field | DB column exists; `NewInvestigationForm` does not expose it |

---

## 7. Known Limitations & Coverage Gaps

### 7.1 Registry Coverage is UK-Only

The registry provider (`src/lib/screening/registry.ts`) queries UK Companies House exclusively. Non-UK entities return `status='completed'` with `hit_count=0` — which looks like a clean result but is actually a data coverage gap.

**Mitigations in place:**
- `ownership_status='unavailable'` flag emitted when Companies House returns no PSCs and no officers
- Amber UBO coverage banner on the investigation Overview tab
- Warning block on the RegistryHitCard

**Not mitigated:** Non-UK entities produce no warning at all (no UK lookup attempted). Planned Phase B+ integrations: OpenCorporates, German Handelsregister, Singapore ACRA, Hong Kong CR.

### 7.2 Adverse Media Uses Free Feeds

GDELT and NewsAPI free tiers impose depth, recency, and language-coverage constraints. They do not approach the coverage of Dow Jones Factiva, LexisNexis Risk, or Refinitiv World-Check. The AI classification step can only label articles that are found — it cannot surface what the feed did not return.

### 7.3 Transaction Monitoring is Deferred

No transaction-level data, velocity scoring, or cross-entity pattern analysis is implemented. See §6.1.

### 7.4 Rate Limiter + Sanctions Cache (Pre-Production)

**Rate limiter:** In-memory, single-instance only. Resets on every deploy. Not shared across Vercel function instances. Must be replaced with Upstash Redis before production onboarding (ADR 0008 D3).

**Sanctions list cache:** OFAC, EU, and UN lists are fetched live (HTTP) on every screening run. Under load this is slow and risks 429s from list providers. A 24-hour DB or Redis cache is required before production (ADR 0008 D3).

### 7.5 Other Gaps (ADR 0008)

- Real-time / push notifications: currently pull-based polling (`GET /api/notifications` with explicit "Phase 2" banner)
- Multi-jurisdiction registry: UK-only as noted
- Sub-investigation creation UI: schema-ready, no UI

---

## Appendix A — Directory Inventory

```
src/
├── app/
│   ├── (auth)/                     Auth routes (sign-in, sign-up, callbacks)
│   ├── (dashboard)/                Protected app routes (investigations, reports, etc.)
│   │   ├── investigations/[id]/    Investigation workspace page
│   │   ├── escalations/            Compliance manager inbox
│   │   ├── reviews/                Periodic reviews list
│   │   └── ...
│   └── api/                        39 route.ts handlers (see §4)
├── components/
│   ├── investigation/              Workspace tabs, screening results, dialogs
│   ├── sources/                    SourcePicker + AddSourceDialog
│   ├── graph/                      OwnershipGraph (D3)
│   ├── shared/                     EmptyState, ClientDate, etc.
│   └── ui/                         shadcn/ui component library
├── lib/
│   ├── auth/rbac.ts                5 roles, 51 permissions, requirePermission()
│   ├── screening/                  orchestrator.ts, providers (sanctions, pep, registry, adverse-media)
│   ├── reports/                    pdf-generator.tsx, html-preview.ts, types.ts
│   ├── security/                   audit.ts, rate-limiter.ts
│   ├── supabase/                   server.ts (admin + anon clients), client.ts
│   ├── monitoring/                 logger.ts, performance.ts
│   └── validation/schemas.ts       Zod schemas for all API inputs
└── types/
    └── database.ts                 Generated Supabase types

supabase/
└── migrations/                     15 migrations (00001–00015)

docs/
├── 02-DATA-MODEL.md
├── 03-API-CONTRACT.md
├── 08-ADR-INDEX.md
├── 09-PRD-DELTA.md
├── 11-SYSTEM-ARCHITECTURE.md      (this document)
└── adr/
    ├── 0007-lifecycle-scope.md
    └── 0008-build-doc-reconciliation.md
```
