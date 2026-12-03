import { z } from 'zod'
import {
  ProviderError,
  type Provider,
  type SpeechRequest,
  type Voice,
} from './provider.ts'

export type OpenAIOptions = {
  /** What errors call it, such as `Gobsmith`. */
  label: string
  /** Up to and including `/v1`, such as `http://100.83.46.115:8790/v1`. */
  url: string
  key?: string
  fetch?: typeof globalThis.fetch
}

/**
 * A slow answer means the machine is asleep or gone. Voices are asked for
 * before speech in them, so this is also how long speech waits to fall back.
 */
const VOICES_TIMEOUT_MS = 1_500

const Voices = z.array(
  z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    languages: z.array(z.string()),
  }),
)

const CONTENT_TYPES: Record<SpeechRequest['format'], string> = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  // OpenAI's: 24 kHz, mono, signed 16-bit little-endian.
  pcm: 'audio/pcm;rate=24000',
}

/**
 * Speech from anything with OpenAI's audio API and a voice list at
 * `GET /audio/voices`, such as Gobsmith. It speaks; it doesn't transcribe.
 */
export function openai({
  label,
  url,
  key,
  fetch = globalThis.fetch,
}: OpenAIOptions): Provider {
  /** `patience`, when given, is how long it may take to answer. */
  const call = async (
    path: string,
    { signal, ...init }: RequestInit & { signal: AbortSignal },
    patience?: AbortSignal,
  ) => {
    const headers = new Headers(init.headers)
    if (key) {
      headers.set('authorization', `Bearer ${key}`)
    }
    let response: Response
    try {
      response = await fetch(`${url}${path}`, {
        ...init,
        headers,
        signal: patience ? AbortSignal.any([signal, patience]) : signal,
      })
    } catch (error) {
      if (signal.aborted) {
        throw error
      }
      throw new ProviderError('unavailable', `${label} couldn't be reached.`)
    }
    if (!response.ok) {
      throw await refusal(label, response)
    }
    return response
  }

  const voices = async (signal: AbortSignal): Promise<Voice[]> => {
    const response = await call(
      '/audio/voices',
      { signal },
      AbortSignal.timeout(VOICES_TIMEOUT_MS),
    )
    const list = Voices.safeParse(await response.json().catch(() => null))
    if (!list.success) {
      throw new ProviderError('unavailable', `${label} sent no voice list.`)
    }
    return list.data
  }

  return {
    voices,

    async speak({ text, voice, format, speed }, signal) {
      // Its default is the first voice it lists, so config names none.
      voice ??= (await voices(signal))[0]?.id
      if (!voice) {
        throw new ProviderError('unavailable', `${label} has no voices.`)
      }
      const response = await call('/audio/speech', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          input: text,
          voice,
          response_format: format,
          ...(speed !== undefined && { speed }),
        }),
        signal,
      })
      if (!response.body) {
        throw new ProviderError('unavailable', `${label} sent no audio.`)
      }
      return { audio: response.body, contentType: CONTENT_TYPES[format], voice }
    },
  }
}

async function refusal(label: string, response: Response) {
  const body = (await response.json().catch(() => undefined)) as
    { error?: { message?: unknown } } | undefined
  const message = body?.error?.message
  switch (response.status) {
    case 401:
    case 403:
      return new ProviderError('unavailable', `${label} refused the API key.`)
    case 429:
      return new ProviderError(
        'rate-limited',
        `${label} is rate limiting requests.`,
      )
  }
  return response.status < 500
    ? new ProviderError(
        'invalid',
        typeof message === 'string' ? message : `${label} refused the request.`,
      )
    : new ProviderError('unavailable', `${label} failed (${response.status}).`)
}
