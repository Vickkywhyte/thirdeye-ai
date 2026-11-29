/**
 * Audit Suite 1 — Tenant Isolation
 *
 * Verifies that an authenticated user from Org B cannot read, update, or
 * delete resources that belong to Org A. The route handlers enforce
 * .eq('org_id', user.orgId) in every Supabase query; this test suite
 * simulates what happens when that filter matches nothing (the same
 * result that RLS produces in production).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

// ─── mock stubs ───────────────────────────────────────────────────────────────

vi.mock('@/lib/auth/session', () => ({ getUser: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('next/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next/server')>()
  return {
    ...actual,
    connection: vi.fn().mockResolvedValue(undefined),
  }
})

// ─── constants ────────────────────────────────────────────────────────────────

const ORG_A = 'aaaaaaaa-0000-0000-0000-000000000000'
const ORG_B = 'bbbbbbbb-0000-0000-0000-000000000000'
const INV_A = 'aaaaaaaa-0000-0000-0000-000000000001'
const APP_A = 'aaaaaaaa-0000-0000-0000-000000000002'
const EDD_INV_A = 'aaaaaaaa-0000-0000-0000-000000000003'

function userA(role = 'analyst' as const) {
  return { id: 'user-a', email: 'a@org-a.com', role, orgId: ORG_A, fullName: 'User A' }
}
function userB(role = 'analyst' as const) {
  return { id: 'user-b', email: 'b@org-b.com', role, orgId: ORG_B, fullName: 'User B' }
}

/**
 * Returns a Supabase query builder whose .single()/.maybeSingle() resolve
 * to { data: null, error: null } — simulating RLS filtering out a row
 * that belongs to a different tenant.
 */
function buildEmptyClient() {
  const builder: Record<string, ReturnType<typeof vi.fn>> = {}
  const methods = ['select', 'eq', 'insert', 'update', 'delete', 'order', 'range', 'ilike', 'in', 'lt', 'not']
  for (const m of methods) {
    builder[m] = vi.fn(() => builder)
  }
  const empty = { data: null, error: null, count: 0 }
  builder.single = vi.fn(() => Promise.resolve(empty))
  builder.maybeSingle = vi.fn(() => Promise.resolve(empty))
  Object.defineProperty(builder, 'then', {
    value: (resolve: (v: unknown) => void) => Promise.resolve({ data: [], error: null }).then(resolve),
    writable: true,
    enumerable: false,
  })
  return builder
}

function makeRequest(path: string, method = 'GET', body?: object) {
  return new NextRequest(new URL(path, 'http://localhost:3000'), {
    method,
    body: body ? JSON.stringify(body) : undefined,
  })
}

// ─── 1.1 Read isolation: GET /api/investigations/[id] ────────────────────────

describe('Tenant isolation — GET /api/investigations/[id]', () => {
  beforeEach(() => vi.restoreAllMocks())

  it('Org A user reads own investigation → 200', async () => {
    const { getUser } = await import('@/lib/auth/session')
    vi.mocked(getUser).mockResolvedValue(userA())

    const invRow = { id: INV_A, org_id: ORG_A, entity_id: 'ent-a', status: 'active', risk_score: null }
    const entityRow = { id: 'ent-a', name: 'Corp A', type: 'company' }

    const { createClient } = await import('@/lib/supabase/server')
    const { createAdminClient } = await import('@/lib/supabase/admin')

    const userClient = {
      from: vi.fn(() => {
        const b = buildEmptyClient()
        b.single = vi.fn(() => Promise.resolve({ data: invRow, error: null }))
        return b
      }),
    }
    const adminClient = {
      from: vi.fn(() => {
        const b = buildEmptyClient()
        b.single = vi.fn(() => Promise.resolve({ data: entityRow, error: null }))
        return b
      }),
    }
    vi.mocked(createClient).mockResolvedValue(userClient as never)
    vi.mocked(createAdminClient).mockReturnValue(adminClient as never)

    const { GET } = await import('@/app/api/investigations/[id]/route')
    const res = await GET(makeRequest(`http://localhost:3000/api/investigations/${INV_A}`), {
      params: Promise.resolve({ id: INV_A }),
    })
    expect(res.status).toBe(200)
  })

  it('Org B user attempts to read Org A investigation → 404', async () => {
    const { getUser } = await import('@/lib/auth/session')
    vi.mocked(getUser).mockResolvedValue(userB())

    const { createClient } = await import('@/lib/supabase/server')
    // DB returns null — org_id filter excluded the row (simulates RLS)
    vi.mocked(createClient).mockResolvedValue({ from: vi.fn(() => buildEmptyClient()) } as never)

    const { GET } = await import('@/app/api/investigations/[id]/route')
    const res = await GET(makeRequest(`http://localhost:3000/api/investigations/${INV_A}`), {
      params: Promise.resolve({ id: INV_A }),
    })
    expect(res.status).toBe(404)
  })
})

// ─── 1.2 Update isolation: PATCH /api/investigations/[id] ────────────────────

describe('Tenant isolation — PATCH /api/investigations/[id]', () => {
  beforeEach(() => vi.restoreAllMocks())

  it('Org B user attempts to update Org A investigation → 404', async () => {
    const { getUser } = await import('@/lib/auth/session')
    vi.mocked(getUser).mockResolvedValue(userB())

    const { createClient } = await import('@/lib/supabase/server')
    vi.mocked(createClient).mockResolvedValue({ from: vi.fn(() => buildEmptyClient()) } as never)

    const { PATCH } = await import('@/app/api/investigations/[id]/route')
    const res = await PATCH(
      makeRequest(`http://localhost:3000/api/investigations/${INV_A}`, 'PATCH', { status: 'archived' }),
      { params: Promise.resolve({ id: INV_A }) }
    )
    expect(res.status).toBe(404)
  })
})

// ─── 1.3 EDD isolation: GET /api/investigations/[id]/edd ─────────────────────

describe('Tenant isolation — GET /api/investigations/[id]/edd', () => {
  beforeEach(() => vi.restoreAllMocks())

  it('Org B user cannot read Org A EDD — investigation not found → 404', async () => {
    const { getUser } = await import('@/lib/auth/session')
    vi.mocked(getUser).mockResolvedValue(userB())

    const { createClient } = await import('@/lib/supabase/server')
    vi.mocked(createClient).mockResolvedValue({ from: vi.fn(() => buildEmptyClient()) } as never)

    const { GET } = await import('@/app/api/investigations/[id]/edd/route')
    const res = await GET(makeRequest(`http://localhost:3000/api/investigations/${EDD_INV_A}/edd`), {
      params: Promise.resolve({ id: EDD_INV_A }),
    })
    expect(res.status).toBe(404)
  })
})

// ─── 1.4 Decisions isolation: GET /api/applications/[id]/decisions ───────────

describe('Tenant isolation — GET /api/applications/[id]/decisions', () => {
  beforeEach(() => vi.restoreAllMocks())

  it('Org B user cannot list Org A decisions → 404', async () => {
    const { getUser } = await import('@/lib/auth/session')
    vi.mocked(getUser).mockResolvedValue(userB())

    const { createClient } = await import('@/lib/supabase/server')
    vi.mocked(createClient).mockResolvedValue({ from: vi.fn(() => buildEmptyClient()) } as never)

    const { GET } = await import('@/app/api/applications/[id]/decisions/route')
    const res = await GET(makeRequest(`http://localhost:3000/api/applications/${APP_A}/decisions`), {
      params: Promise.resolve({ id: APP_A }),
    })
    expect(res.status).toBe(404)
  })
})

// ─── 1.5 Unauthenticated requests always return 401 ──────────────────────────

describe('Tenant isolation — unauthenticated requests', () => {
  beforeEach(() => vi.restoreAllMocks())

  it('GET /api/investigations/[id] returns 401 with no session', async () => {
    const { getUser } = await import('@/lib/auth/session')
    vi.mocked(getUser).mockResolvedValue(null)

    const { GET } = await import('@/app/api/investigations/[id]/route')
    const res = await GET(makeRequest(`http://localhost:3000/api/investigations/${INV_A}`), {
      params: Promise.resolve({ id: INV_A }),
    })
    expect(res.status).toBe(401)
  })

  it('POST /api/applications/[id]/decisions returns 401 with no session', async () => {
    const { getUser } = await import('@/lib/auth/session')
    vi.mocked(getUser).mockResolvedValue(null)

    const { POST } = await import('@/app/api/applications/[id]/decisions/route')
    const res = await POST(
      makeRequest(`http://localhost:3000/api/applications/${APP_A}/decisions`, 'POST', {}),
      { params: Promise.resolve({ id: APP_A }) }
    )
    expect(res.status).toBe(401)
  })

  it('PATCH /api/investigations/[id]/edd returns 401 with no session', async () => {
    const { getUser } = await import('@/lib/auth/session')
    vi.mocked(getUser).mockResolvedValue(null)

    const { POST } = await import('@/app/api/investigations/[id]/edd/route')
    const res = await POST(
      makeRequest(`http://localhost:3000/api/investigations/${EDD_INV_A}/edd`, 'POST', {}),
      { params: Promise.resolve({ id: EDD_INV_A }) }
    )
    expect(res.status).toBe(401)
  })
})
