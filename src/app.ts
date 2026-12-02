import { Hono, type Context } from 'hono'
import { bearerAuth } from 'hono/bearer-auth'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import {
  ProviderError,
  SPEECH_FORMATS,
  type Provider,
} from './providers/provider.ts'

export type AppOptions = {
  /** By the name a request's `model` gives. */
  providers: Record<string, Provider>
  defaultProvider: string
  /** What callers authenticate with, and who each one is, for the log. */
  tokens: Record<string, string>
  log?: (line: Record<string, unknown>) => void
}

const MAX_AUDIO_BYTES = 25 * 1024 * 1024
const MAX_TEXT = 15_000
const TIMEOUT_MS = 120_000

const language = z.string().min(2).max(16).default('en')

const TranscriptionFields = z.object({
  file: z.instanceof(File).refine(({ size }) => size > 0, 'is empty'),
  model: z.string().optional(),
  language,
  prompt: z.string().max(2_000).optional(),
  keyterms: z.array(z.string().trim().min(1).max(100)).max(100),
})

const SpeechFields = z.object({
  input: z.string().trim().min(1).max(MAX_TEXT),
  model: z.string().optional(),
  voice: z.string().optional(),
  language,
  response_format: z.enum(SPEECH_FORMATS).default('mp3'),
  speed: z.number().min(0.7).max(1.5).optional(),
})

const STATUS = { invalid: 400, 'rate-limited': 429, unavailable: 502 } as const

/** A request this service itself refuses. */
class InvalidRequest extends Error {}

function parsed<T>(schema: z.ZodType<T>, value: unknown) {
  const result = schema.safeParse(value)
  if (!result.success) {
    const [issue] = result.error.issues
    throw new InvalidRequest(
      `${issue!.path.join('.') || 'body'}: ${issue!.message}`,
    )
  }
  return result.data
}

const fail = (
  c: Context,
  status: 400 | 401 | 413 | 429 | 500 | 502 | 504,
  message: string,
) => c.json({ error: { message } }, status)

/**
 * Audio to text and text to audio, in the shape of OpenAI's audio API.
 * Stateless: it keeps no audio, text or sessions, and logs neither.
 */
export function createApp({
  providers,
  defaultProvider,
  tokens,
  log = () => {},
}: AppOptions) {
  type Env = { Variables: { caller: string; work: Record<string, unknown> } }
  const app = new Hono<Env>()

  app.get('/health', (c) => c.json({ ok: true }))

  app.use(
    '/v1/*',
    bearerAuth({
      token: Object.keys(tokens),
      noAuthenticationHeader: {
        message: { error: { message: 'A token is required.' } },
      },
      invalidToken: {
        message: { error: { message: 'That token is unknown.' } },
      },
    }),
    // One line per request: how much, never what.
    async (c, next) => {
      const started = performance.now()
      c.set('work', {})
      await next()
      log({
        caller: tokens[c.req.header('authorization')!.slice('Bearer '.length)],
        path: c.req.path,
        status: c.res.status,
        ms: Math.round(performance.now() - started),
        ...c.get('work'),
      })
    },
  )

  const choose = (model: string | undefined) => {
    const name = !model || model === 'default' ? defaultProvider : model
    const provider = Object.hasOwn(providers, name)
      ? providers[name]
      : undefined
    if (!provider) {
      throw new InvalidRequest(
        `model: use default or ${Object.keys(providers).join(', ')}`,
      )
    }
    return { name, provider }
  }

  // Ends the provider's work when the caller goes away or it takes too long.
  const signalOf = (c: Context) =>
    AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(TIMEOUT_MS)])

  app.post(
    '/v1/audio/transcriptions',
    bodyLimit({
      // Room for the form around the audio.
      maxSize: MAX_AUDIO_BYTES + 64 * 1024,
      onError: (c) => fail(c, 413, 'Audio may be up to 25 MB.'),
    }),
    async (c) => {
      const form = await c.req.formData().catch(() => {
        throw new InvalidRequest('body: send multipart form data')
      })
      const { file, model, ...request } = parsed(TranscriptionFields, {
        file: form.get('file'),
        model: form.get('model') ?? undefined,
        language: form.get('language') ?? undefined,
        prompt: form.get('prompt') ?? undefined,
        // OpenRouter's spelling, either way: a part per term.
        keyterms: [...form.getAll('keyterms'), ...form.getAll('keyterms[]')],
      })
      const { name, provider } = choose(model)
      c.set('work', { provider: name, bytes: file.size })
      const { text, duration } = await provider.transcribe(
        { audio: file, ...request },
        signalOf(c),
      )
      c.set('work', { ...c.get('work'), seconds: duration })
      return c.json({ text })
    },
  )

  app.post(
    '/v1/audio/speech',
    bodyLimit({
      maxSize: 256 * 1024,
      onError: (c) => fail(c, 413, 'The text is too long.'),
    }),
    async (c) => {
      const { input, model, response_format, ...rest } = parsed(
        SpeechFields,
        await c.req.json().catch(() => undefined),
      )
      const { name, provider } = choose(model)
      c.set('work', { provider: name, characters: input.length })
      const { audio, contentType } = await provider.speak(
        { text: input, format: response_format, ...rest },
        signalOf(c),
      )
      return c.body(audio, 200, { 'content-type': contentType })
    },
  )

  app.onError((error, c) => {
    if (error instanceof InvalidRequest) {
      return fail(c, 400, error.message)
    }
    if (error instanceof ProviderError) {
      return fail(c, STATUS[error.kind], error.message)
    }
    if (error.name === 'TimeoutError') {
      return fail(c, 504, 'The provider took too long.')
    }
    // bearerAuth's refusals carry their own response.
    if ('getResponse' in error && typeof error.getResponse === 'function') {
      return error.getResponse()
    }
    if (error.name !== 'AbortError') {
      console.error(error)
    }
    return fail(c, 500, 'Something went wrong.')
  })

  return app
}
