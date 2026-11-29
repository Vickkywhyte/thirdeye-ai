/**
 * Audit Suite 3 — Screening State Machine
 *
 * Verifies:
 * (a) When a provider throws, the orchestrator writes status='failed' and
 *     records error_message on the screening_results row.
 * (b) The dead-letter cron (/api/cron/recover-screening) finds rows stuck
 *     in 'running' past the 10-minute timeout, flips them to 'failed', and
 *     writes an audit_log row per recovered result.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

// ─── mock stubs ───────────────────────────────────────────────────────────────

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/monitoring/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  }),
}))
vi.mock('@/lib/monitoring/performance', () => ({
  measureAsync: vi.fn((_, fn: () => Promise<unknown>) => fn()),
}))
vi.mock('@/lib/graph/ingest-ownership', () => ({ ingestOwnership: vi.fn() }))

// Mock the screening providers individually so we can inject failures
vi.mock('@/lib/screening/sanctions', () => ({
  sanctionsProvider: { screen: vi.fn() },
}))
vi.mock('@/lib/screening/pep', () => ({
  pepProvider: { screen: vi.fn() },
}))
vi.mock('@/lib/screening/adverse-media', () => ({
  adverseMediaProvider: { screen: vi.fn() },
}))
vi.mock('@/lib/screening/registry', () => ({
  registryProvider: { screen: vi.fn() },
}))

// ─── helpers ──────────────────────────────────────────────────────────────────

function buildAdminMock() {
  const calls: { table: string; op: string; args: unknown[] }[] = []
  const builder = (table: string) => {
    const b: Record<string, ReturnType<typeof vi.fn>> = {}
    const methods = ['select', 'eq', 'update', 'insert', 'in', 'lt', 'not', 'order', 'range']
    for (const m of methods) {
      b[m] = vi.fn((...args) => {
        calls.push({ table, op: m, args })
        return b
      })
    }
    b.single = vi.fn(() => Promise.resolve({ data: null, error: null }))
    b.maybeSingle = vi.fn(() => Promise.resolve({ data: null, error: null }))
    Object.defineProperty(b, 'then', {
      value: (resolve: (v: unknown) => void) =>
        Promise.resolve({ data: [], error: null }).then(resolve),
      writable: true,
      enumerable: false,
    })
    return b
  }
  return { from: vi.fn((t: string) => builder(t)), _calls: calls }
}

// ─── 3.1 Provider failure — orchestrator marks row as failed ─────────────────

describe('Screening state machine — provider throws', () => {
  beforeEach(() => vi.restoreAllMocks())

  it('marks screening_results row as failed with error_message when provider throws', async () => {
    const { createAdminClient } = await import('@/lib/supabase/admin')
    const { sanctionsProvider } = await import('@/lib/screening/sanctions')

    const resultRowId = 'res-aaa-111'
    const updateCalls: { status?: string; error_message?: string }[] = []

    const adminMock = {
      from: vi.fn((table: string) => {
        const b: Record<string, ReturnType<typeof vi.fn>> = {}
        const chainMethods = ['eq', 'in', 'lt', 'order', 'range', 'not']
        for (const m of chainMethods) b[m] = vi.fn(() => b)

        if (table === 'screening_results') {
          b.select = vi.fn(() => b)
          b.update = vi.fn((data: Record<string, unknown>) => {
            updateCalls.push(data as { status?: string; error_message?: string })
            return b
          })
          // First call: select to get result row id
          b.single = vi.fn(() => Promise.resolve({ data: { id: resultRowId }, error: null }))
          Object.defineProperty(b, 'then', {
            value: (resolve: (v: unknown) => void) =>
              Promise.resolve({ data: null, error: null }).then(resolve),
            writable: true,
            enumerable: false,
          })
        } else {
          b.select = vi.fn(() => b)
          b.insert = vi.fn(() => b)
          b.update = vi.fn(() => b)
          b.single = vi.fn(() => Promise.resolve({ data: null, error: null }))
          Object.defineProperty(b, 'then', {
            value: (resolve: (v: unknown) => void) =>
              Promise.resolve({ data: null, error: null }).then(resolve),
            writable: true,
            enumerable: false,
          })
        }
        return b
      }),
    }
    vi.mocked(createAdminClient).mockReturnValue(adminMock as never)

    // Provider throws a network error
    vi.mocked(sanctionsProvider.screen).mockRejectedValue(new Error('OFAC timeout'))

    const { runScreening } = await import('@/lib/screening/orchestrator')
    const entity = { name: 'Test Corp', type: 'company' as const, jurisdiction: 'GB' }

    // runScreening will throw or handle — the state machine should not propagate
    try {
      await runScreening('inv-123', ['sanctions'], entity)
    } catch {
      // If it propagates, the test below will still catch the write
    }

    // The orchestrator's catch block should have called update with status='failed'
    const failedUpdate = updateCalls.find((c) => c.status === 'failed')
    expect(failedUpdate).toBeDefined()
    expect(failedUpdate?.error_message).toBe('OFAC timeout')
  })

  it('isolates one failing provider — sibling providers still run', async () => {
    const { createAdminClient } = await import('@/lib/supabase/admin')
    const { sanctionsProvider } = await import('@/lib/screening/sanctions')
    const { pepProvider } = await import('@/lib/screening/pep')

    vi.mocked(sanctionsProvider.screen).mockRejectedValue(new Error('Sanctions network error'))
    vi.mocked(pepProvider.screen).mockResolvedValue({
      type: 'pep',
      hits: [],
      rawData: {},
      error: undefined,
      ownership: [],
    })

    const pepWasCalled = vi.mocked(pepProvider.screen)

    const adminMock = {
      from: vi.fn((table: string) => {
        const b: Record<string, ReturnType<typeof vi.fn>> = {}
        const chainMethods = ['eq', 'in', 'lt', 'order', 'range', 'not', 'update', 'insert', 'select']
        for (const m of chainMethods) b[m] = vi.fn(() => b)
        b.single = vi.fn(() =>
          Promise.resolve({ data: { id: `row-${table}-${Math.random()}` }, error: null })
        )
        Object.defineProperty(b, 'then', {
          value: (resolve: (v: unknown) => void) =>
            Promise.resolve({ data: null, error: null }).then(resolve),
          writable: true,
          enumerable: false,
        })
        return b
      }),
    }
    vi.mocked(createAdminClient).mockReturnValue(adminMock as never)

    const { runScreening } = await import('@/lib/screening/orchestrator')
    const entity = { name: 'Test Person', type: 'individual' as const, jurisdiction: 'GB' }

    try {
      await runScreening('inv-124', ['sanctions', 'pep'], entity)
    } catch {
      // tolerate
    }

    // PEP provider must have been called despite sanctions throwing
    expect(pepWasCalled).toHaveBeenCalled()
  })
})

// ─── 3.2 Dead-letter cron — recover-screening ────────────────────────────────

describe('Dead-letter cron — /api/cron/recover-screening', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    process.env.CRON_SECRET = 'test-secret-123'
  })

  function makeRequest(secret?: string) {
    const url = secret
      ? `http://localhost:3000/api/cron/recover-screening?secret=${secret}`
      : 'http://localhost:3000/api/cron/recover-screening'
    return new NextRequest(new URL(url))
  }

  it('returns 401 without CRON_SECRET', async () => {
    const { GET } = await import('@/app/api/cron/recover-screening/route')
    const req = new NextRequest(new URL('http://localhost:3000/api/cron/recover-screening'))
    const res = await GET(req)
    expect(res.status).toBe(401)
  })

  it('returns 401 with wrong secret', async () => {
    const { GET } = await import('@/app/api/cron/recover-screening/route')
    const res = await GET(makeRequest('wrong-secret'))
    expect(res.status).toBe(401)
  })

  it('when no stuck rows exist, returns recovered: 0', async () => {
    const { createAdminClient } = await import('@/lib/supabase/admin')

    const adminMock = {
      from: vi.fn((table: string) => {
        const b: Record<string, ReturnType<typeof vi.fn>> = {}
        const chainMethods = ['eq', 'lt', 'in', 'update', 'insert', 'select', 'not']
        for (const m of chainMethods) b[m] = vi.fn(() => b)
        // screening_results.select → empty
        Object.defineProperty(b, 'then', {
          value: (resolve: (v: unknown) => void) =>
            Promise.resolve({ data: [], error: null }).then(resolve),
          writable: true,
          enumerable: false,
        })
        return b
      }),
    }
    vi.mocked(createAdminClient).mockReturnValue(adminMock as never)

    const { GET } = await import('@/app/api/cron/recover-screening/route')
    const res = await GET(makeRequest('test-secret-123'))
    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json.data.recovered).toBe(0)
  })

  it('flips stuck running rows to failed and writes audit', async () => {
    const { createAdminClient } = await import('@/lib/supabase/admin')

    const stuckRows = [
      {
        id: 'res-stuck-1',
        investigation_id: 'inv-stuck-1',
        type: 'sanctions',
        started_at: new Date(Date.now() - 15 * 60 * 1000).toISOString(), // 15 min ago
      },
    ]

    const updateCalls: { ids: string[]; data: Record<string, unknown> }[] = []
    const auditInserts: unknown[] = []

    const adminMock = {
      from: vi.fn((table: string) => {
        const b: Record<string, ReturnType<typeof vi.fn>> = {}
        const chainMethods = ['eq', 'lt', 'not', 'order', 'range']
        for (const m of chainMethods) b[m] = vi.fn(() => b)

        if (table === 'screening_results') {
          b.select = vi.fn(() => b)
          b.update = vi.fn((data: Record<string, unknown>) => {
            // The next chained call is .in()
            const updateBuilder: Record<string, ReturnType<typeof vi.fn>> = {}
            updateBuilder.in = vi.fn((_, ids: string[]) => {
              updateCalls.push({ ids, data })
              return Promise.resolve({ data: null, error: null })
            })
            return updateBuilder
          })
          Object.defineProperty(b, 'then', {
            value: (resolve: (v: unknown) => void) =>
              Promise.resolve({ data: stuckRows, error: null }).then(resolve),
            writable: true,
            enumerable: false,
          })
        } else if (table === 'investigations') {
          b.select = vi.fn(() => b)
          b.in = vi.fn(() => b)
          Object.defineProperty(b, 'then', {
            value: (resolve: (v: unknown) => void) =>
              Promise.resolve({
                data: [{ id: 'inv-stuck-1', org_id: 'org-1' }],
                error: null,
              }).then(resolve),
            writable: true,
            enumerable: false,
          })
        } else if (table === 'audit_log') {
          b.insert = vi.fn((rows: unknown) => {
            auditInserts.push(rows)
            return Promise.resolve({ data: null, error: null })
          })
        }
        return b
      }),
    }
    vi.mocked(createAdminClient).mockReturnValue(adminMock as never)

    const { GET } = await import('@/app/api/cron/recover-screening/route')
    const res = await GET(makeRequest('test-secret-123'))

    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json.data.recovered).toBe(1)

    // The update should have set status='failed'
    const failUpdate = updateCalls.find((c) => c.data.status === 'failed')
    expect(failUpdate).toBeDefined()
    expect(failUpdate?.data.error_message).toBe('Timeout (server restart)')
    expect(failUpdate?.ids).toContain('res-stuck-1')

    // An audit row should have been inserted
    expect(auditInserts.length).toBeGreaterThan(0)
  })
})
