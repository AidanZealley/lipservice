import { connect, type AddressInfo } from 'node:net'
import { afterEach, expect, test, vi } from 'vitest'
import { ProviderError, type Provider } from '../providers/provider.ts'
import { createRouter } from '../router.ts'
import { decode, encode, type WyomingEvent } from './protocol.ts'
import { sentences } from './sentences.ts'
import { createWyomingServer } from './server.ts'

const servers: { close(): void }[] = []
afterEach(() => servers.splice(0).forEach((server) => server.close()))

/** A Wyoming service in front of these providers, and a way to talk to it. */
async function serve(providers: Record<string, Provider>) {
  const log = vi.fn()
  const server = createWyomingServer({ router: createRouter(providers), log })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo

  /** A connection, as Home Assistant opens one for each request. */
  const open = async () => {
    const socket = connect(port, '127.0.0.1')
    await new Promise((resolve) => socket.once('connect', resolve))
    servers.push({ close: () => socket.destroy() })
    const events = decode(socket)
    return {
      send: (type: string, data: object = {}, payload?: Uint8Array) =>
        socket.write(encode({ type, data: { ...data }, payload })),
      /** Every event until one of this type, inclusive. */
      async until(type: string) {
        const seen: WyomingEvent[] = []
        // Not `for await`, which would end the events when it returns.
        for (let next = await events.next(); !next.done;) {
          seen.push(next.value)
          if (next.value.type === type) {
            return seen
          }
          next = await events.next()
        }
        throw new Error(`The connection closed before ${type}.`)
      },
    }
  }
  return { open, log }
}

const bytes = (text: string) => new TextEncoder().encode(text)

/** Speaks each sentence as its text, in two chunks: one odd, one even. */
function speaker(voices: string[] = ['eve']): Provider {
  return {
    voices: async () =>
      voices.map((id) => ({ id, name: id.toUpperCase(), languages: ['en'] })),
    speak: vi.fn(async ({ text, voice }) => ({
      audio: ReadableStream.from([
        bytes(text.slice(0, 1)),
        bytes(text.slice(1)),
      ]),
      contentType: 'audio/pcm;rate=24000',
      voice: voice ?? voices[0]!,
    })),
  }
}

test('frames survive being split anywhere and merges both kinds of data', async () => {
  const event = encode({
    type: 'audio-chunk',
    data: { rate: 16_000 },
    payload: bytes('ab'),
  })
  const inline = bytes('{"type":"transcribe","data":{"language":"en"}}\n')
  const all = new Uint8Array([...inline, ...event])
  const split = ReadableStream.from(
    [...all].map((byte) => new Uint8Array([byte])),
  )
  const events = []
  for await (const decoded of decode(split)) {
    events.push(decoded)
  }
  expect(events).toEqual([
    { type: 'transcribe', data: { language: 'en' } },
    { type: 'audio-chunk', data: { rate: 16_000 }, payload: bytes('ab') },
  ])
})

test('splits text into sentences as soon as each is complete', async () => {
  const split = sentences()
  const writer = split.writable.getWriter()
  const reader = split.readable.getReader()
  void writer.write('The heater is o')
  void writer.write('n. It turns off at 11')
  expect((await reader.read()).value).toBe('The heater is on.')
  void writer.write('.30 tonight. ')
  expect((await reader.read()).value).toBe('It turns off at 11.30 tonight.')
  void writer.write('Bye')
  void writer.close()
  expect((await reader.read()).value).toBe('Bye')
  expect((await reader.read()).done).toBe(true)
})

test('describes the voices every provider has now', async () => {
  const { open } = await serve({
    a: speaker(['eve']),
    b: {
      ...speaker(),
      voices: async () => Promise.reject(new Error('asleep')),
    },
  })
  const client = await open()
  client.send('describe')
  const [info] = await client.until('info')
  const tts = (
    info!.data.tts as {
      voices: unknown[]
      supports_synthesize_streaming: boolean
    }[]
  )[0]!
  expect(tts.supports_synthesize_streaming).toBe(true)
  expect(tts.voices).toEqual([
    expect.objectContaining({
      name: 'eve',
      description: 'EVE',
      languages: ['en'],
    }),
  ])
  expect(info!.data.asr).toEqual([
    expect.objectContaining({
      models: [expect.objectContaining({ name: 'default', languages: ['en'] })],
    }),
  ])
})

test('streams a reply a sentence at a time, as one stream of audio', async () => {
  const provider = speaker(['eve'])
  const { open, log } = await serve({ a: provider })
  const client = await open()
  client.send('synthesize-start', { voice: { name: 'eve' } })
  client.send('synthesize-chunk', { text: 'Hello there. How' })
  // The first sentence is spoken before the rest of the text arrives.
  const first = await client.until('audio-chunk')
  expect(first.map(({ type }) => type)).toEqual(['audio-start', 'audio-chunk'])
  expect(first[0]!.data).toMatchObject({ rate: 24_000, width: 2, channels: 1 })

  client.send('synthesize-chunk', { text: ' are you?' })
  // Sent for older services; ignored while streaming.
  client.send('synthesize', { text: 'Hello there. How are you?' })
  client.send('synthesize-stop')
  const rest = await client.until('synthesize-stopped')
  expect(rest.map(({ type }) => type)).toEqual([
    'audio-chunk',
    'audio-stop',
    'synthesize-stopped',
  ])
  const audio = [...first, ...rest].flatMap(({ payload }) =>
    payload ? [...payload] : [],
  )
  // Whole 16-bit samples only, in order.
  expect(new TextDecoder().decode(new Uint8Array(audio))).toBe(
    'Hello there.How are you?',
  )
  expect(provider.speak).toHaveBeenCalledTimes(2)
  expect(log).toHaveBeenCalledWith(
    expect.objectContaining({
      path: 'synthesize-stream',
      provider: 'a',
      characters: 25,
    }),
  )
})

test('speaks plain synthesize, and says what went wrong', async () => {
  const { open } = await serve({ a: speaker(['eve']) })
  const client = await open()
  client.send('synthesize', { text: 'Hi.', voice: { name: 'eve' } })
  expect((await client.until('audio-stop')).map(({ type }) => type)).toEqual([
    'audio-start',
    'audio-chunk',
    'audio-stop',
  ])

  const again = await open()
  again.send('synthesize', { text: 'Hi.', voice: { name: 'nobody' } })
  const [error] = await again.until('error')
  expect(error!.data.text).toBe('voice: use eve')
})

test('transcribes audio, sent as a WAV', async () => {
  const transcribe = vi.fn(async ({ audio }: { audio: File }) => ({
    text: `${audio.type} of ${audio.size} bytes`,
  }))
  const { open } = await serve({ a: { ...speaker(), transcribe } })
  const client = await open()
  client.send('transcribe', { language: 'en-GB' })
  client.send('audio-start', { rate: 16_000, width: 2, channels: 1 })
  client.send(
    'audio-chunk',
    { rate: 16_000, width: 2, channels: 1 },
    new Uint8Array(320),
  )
  client.send(
    'audio-chunk',
    { rate: 16_000, width: 2, channels: 1 },
    new Uint8Array(320),
  )
  client.send('audio-stop')
  const [transcript] = await client.until('transcript')
  expect(transcript!.data.text).toBe('audio/wav of 684 bytes')
  expect(transcribe).toHaveBeenCalledWith(
    expect.objectContaining({ language: 'en' }),
    expect.any(AbortSignal),
  )
})

test('a reply that fell back stays with the voice it fell back to', async () => {
  const asleep = {
    ...speaker(['deep-narrator']),
    speak: vi.fn(async () => {
      throw new ProviderError('unavailable', 'Asleep')
    }),
  }
  const awake = speaker(['eve'])
  const { open } = await serve({ asleep, awake })
  const client = await open()
  client.send('synthesize-start', { voice: { name: 'deep-narrator' } })
  client.send('synthesize-chunk', { text: 'One. Two. Three.' })
  client.send('synthesize-stop')
  await client.until('synthesize-stopped')
  expect(asleep.speak).toHaveBeenCalledOnce()
  expect(vi.mocked(awake.speak).mock.calls.map(([{ voice }]) => voice)).toEqual(
    [undefined, 'eve', 'eve'],
  )
})
