import { z } from 'zod'
import {
  ProviderError,
  type Provider,
  type SpeechRequest,
  type Voice,
} from './provider.ts'

const BASE = 'https://api.x.ai/v1'
const DEFAULT_VOICE = 'eve'

/** What xAI says every voice speaks. */
const LANGUAGES =
  'en ar-EG ar-SA ar-AE bn zh fr de hi id it ja ko pt-BR pt-PT ru es-MX es-ES tr vi'.split(
    ' ',
  )

/**
 * xAI's voices, as `GET /v1/tts/voices` gave them in December 2026. Fixed
 * here rather than asked for, which would put a round trip to xAI before
 * every voiced request; its list rarely changes.
 */
const VOICES: Voice[] =
  'altair ara atlas aurora carina castor celeste cosmo eve helios helix iris kepler leo liora lumen luna lux naksh orion perseus rex rigel sal sirius ursa zagan zenith'
    .split(' ')
    .map((id) => ({
      id,
      name: id[0]!.toUpperCase() + id.slice(1),
      languages: LANGUAGES,
    }))

const Transcript = z.object({
  text: z.string(),
  duration: z.number().optional(),
})

const CONTENT_TYPES: Record<SpeechRequest['format'], string> = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  // xAI's default: 24 kHz, mono, signed 16-bit little-endian.
  pcm: 'audio/pcm;rate=24000',
}

export function xai(key: string, fetch = globalThis.fetch): Provider {
  const post = async (path: string, init: RequestInit) => {
    const headers = new Headers(init.headers)
    headers.set('authorization', `Bearer ${key}`)
    let response: Response
    try {
      response = await fetch(`${BASE}${path}`, {
        ...init,
        method: 'POST',
        headers,
      })
    } catch (error) {
      if (init.signal?.aborted) {
        throw error
      }
      throw new ProviderError('unavailable', "xAI couldn't be reached.")
    }
    if (!response.ok) {
      throw await refusal(response)
    }
    return response
  }

  return {
    voices: async () => VOICES,

    // xAI takes no context, so a prompt goes unused; keyterms do its job.
    async transcribe({ audio, language, keyterms }, signal) {
      const body = new FormData()
      body.set('format', 'true')
      body.set('language', language)
      body.set('filler_words', 'false')
      for (const term of keyterms) {
        body.append('keyterm', term)
      }
      body.set('file', new Blob([audio]), fileName(audio))
      const response = await post('/stt', { body, signal })
      const transcript = Transcript.safeParse(await response.json())
      if (!transcript.success) {
        throw new ProviderError('unavailable', 'xAI sent no transcript.')
      }
      return transcript.data
    },

    async speak(
      { text, voice = DEFAULT_VOICE, language, format, speed },
      signal,
    ) {
      const response = await post('/tts', {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          text,
          voice_id: voice,
          language,
          output_format: { codec: format },
          ...(speed !== undefined && { speed }),
        }),
        signal,
      })
      if (!response.body) {
        throw new ProviderError('unavailable', 'xAI sent no audio.')
      }
      return { audio: response.body, contentType: CONTENT_TYPES[format], voice }
    },
  }
}

const EXTENSIONS: Record<string, string> = {
  'audio/webm': 'webm',
  'audio/mp4': 'm4a',
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
}

/**
 * xAI tells a recording's format from its name, and refuses some, such as
 * WebM, without one. Recorders give a type, such as `audio/webm;codecs=opus`,
 * rather than a name.
 */
function fileName({ name, type }: File) {
  const extension = EXTENSIONS[type.split(';')[0]!.trim()]
  return /\.\w+$/.test(name) || !extension ? name : `audio.${extension}`
}

/**
 * Why xAI refused. What's wrong with the caller's own request, such as an
 * unknown voice, is worth repeating; a bad key is this service's problem.
 */
async function refusal(response: Response) {
  const body = (await response.json().catch(() => undefined)) as
    { error?: unknown } | undefined
  const message = typeof body?.error === 'string' ? body.error : undefined
  switch (response.status) {
    case 401:
    case 403:
      return new ProviderError('unavailable', 'xAI refused the API key.')
    case 402:
      return new ProviderError('unavailable', 'The xAI account needs credit.')
    case 429:
      return new ProviderError('rate-limited', 'xAI is rate limiting requests.')
  }
  return response.status < 500
    ? new ProviderError('invalid', message ?? 'xAI refused the request.')
    : new ProviderError('unavailable', `xAI failed (${response.status}).`)
}
