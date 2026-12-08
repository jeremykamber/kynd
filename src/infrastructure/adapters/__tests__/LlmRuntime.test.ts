import { describe, it, expect, vi } from 'vitest'
import { OpenAiLlmRuntime } from '../LlmRuntime'

/**
 * The transport owns the role → model table, so these tests pin that table.
 * They capture the request the runtime builds; nothing leaves the process.
 */
function makeRuntime(models: { text: string; smallText: string; strategyProfile: string; vision: string; scout: string; extraction: string }, baseURL = 'https://openrouter.ai/api/v1') {
  const sent: Record<string, unknown>[] = []
  const client = {
    baseURL,
    chat: {
      completions: {
        create: vi.fn(async (params: Record<string, unknown>) => {
          sent.push(params)
          return { choices: [{ message: { content: 'ok' } }] }
        }),
      },
    },
  }
  const provider = Object.assign(vi.fn(), { chat: vi.fn() })
  const runtime = new OpenAiLlmRuntime(client as never, provider as never, models)
  return { runtime, sent }
}

const MODELS = {
  text: 'text-model',
  smallText: 'small-model',
  strategyProfile: 'strategy-model',
  vision: 'vision-model',
  scout: 'scout-model',
  extraction: 'extraction-model',
}

describe('OpenAiLlmRuntime model roles', () => {
  it('resolves each role to its configured model ID', async () => {
    const { runtime, sent } = makeRuntime(MODELS)
    const messages = [{ role: 'user', content: 'hi' }]

    await runtime.createChatCompletion(messages, { role: 'smallText' })
    await runtime.createChatCompletion(messages, { role: 'strategyProfile' })
    await runtime.createChatCompletion(messages, { role: 'vision' })
    await runtime.createChatCompletion(messages, { role: 'extraction' })

    expect(sent.map((params) => params.model)).toEqual([
      'small-model',
      'strategy-model',
      'vision-model',
      'extraction-model',
    ])
  })

  it('defaults an unspecified role to the text model', async () => {
    const { runtime, sent } = makeRuntime(MODELS)

    await runtime.createChatCompletion([{ role: 'user', content: 'hi' }])

    expect(sent[0].model).toBe('text-model')
  })

  it('routes the reasoning role to the pro model on OpenRouter only', async () => {
    const openRouter = makeRuntime(MODELS)
    await openRouter.runtime.createChatCompletion([{ role: 'user', content: 'hi' }], { role: 'reasoning' })
    expect(openRouter.sent[0].model).toBe('deepseek/deepseek-v4-pro')

    // A local endpoint has no pro model, so the role falls back to the text model.
    const local = makeRuntime(MODELS, 'http://localhost:11434/v1')
    await local.runtime.createChatCompletion([{ role: 'user', content: 'hi' }], { role: 'reasoning' })
    expect(local.sent[0].model).toBe('text-model')
  })

  it('does not accept a model ID from callers', async () => {
    const { runtime } = makeRuntime(MODELS)

    // The option object has no `model` field; TypeScript rejects it.
    // @ts-expect-error callers name a role, never an ID
    await runtime.createChatCompletion([{ role: 'user', content: 'hi' }], { model: 'anything' })
  })
})

describe('OpenAiLlmRuntime streaming request options', () => {
  function makeStreamingRuntime(model: string) {
    const sent: Record<string, unknown>[] = []
    const client = {
      baseURL: 'https://openrouter.ai/api/v1',
      chat: {
        completions: {
          create: vi.fn(async (params: Record<string, unknown>) => {
            sent.push(params)
            return (async function* () {
              yield { choices: [{ delta: { content: 'ok' }, finish_reason: null }] }
            })()
          }),
        },
      },
    }
    const provider = Object.assign(vi.fn(), { chat: vi.fn(), responses: vi.fn() })
    const runtime = new OpenAiLlmRuntime(
      client as never,
      provider as never,
      { ...MODELS, text: model },
    )
    return { runtime, sent }
  }

  it('disables reasoning for a stream when the caller asks for direct answers', async () => {
    const { runtime, sent } = makeStreamingRuntime('deepseek/deepseek-v4.1-flash')

    const chunks: string[] = []
    for await (const chunk of runtime.createChatCompletionStream(
      [{ role: 'user', content: 'hi' }],
      { disableReasoning: true },
    )) {
      chunks.push(chunk)
    }
    expect(chunks).toEqual(['ok'])

    expect(sent[0].reasoning).toEqual({ enabled: false })
  })

  it('caps a visible reasoning pass when the caller sets a budget', async () => {
    const { runtime, sent } = makeStreamingRuntime('deepseek/deepseek-v4.1-flash')

    const chunks: string[] = []
    for await (const chunk of runtime.createChatCompletionStream(
      [{ role: 'user', content: 'hi' }],
      { reasoningBudget: 3000 },
    )) {
      chunks.push(chunk)
    }
    expect(chunks).toEqual(['ok'])

    expect(sent[0].reasoning).toEqual({ enabled: true, max_tokens: 3000 })
  })

  it('keeps reasoning on for a deepseek stream by default', async () => {
    const { runtime, sent } = makeStreamingRuntime('deepseek/deepseek-v4.1-flash')

    const chunks: string[] = []
    for await (const chunk of runtime.createChatCompletionStream([
      { role: 'user', content: 'hi' },
    ])) {
      chunks.push(chunk)
    }
    expect(chunks).toEqual(['ok'])

    expect(sent[0].reasoning).toBeUndefined()
  })
})
