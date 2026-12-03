import { expect, test, vi } from 'vitest'
import { ProviderError, type Provider } from './providers/provider.ts'
import { createRouter, InvalidRequest } from './router.ts'

const signal = new AbortController().signal
const down = () => new ProviderError('unavailable', 'Down')

/** A provider with these voices, whose audio says which voice spoke. */
function provider(ids: string[], overrides: Partial<Provider> = {}) {
  return {
    voices: vi.fn(async () =>
      ids.map((id) => ({ id, name: id, languages: ['en'] })),
    ),
    speak: vi.fn(async ({ voice }: { voice?: string }) => ({
      audio: ReadableStream.from([
        new TextEncoder().encode(voice ?? 'default'),
      ]),
      contentType: 'audio/pcm;rate=24000',
      voice: voice ?? ids[0] ?? 'default',
    })),
    ...overrides,
  }
}

const say = (voice?: string, model?: string) => ({
  text: 'Hi',
  voice,
  model,
  language: 'en',
  format: 'pcm' as const,
})

test('lists every provider’s voices; the first to list an id has it', async () => {
  const router = createRouter({
    a: provider(['eve', 'ara']),
    b: provider(['eve', 'deep-narrator']),
    c: provider(['gone'], { voices: async () => Promise.reject(down()) }),
  })
  expect((await router.voices(signal)).map(({ id }) => id)).toEqual([
    'eve',
    'ara',
    'deep-narrator',
  ])
})

test('a voice goes to the provider that lists it', async () => {
  const a = provider(['eve'])
  const b = provider(['deep-narrator'])
  const router = createRouter({ a, b })
  expect(await router.speak(say('deep-narrator'), signal)).toMatchObject({
    provider: 'b',
  })
  expect(b.speak).toHaveBeenCalledWith(
    expect.objectContaining({ voice: 'deep-narrator' }),
    signal,
  )
  expect(a.speak).not.toHaveBeenCalled()
})

test('a voice the first provider lists waits for no slower one', async () => {
  const router = createRouter({
    a: provider(['eve']),
    b: provider([], { voices: () => new Promise(() => {}) }),
  })
  expect(await router.speak(say('eve'), signal)).toMatchObject({
    provider: 'a',
    voice: 'eve',
  })
})

test('when that provider fails, the next speaks in its default voice', async () => {
  const a = provider(['deep-narrator'], {
    speak: async () => Promise.reject(down()),
  })
  const b = provider(['eve'])
  const router = createRouter({ a, b })
  expect(await router.speak(say('deep-narrator'), signal)).toMatchObject({
    provider: 'b',
  })
  expect(b.speak).toHaveBeenCalledWith(
    expect.objectContaining({ voice: undefined }),
    signal,
  )
})

test('a voice nobody lists falls back while a provider is down, or else is refused', async () => {
  const b = provider(['eve'])
  const asleep = createRouter({
    a: provider([], { voices: async () => Promise.reject(down()) }),
    b,
  })
  expect(await asleep.speak(say('deep-narrator'), signal)).toMatchObject({
    provider: 'b',
  })

  const awake = createRouter({ a: provider(['deep-narrator']), b })
  await expect(awake.speak(say('nobody'), signal)).rejects.toThrow(
    new InvalidRequest('voice: use deep-narrator, eve'),
  )
})

test('a refusal is reported, not passed on to the next provider', async () => {
  const b = provider(['eve'])
  const router = createRouter({
    a: provider([], {
      speak: async () => Promise.reject(new ProviderError('invalid', 'No')),
    }),
    b,
  })
  await expect(router.speak(say(), signal)).rejects.toThrow('No')
  expect(b.speak).not.toHaveBeenCalled()
})

test('a model pins the provider, and nothing falls back', async () => {
  const a = provider(['eve'])
  const b = provider([], { speak: async () => Promise.reject(down()) })
  const router = createRouter({ a, b })
  await expect(router.speak(say('eve', 'b'), signal)).rejects.toThrow('Down')
  expect(a.speak).not.toHaveBeenCalled()
  await expect(router.speak(say(undefined, 'z'), signal)).rejects.toThrow(
    'model: use default or a, b',
  )
})

test('transcribes with the first provider that can', async () => {
  const transcribe = vi.fn(async () => ({ text: 'Hello' }))
  const router = createRouter({
    speaker: provider([]),
    listener: provider([], { transcribe }),
  })
  const request = { audio: new File(['x'], 'a.wav'), language: 'en' }
  expect(await router.transcribe({ ...request, keyterms: [] }, signal)).toEqual(
    { text: 'Hello', provider: 'listener' },
  )
  await expect(
    router.transcribe({ ...request, keyterms: [], model: 'speaker' }, signal),
  ).rejects.toThrow("model: speaker doesn't transcribe")
})
