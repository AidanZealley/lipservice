import { expect, test, vi } from 'vitest'
import { openai } from './openai.ts'

const signal = new AbortController().signal
const voices = [
  { id: 'deep-narrator', name: 'Deep Narrator', languages: ['en'] },
]

test('lists voices, and speaks in the first when none is named', async () => {
  const fetch = vi.fn(
    async (url: string | URL | Request, init?: RequestInit) =>
      String(url).endsWith('/audio/voices')
        ? Response.json(voices)
        : new Response(init?.body as string),
  )
  const gobsmith = openai({
    label: 'Gobsmith',
    url: 'http://box/v1',
    key: 'secret',
    fetch: fetch as typeof globalThis.fetch,
  })
  expect(await gobsmith.voices(signal)).toEqual(voices)
  const { audio, contentType } = await gobsmith.speak(
    { text: 'Hi', language: 'en', format: 'pcm' },
    signal,
  )
  expect(contentType).toBe('audio/pcm;rate=24000')
  expect(JSON.parse(await new Response(audio).text())).toEqual({
    input: 'Hi',
    voice: 'deep-narrator',
    response_format: 'pcm',
  })
  expect(fetch).toHaveBeenLastCalledWith(
    'http://box/v1/audio/speech',
    expect.objectContaining({ method: 'POST' }),
  )
  const headers = new Headers(fetch.mock.calls[0]![1]!.headers)
  expect(headers.get('authorization')).toBe('Bearer secret')
})

test('a machine that is asleep or gone is unavailable after 3 seconds', async () => {
  const hang = (_url: unknown, init?: RequestInit) =>
    new Promise<Response>((_, reject) =>
      init!.signal!.addEventListener('abort', () =>
        reject(init!.signal!.reason),
      ),
    )
  const gobsmith = openai({
    label: 'Gobsmith',
    url: 'http://box/v1',
    fetch: hang as typeof globalThis.fetch,
  })
  await expect(gobsmith.voices(signal)).rejects.toMatchObject({
    kind: 'unavailable',
    message: "Gobsmith couldn't be reached.",
  })
})

test('an unknown voice is the caller’s fault, in its own words', async () => {
  const gobsmith = openai({
    label: 'Gobsmith',
    url: 'http://box/v1',
    fetch: async () =>
      Response.json({ error: { message: 'No voice “x”.' } }, { status: 404 }),
  })
  await expect(
    gobsmith.speak(
      { text: 'Hi', voice: 'x', language: 'en', format: 'mp3' },
      signal,
    ),
  ).rejects.toMatchObject({ kind: 'invalid', message: 'No voice “x”.' })
})
