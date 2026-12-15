import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'

const mockGenerateFromInterviewsAction = vi.hoisted(() => vi.fn())

vi.mock('@/actions/generatePersonasFromInterviews', () => ({
  generatePersonasFromInterviewsAction: mockGenerateFromInterviewsAction,
}))
vi.mock('@/actions/getPersonaGenerationResult', () => ({
  getPersonaGenerationResultAction: vi.fn(),
}))
vi.mock('@/actions/getProgress', () => ({
  getProgressAction: vi.fn(),
}))
vi.mock('@/actions/generateBatchTitleAction', () => ({
  generateBatchTitleAction: vi.fn(async () => ({ title: null })),
}))
vi.mock('@ai-sdk/rsc', () => ({
  readStreamableValue: (v: unknown) => v,
}))

import { useInterviewPipeline } from '../useInterviewPipeline'
import { usePersonaStore } from '@/ui/stores/personaStore'

describe('useInterviewPipeline double-submit latch', () => {
  beforeEach(() => {
    mockGenerateFromInterviewsAction.mockReset()
    usePersonaStore.setState({
      batches: [],
      activeBatchId: null,
      activeGenerationRunIds: [],
      activeGenerationSources: {},
    })
  })

  it('ignores a same-tick second submit so two calls produce one action call', async () => {
    let resolveAction: (value: unknown) => void = () => {}
    mockGenerateFromInterviewsAction.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveAction = resolve
        }),
    )

    const { result } = renderHook(() => useInterviewPipeline())

    act(() => {
      result.current.addFile('call-1.txt', 'transcript content')
    })

    act(() => {
      // Two synchronous calls before React re-renders: `isPending` is still
      // false for both, so only the synchronous latch stops the second.
      result.current.handleSubmit()
      result.current.handleSubmit()
    })

    expect(mockGenerateFromInterviewsAction).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveAction({ runId: 'pi-dbl', streamData: undefined })
    })
  })
})
