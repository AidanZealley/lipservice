import { expect, test, vi } from 'vitest'
import { createApp } from './app.ts'
import { ProviderError, type Provider } from './providers/provider.ts'
import { xai } from './providers/xai.ts'
import { createRouter } from './router.ts'

const token = 'a'.repeat(32)
const auth = { authorization: `Bearer ${token}` }

const stream = (...chunks: string[]) =>
  ReadableStream.from(chunks.map((chunk) => new TextEncoder().encode(chunk)))

function setup(provider: Partial<Provider> = {}) {
  const log = vi.fn()
  const fake = {
    transcribe: vi.fn(async () => ({ text: 'Hello', duration: 2 })),
    speak: vi.fn(async () => ({
      audio: stream('one', 'two'),
      contentType: 'audio/mpeg',
      voice: 'eve',
    })),
    voices: vi.fn(async () => [{ id: 'eve', name: 'Eve', languages: ['en'] }]),
    ...provider,
  }
  const app = createApp({
    router: createRouter({ fake }),
    tokens: { [token]: 'tester' },
    log,
  })
  return { app, fake, log }
}

const recording = (fields: [name: string, value: string][] = []) => {
  const body = new FormData()
  body.set('file', new File(['audio'], 'a.webm', { type: 'audio/webm' }))
  for (const [name, value] of fields) {
    body.append(name, value)
  }
  return { method: 'POST', headers: auth, body }
}

const speech = (body: unknown) => ({
  method: 'POST',
  headers: { ...auth, 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

test('refuses callers without a known token, before any provider is asked', async () => {
  const { app, fake } = setup()
  for (const headers of [{}, { authorization: 'Bearer wrong' }]) {
    const response = await app.request('/v1/audio/transcriptions', {
      ...recording(),
      headers,
    })
    expect(response.status).toBeGreaterThanOrEqual(400)
    expect(response.status).toBeLessThan(402)
  }
  expect(fake.transcribe).not.toHaveBeenCalled()
})

test('transcribes, logging how much and never what', async () => {
  const { app, fake, log } = setup()
  const response = await app.request(
    '/v1/audio/transcriptions',
    recording([
      ['model', 'default'],
      ['prompt', 'Planting garlic'],
      ['keyterms', 'Familiar'],
      ['keyterms[]', 'Bramble'],
    ]),
  )
  expect(await response.json()).toEqual({ text: 'Hello' })
  expect(fake.transcribe).toHaveBeenCalledWith(
    expect.objectContaining({
      language: 'en',
      prompt: 'Planting garlic',
      keyterms: ['Familiar', 'Bramble'],
    }),
    expect.any(AbortSignal),
  )
  expect(log).toHaveBeenCalledWith(
    expect.objectContaining({ caller: 'tester', status: 200, seconds: 2 }),
  )
  expect(JSON.stringify(log.mock.calls)).not.toContain('Hello')
})

test('streams speech as the provider makes it', async () => {
  let next = () => {}
  const more = new Promise<void>((resolve) => (next = resolve))
  const { app } = setup({
    speak: async () => ({
      audio: ReadableStream.from(
        (async function* () {
          yield new TextEncoder().encode('one')
          await more
          yield new TextEncoder().encode('two')
        })(),
      ),
      contentType: 'audio/mpeg',
      voice: 'eve',
    }),
  })
  const response = await app.request(
    '/v1/audio/speech',
    speech({ input: 'Hi' }),
  )
  expect(response.headers.get('content-type')).toBe('audio/mpeg')
  const reader = response.body!.getReader()
  expect(new TextDecoder().decode((await reader.read()).value)).toBe('one')
  next()
  expect(new TextDecoder().decode((await reader.read()).value)).toBe('two')
})

test.each([
  [{}],
  [{ input: ' ' }],
  [{ input: 'x'.repeat(15_001) }],
  [{ input: 'Hi', response_format: 'flac' }],
  [{ input: 'Hi', model: 'toString' }],
])('refuses invalid speech %#', async (body) => {
  const { app, fake } = setup()
  expect((await app.request('/v1/audio/speech', speech(body))).status).toBe(400)
  expect(fake.speak).not.toHaveBeenCalled()
})

test.each([
  ['invalid', 400],
  ['rate-limited', 429],
  ['unavailable', 502],
] as const)('reports a provider that is %s', async (kind, status) => {
  const { app } = setup({
    speak: async () => {
      throw new ProviderError(kind, 'Why')
    },
  })
  const response = await app.request(
    '/v1/audio/speech',
    speech({ input: 'Hi' }),
  )
  expect(response.status).toBe(status)
  expect(await response.json()).toEqual({ error: { message: 'Why' } })
})

test("xAI: a refused key is the service's fault, a bad voice the caller's", async () => {
  const signal = new AbortController().signal
  const ask = (status: number, error: string) =>
    xai('key', async () => Response.json({ error }, { status })).speak(
      { text: 'Hi', language: 'en', format: 'mp3' },
      signal,
    )
  await expect(ask(403, 'secret detail')).rejects.toMatchObject({
    kind: 'unavailable',
    message: 'xAI refused the API key.',
  })
  await expect(ask(404, "Voice 'x' not found")).rejects.toMatchObject({
    kind: 'invalid',
    message: "Voice 'x' not found",
  })
})

test.each([
  ['recording', 'audio/webm;codecs=opus', 'audio.webm'],
  ['recording', 'audio/mp4', 'audio.m4a'],
  ['note.ogg', 'audio/webm', 'note.ogg'],
])('xAI: a file named %s, of %s, goes as %s', async (name, type, sent) => {
  const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    expect(((init!.body as FormData).get('file') as File).name).toBe(sent)
    return Response.json({ text: 'Hello' })
  })
  await xai('key', fetch as typeof globalThis.fetch).transcribe!(
    {
      audio: new File(['audio'], name, { type }),
      language: 'en',
      keyterms: [],
    },
    new AbortController().signal,
  )
  expect(fetch).toHaveBeenCalledOnce()
})

test('lists voices, and refuses one no provider has', async () => {
  const { app, fake } = setup()
  const voices = await app.request('/v1/audio/voices', { headers: auth })
  expect(await voices.json()).toEqual([
    { id: 'eve', name: 'Eve', languages: ['en'] },
  ])
  const response = await app.request(
    '/v1/audio/speech',
    speech({ input: 'Hi', voice: 'nobody' }),
  )
  expect(response.status).toBe(400)
  expect(await response.json()).toEqual({
    error: { message: 'voice: use eve' },
  })
  expect(fake.speak).not.toHaveBeenCalled()
})
