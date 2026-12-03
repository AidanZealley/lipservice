import { createServer, type Socket } from 'node:net'
import { ProviderError, type Speech } from '../providers/provider.ts'
import { InvalidRequest, type Router } from '../router.ts'
import { decode, encode } from './protocol.ts'
import { sentences } from './sentences.ts'

export type WyomingOptions = {
  router: Router
  log?: (line: Record<string, unknown>) => void
}

type Send = (type: string, data?: object, payload?: Uint8Array) => void

/** Speech is asked for as `pcm`: signed 16-bit little-endian, mono. */
const WIDTH = 2
const CHANNELS = 1
const MAX_AUDIO_BYTES = 25 * 1024 * 1024
const TIMEOUT_MS = 120_000
/** What transcription is offered in. Its providers understand more. */
const TRANSCRIPTION_LANGUAGES = ['en']

/**
 * lipservice to Home Assistant over Wyoming: a TCP connection per request,
 * carrying events. It answers:
 *
 * - `describe` with `info`: every provider's voices, asked for now. Home
 *   Assistant asks again every 30 seconds, so it sees new voices by itself.
 * - `synthesize`, or `synthesize-start`, `-chunk`s and `-stop`, with one
 *   `audio-start`, `audio-chunk`s and `audio-stop` of `pcm`, then, when
 *   streamed, `synthesize-stopped`.
 * - `transcribe`, then `audio-start`, `audio-chunk`s and `audio-stop`, with
 *   `transcript`.
 *
 * Wyoming has no authentication: whatever reaches the port can use it.
 */
export function createWyomingServer({
  router,
  log = () => {},
}: WyomingOptions) {
  return createServer({ allowHalfOpen: true }, (socket) => {
    socket.on('error', () => {})
    void connection(socket, router, log).finally(() => socket.end())
  })
}

async function connection(
  socket: Socket,
  router: Router,
  log: NonNullable<WyomingOptions['log']>,
) {
  const gone = new AbortController()
  socket.once('close', () => gone.abort())
  // Ends the providers' work when Home Assistant goes away.
  const signal = AbortSignal.any([gone.signal, AbortSignal.timeout(TIMEOUT_MS)])

  const send: Send = (type, data = {}, payload) => {
    if (!socket.destroyed) {
      socket.write(encode({ type, data: { ...data }, payload }))
    }
  }

  /** Runs one request, logging how much and never what. */
  const serve = async (
    path: string,
    run: () => Promise<Record<string, unknown>>,
  ) => {
    const started = performance.now()
    let work: Record<string, unknown>
    try {
      work = await run()
    } catch (error) {
      work = { error: reason(error) }
      send('error', { text: work.error, code: path })
    }
    log({
      caller: 'wyoming',
      path,
      ms: Math.round(performance.now() - started),
      ...work,
    })
  }

  let streamed: Synthesis | undefined
  let recording:
    | { language: string; format: Format; audio: Uint8Array[]; bytes: number }
    | undefined

  try {
    for await (const { type, data, payload } of decode(socket)) {
      switch (type) {
        case 'describe':
          send('info', await info(router, signal))
          break

        case 'ping':
          send('pong', { text: data.text })
          break

        case 'synthesize':
          // Home Assistant sends this mid-stream too, for older services.
          if (streamed) {
            break
          }
          await serve('synthesize', () => {
            const synthesis = synthesize(router, data.voice, send, signal)
            synthesis.add(text(data.text))
            return synthesis.end()
          })
          send('audio-stop', { timestamp: null })
          break

        case 'synthesize-start':
          streamed = synthesize(router, data.voice, send, signal)
          break

        case 'synthesize-chunk':
          streamed?.add(text(data.text))
          break

        case 'synthesize-stop': {
          const synthesis = streamed
          streamed = undefined
          if (synthesis) {
            await serve('synthesize-stream', () => synthesis.end())
          }
          send('audio-stop', { timestamp: null })
          send('synthesize-stopped')
          break
        }

        case 'transcribe':
          recording = {
            language: bare(data.language) ?? 'en',
            // Home Assistant's, if no `audio-start` says otherwise.
            format: { rate: 16_000, width: 2, channels: 1 },
            audio: [],
            bytes: 0,
          }
          break

        case 'audio-start':
          if (recording) {
            const { rate, width, channels } = data
            if ([rate, width, channels].every(Number.isInteger)) {
              recording.format = { rate, width, channels } as Format
            }
          }
          break

        case 'audio-chunk':
          if (recording && payload && recording.bytes <= MAX_AUDIO_BYTES) {
            recording.audio.push(payload)
            recording.bytes += payload.length
          }
          break

        case 'audio-stop': {
          const heard = recording
          recording = undefined
          if (heard) {
            await serve('transcribe', async () => {
              if (heard.bytes > MAX_AUDIO_BYTES) {
                throw new InvalidRequest('Audio may be up to 25 MB.')
              }
              const { text, duration, provider } = await router.transcribe(
                {
                  audio: wav(Buffer.concat(heard.audio), heard.format),
                  language: heard.language,
                  keyterms: [],
                },
                signal,
              )
              send('transcript', { text })
              return { provider, bytes: heard.bytes, seconds: duration }
            })
          }
          break
        }
        // Anything else is for other kinds of service, and is ignored.
      }
    }
  } catch {
    // A broken connection or garbled stream: there's no one left to tell.
  }
}

async function info(router: Router, signal: AbortSignal) {
  const about = {
    attribution: { name: 'lipservice', url: '' },
    installed: true,
    version: null,
  }
  const voices = await router.voices(signal)
  return {
    asr: [
      {
        name: 'lipservice',
        description: 'lipservice transcription',
        ...about,
        models: [
          {
            name: 'default',
            description: 'lipservice',
            ...about,
            languages: TRANSCRIPTION_LANGUAGES,
          },
        ],
        supports_transcript_streaming: false,
      },
    ],
    tts: [
      {
        name: 'lipservice',
        description: 'lipservice speech',
        ...about,
        voices: voices.map(({ id, name, languages }) => ({
          name: id,
          description: name,
          ...about,
          languages,
        })),
        supports_synthesize_streaming: true,
      },
    ],
    handle: [],
    intent: [],
    wake: [],
    mic: [],
    snd: [],
  }
}

type Synthesis = ReturnType<typeof synthesize>

/**
 * One reply spoken a sentence at a time: each is asked for once it's
 * complete and while the one before plays, so audio starts before the text
 * is finished and plays without gaps. Sentences play in order, as one
 * stream of audio.
 */
function synthesize(
  router: Router,
  voice: unknown,
  send: Send,
  signal: AbortSignal,
) {
  const split = sentences()
  const input = split.writable.getWriter()
  const reader = split.readable.getReader()
  const name = voiceName(voice)
  const language =
    bare(
      typeof voice === 'object' && voice && 'language' in voice
        ? voice.language
        : undefined,
    ) ?? 'en'
  let characters = 0
  /** The first sentence's sample rate, once its audio has started. */
  let rate: number | undefined

  /**
   * The first sentence settles who speaks the reply, falling back if need
   * be; the rest go straight there. A reply keeps one voice, and a provider
   * that's down delays only its first sentence.
   */
  let speaker: { model?: string; voice?: string } = { voice: name }
  const next = async () => {
    const { done, value } = await reader.read()
    if (done) {
      return undefined
    }
    const speech = await router.speak(
      { text: value, ...speaker, language, format: 'pcm' },
      signal,
    )
    speaker = { model: speech.provider, voice: speech.voice }
    return speech
  }

  const play = async ({ audio, contentType }: Speech) => {
    // Home Assistant takes the format from the first `audio-start` alone.
    // Every provider's `pcm` is 24 kHz today; one that differed would need
    // resampling here.
    if (rate === undefined) {
      rate = Number(/rate=(\d+)/.exec(contentType)?.[1] ?? 24_000)
      send('audio-start', { rate, width: WIDTH, channels: CHANNELS })
    }
    const format = { rate, width: WIDTH, channels: CHANNELS }
    // Chunks hold whole samples, so an odd byte waits for the next one.
    let carry = new Uint8Array(0)
    for await (const chunk of audio) {
      const bytes = Buffer.concat([carry, chunk])
      const whole = bytes.length - (bytes.length % WIDTH)
      carry = bytes.subarray(whole)
      if (whole > 0) {
        send('audio-chunk', format, bytes.subarray(0, whole))
      }
    }
  }

  const spoken = (async () => {
    try {
      let speech = await next()
      while (speech) {
        const following = next()
        following.catch(() => {})
        await play(speech)
        speech = await following
      }
    } catch (error) {
      // Stops the text too, so `end` doesn't wait on it.
      await reader.cancel().catch(() => {})
      throw error
    }
  })()
  spoken.catch(() => {})

  return {
    add(text: string) {
      characters += text.length
      input.write(text).catch(() => {})
    },
    /** Once the last sentence has played. */
    async end() {
      await input.close().catch(() => {})
      await spoken
      return { provider: speaker.model, characters }
    },
  }
}

type Format = { rate: number; width: number; channels: number }

/** A WAV of raw samples, for providers that want a file. */
function wav(pcm: Buffer, { rate, width, channels }: Format) {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(rate, 24)
  header.writeUInt32LE(rate * channels * width, 28)
  header.writeUInt16LE(channels * width, 32)
  header.writeUInt16LE(width * 8, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcm.length, 40)
  return new File([header, pcm], 'audio.wav', { type: 'audio/wav' })
}

const text = (value: unknown) => (typeof value === 'string' ? value : '')

const voiceName = (voice: unknown) =>
  typeof voice === 'object' &&
  voice &&
  'name' in voice &&
  typeof voice.name === 'string' &&
  voice.name
    ? voice.name
    : undefined

/** `en` from `en`, `en-GB` or `en_GB`. */
const bare = (language: unknown) =>
  typeof language === 'string' && /^[a-z]{2,3}\b/i.test(language)
    ? language.slice(0, language.search(/[-_]|$/)).toLowerCase()
    : undefined

/** What Home Assistant is told went wrong. */
function reason(error: unknown) {
  if (error instanceof InvalidRequest || error instanceof ProviderError) {
    return error.message
  }
  if (error instanceof Error && error.name === 'TimeoutError') {
    return 'The provider took too long.'
  }
  if (!(error instanceof Error && error.name === 'AbortError')) {
    console.error(error)
  }
  return 'Something went wrong.'
}
