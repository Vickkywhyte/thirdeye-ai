/**
 * Audit Suite 4 — Provenance Enforcement
 *
 * Verifies:
 * (a) Zod rejects a createDecision payload that is missing source_id.
 * (b) The route handler rejects a source_id that belongs to Org B when
 *     the caller is authenticated as Org A (INVALID_SOURCE error code).
 * (c) The upsertEdd schema rejects completion without a source_id.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'
import {
  createDecisionSchema,
  upsertEddSchema,
  createSourceSchema,
  AUTHORITY_TIERS,
  SOURCE_TYPES,
} from '@/lib/validation/schemas'

// ─── mock stubs ───────────────────────────────────────────────────────────────

vi.mock('@/lib/auth/session', () => ({ getUser: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))

// ─── helpers ──────────────────────────────────────────────────────────────────

function makeUser(role = 'analyst' as const, orgId = 'org-a') {
  return { id: 'user-a', email: 'a@org-a.com', role, orgId, fullName: 'User A' }
}

function makeRequest(path: string, method = 'POST', body?: object) {
  return new NextRequest(new URL(path, 'http://localhost:3000'), {
    method,
    body: body ? JSON.stringify(body) : undefined,
  })
}

function buildEmptyClient() {
  const b: Record<string, ReturnType<typeof vi.fn>> = {}
  const methods = ['select', 'eq', 'insert', 'update', 'order', 'range', 'in', 'lt', 'not', 'maybeSingle', 'single']
  for (const m of methods) b[m] = vi.fn(() => b)
  b.single = vi.fn(() => Promise.resolve({ data: null, error: null }))
  b.maybeSingle = vi.fn(() => Promise.resolve({ data: null, error: null }))
  Object.defineProperty(b, 'then', {
    value: (resolve: (v: unknown) => void) => Promise.resolve({ data: [], error: null }).then(resolve),
    writable: true,
    enumerable: false,
  })
  return b
}

// ─── 4.1 Zod schema: createDecisionSchema ────────────────────────────────────

describe('Zod — createDecisionSchema', () => {
  it('rejects a payload without source_id', () => {
    const result = createDecisionSchema.safeParse({
      decision_type: 'approve',
      rationale: 'All checks passed — counterparty is clean',
    })
    expect(result.success).toBe(false)
    if (!result.success) {
      const paths = result.error.issues.map((i) => i.path.join('.'))
      expect(paths).toContain('source_id')
    }
  })

  it('rejects a non-UUID source_id', () => {
    const result = createDecisionSchema.safeParse({
      decision_type: 'approve',
      rationale: 'All checks passed — counterparty is clean',
      source_id: 'not-a-uuid',
    })
    expect(result.success).toBe(false)
    if (!result.success) {
      const paths = result.error.issues.map((i) => i.path.join('.'))
      expect(paths).toContain('source_id')
    }
  })

  it('rejects rationale shorter than 20 characters', () => {
    const result = createDecisionSchema.safeParse({
      decision_type: 'approve',
      rationale: 'Too short',
      source_id: 'a1b2c3d4-e5f6-4a7b-8c9d-000000000001',
    })
    expect(result.success).toBe(false)
    if (!result.success) {
      const paths = result.error.issues.map((i) => i.path.join('.'))
      expect(paths).toContain('rationale')
    }
  })

  it('accepts a valid payload', () => {
    const result = createDecisionSchema.safeParse({
      decision_type: 'approve',
      rationale: 'Fully vetted counterparty with clean screening results',
      source_id: 'a1b2c3d4-e5f6-4a7b-8c9d-000000000001',
    })
    expect(result.success).toBe(true)
  })

  it('accepts all three decision types', () => {
    for (const dt of ['approve', 'reject', 'refer'] as const) {
      const result = createDecisionSchema.safeParse({
        decision_type: dt,
        rationale: 'Fully vetted counterparty with clean screening results',
        source_id: 'a1b2c3d4-e5f6-4a7b-8c9d-000000000001',
      })
      expect(result.success).toBe(true)
    }
  })
})

// ─── 4.2 Route handler: cross-org source_id → INVALID_SOURCE ─────────────────

describe('POST /api/applications/[id]/decisions — cross-org source returns INVALID_SOURCE', () => {
  beforeEach(() => vi.restoreAllMocks())

  it('returns 400 INVALID_SOURCE when source belongs to different org', async () => {
    const { getUser } = await import('@/lib/auth/session')
    vi.mocked(getUser).mockResolvedValue(makeUser('analyst', 'org-a'))

    const appId = 'a1b2c3d4-e5f6-4a7b-8c9d-000000000002'
    const invId = 'a1b2c3d4-e5f6-4a7b-8c9d-000000000003'
    const crossOrgSourceId = 'a1b2c3d4-e5f6-4a7b-8c9d-000000000099'

    const { createClient } = await import('@/lib/supabase/server')
    const mockClient = {
      from: vi.fn((table: string) => {
        const b = buildEmptyClient()
        if (table === 'applications') {
          // Application exists in org-a
          b.maybeSingle = vi.fn(() =>
            Promise.resolve({ data: { id: appId, investigation_id: invId, status: 'under_review' }, error: null })
          )
        }
        if (table === 'sources') {
          // Source query returns null — it belongs to org-b, so org-a's RLS/filter hides it
          b.maybeSingle = vi.fn(() => Promise.resolve({ data: null, error: null }))
        }
        return b
      }),
    }
    vi.mocked(createClient).mockResolvedValue(mockClient as never)

    const { POST } = await import('@/app/api/applications/[id]/decisions/route')
    const req = makeRequest(
      `http://localhost:3000/api/applications/${appId}/decisions`,
      'POST',
      {
        decision_type: 'approve',
        rationale: 'Fully vetted counterparty with clean screening results',
        source_id: crossOrgSourceId,
      }
    )
    const res = await POST(req, { params: Promise.resolve({ id: appId }) })

    expect(res.status).toBe(400)
    const json = await res.json()
    expect(json.code).toBe('INVALID_SOURCE')
  })
})

// ─── 4.3 Zod schema: upsertEddSchema requires source_id on completion ─────────

describe('Zod — upsertEddSchema', () => {
  it('rejects status=completed without source_id', () => {
    const result = upsertEddSchema.safeParse({
      status: 'completed',
      risk_factors: { pep: 'low', sanctions: 'high' },
      notes: 'Review complete',
    })
    expect(result.success).toBe(false)
    if (!result.success) {
      const paths = result.error.issues.map((i) => i.path.join('.'))
      expect(paths).toContain('source_id')
    }
  })

  it('accepts status=draft without source_id', () => {
    const result = upsertEddSchema.safeParse({
      status: 'draft',
      risk_factors: { pep: 'medium' },
    })
    expect(result.success).toBe(true)
  })

  it('accepts status=completed with valid source_id', () => {
    const result = upsertEddSchema.safeParse({
      status: 'completed',
      risk_factors: { pep: 'low', sanctions: 'low' },
      source_id: 'a1b2c3d4-e5f6-4a7b-8c9d-000000000001',
    })
    expect(result.success).toBe(true)
  })

  it('rejects invalid risk level values', () => {
    const result = upsertEddSchema.safeParse({
      status: 'draft',
      risk_factors: { pep: 'extreme' }, // not in EDD_RISK_LEVELS
    })
    expect(result.success).toBe(false)
  })
})

// ─── 4.4 Zod schema: createSourceSchema ───────────────────────────────────────

describe('Zod — createSourceSchema', () => {
  it('rejects unknown source_type', () => {
    const result = createSourceSchema.safeParse({
      source_type: 'unknown_type',
      source_name: 'Test Source',
      authority_tier: 'tier_1',
    })
    expect(result.success).toBe(false)
  })

  it('accepts all defined source_type values', () => {
    for (const type of SOURCE_TYPES) {
      const result = createSourceSchema.safeParse({
        source_type: type,
        source_name: `${type} source`,
        authority_tier: 'tier_1',
      })
      expect(result.success).toBe(true)
    }
  })

  it('accepts all defined authority_tier values', () => {
    for (const tier of AUTHORITY_TIERS) {
      const result = createSourceSchema.safeParse({
        source_type: 'manual',
        source_name: 'Test Source',
        authority_tier: tier,
      })
      expect(result.success).toBe(true)
    }
  })

  it('rejects unknown authority_tier', () => {
    const result = createSourceSchema.safeParse({
      source_type: 'manual',
      source_name: 'Test Source',
      authority_tier: 'tier_99',
    })
    expect(result.success).toBe(false)
  })
})

// ─── 4.5 EDD route: completing without source_id fails at Zod ─────────────────

describe('POST /api/investigations/[id]/edd — source_id required on completion', () => {
  beforeEach(() => vi.restoreAllMocks())

  it('returns 400 VALIDATION_ERROR when completing EDD without source_id', async () => {
    const { getUser } = await import('@/lib/auth/session')
    vi.mocked(getUser).mockResolvedValue(makeUser('analyst'))

    const invId = 'a1b2c3d4-e5f6-4a7b-8c9d-000000000001'

    const { createClient } = await import('@/lib/supabase/server')
    const mockClient = {
      from: vi.fn(() => {
        const b = buildEmptyClient()
        // Investigation exists
        b.maybeSingle = vi.fn(() => Promise.resolve({ data: { id: invId }, error: null }))
        return b
      }),
    }
    vi.mocked(createClient).mockResolvedValue(mockClient as never)

    const { POST } = await import('@/app/api/investigations/[id]/edd/route')
    const req = makeRequest(
      `http://localhost:3000/api/investigations/${invId}/edd`,
      'POST',
      {
        status: 'completed',
        risk_factors: { pep: 'low' },
        notes: 'All clear',
        // source_id intentionally omitted
      }
    )
    const res = await POST(req, { params: Promise.resolve({ id: invId }) })
    expect(res.status).toBe(400)
    const json = await res.json()
    expect(json.code).toBe('VALIDATION_ERROR')
  })

  it('returns non-400 when completing EDD with valid source_id', async () => {
    const { getUser } = await import('@/lib/auth/session')
    vi.mocked(getUser).mockResolvedValue(makeUser('analyst'))

    const invId = 'a1b2c3d4-e5f6-4a7b-8c9d-000000000001'
    const sourceId = 'a1b2c3d4-e5f6-4a7b-8c9d-000000000002'

    const { createClient } = await import('@/lib/supabase/server')
    const eddRow = { id: 'edd-1', investigation_id: invId, status: 'completed', risk_factors: {} }
    const mockClient = {
      from: vi.fn((table: string) => {
        const b = buildEmptyClient()
        if (table === 'investigations') {
          b.maybeSingle = vi.fn(() => Promise.resolve({ data: { id: invId }, error: null }))
        }
        if (table === 'sources') {
          // Source belongs to caller's org — org check passes
          b.maybeSingle = vi.fn(() => Promise.resolve({ data: { id: sourceId }, error: null }))
        }
        if (table === 'edd_assessments') {
          b.single = vi.fn(() => Promise.resolve({ data: eddRow, error: null }))
          b.maybeSingle = vi.fn(() => Promise.resolve({ data: null, error: null })) // no existing EDD
        }
        return b
      }),
    }
    vi.mocked(createClient).mockResolvedValue(mockClient as never)

    const { POST } = await import('@/app/api/investigations/[id]/edd/route')
    const req = makeRequest(
      `http://localhost:3000/api/investigations/${invId}/edd`,
      'POST',
      {
        status: 'completed',
        risk_factors: { pep: 'low' },
        notes: 'All clear',
        source_id: sourceId,
      }
    )
    const res = await POST(req, { params: Promise.resolve({ id: invId }) })
    // Should not be a Zod 400 error — 201/200/500 all acceptable
    expect(res.status).not.toBe(400)
  })
})
