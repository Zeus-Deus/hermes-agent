// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { PropsWithChildren } from 'react'
import { describe, expect, it, vi } from 'vitest'

import type { HermesGateway } from '@/hermes'

import { useModelSpeedOptions } from './model-speed-options'

function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })

  return {
    client,
    wrapper: ({ children }: PropsWithChildren) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
}

describe('useModelSpeedOptions', () => {
  it('uses the bound gateway instead of the ambient requester and discards stale flags on error', async () => {
    const { client, wrapper } = setup()

    const bound = vi
      .fn()
      .mockResolvedValueOnce({ fast: true, ultrafast: true })
      .mockRejectedValue(new Error('unknown method'))

    const ambient = vi.fn()
    const owner = { gateway: { request: bound } as unknown as HermesGateway, request: ambient, profile: 'work' }
    const { result } = renderHook(() => useModelSpeedOptions(owner, 'hub', 'model'), { wrapper })
    await waitFor(() => expect(result.current).toEqual({ fast: true, ultrafast: true }))
    expect(ambient).not.toHaveBeenCalled()
    expect(bound).toHaveBeenCalledWith('model.speed_options', { profile: 'work', provider: 'hub', model: 'model' })
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['model-speed-options'] })
    })
    await waitFor(() => expect(result.current).toBeUndefined())
  })

  it('isolates two unlabeled gateway connections sharing one query client', async () => {
    const { wrapper } = setup()
    const a = { gateway: { request: vi.fn().mockResolvedValue({ fast: true }) } as unknown as HermesGateway }
    const b = { gateway: { request: vi.fn().mockResolvedValue({ fast: false }) } as unknown as HermesGateway }
    const left = renderHook(() => useModelSpeedOptions(a, 'hub', 'model'), { wrapper })
    const right = renderHook(() => useModelSpeedOptions(b, 'hub', 'model'), { wrapper })
    await waitFor(() => expect(left.result.current).toEqual({ fast: true }))
    await waitFor(() => expect(right.result.current).toEqual({ fast: false }))
  })

  it('passes the declared profile for direct session reads when session IDs are ambiguous', async () => {
    const { wrapper } = setup()
    const bound = vi.fn().mockResolvedValue({ fast: true })
    const owner = { gateway: { request: bound } as unknown as HermesGateway, profile: 'work', sessionId: 'runtime-1' }

    const { result } = renderHook(() => useModelSpeedOptions(owner, 'hub', 'model'), { wrapper })

    await waitFor(() => expect(result.current).toEqual({ fast: true }))
    expect(bound).toHaveBeenCalledWith('model.speed_options', {
      model: 'model',
      profile: 'work',
      provider: 'hub',
      session_id: 'runtime-1'
    })
  })
})
