/**
 * What every speech provider does. Anything particular to one, such as its
 * URLs and field names, stays in its own file here.
 */
export type Provider = {
  /** Left out by providers that only speak. */
  transcribe?(
    request: TranscriptionRequest,
    signal: AbortSignal,
  ): Promise<Transcription>
  speak(request: SpeechRequest, signal: AbortSignal): Promise<Speech>
  /** The voices it has now. Asked each time, never remembered. */
  voices(signal: AbortSignal): Promise<Voice[]>
}

/** In the shape `GET /v1/audio/voices` gives, which Gobsmith's matches. */
export type Voice = {
  /** Permanent, and what a request's `voice` names. */
  id: string
  name: string
  /** Bare language tags, such as `en`. */
  languages: string[]
}

export type TranscriptionRequest = {
  audio: File
  /** A bare language tag, such as `en`. */
  language: string
  /** What the recording is about, for providers that take context. */
  prompt?: string
  /** Names and jargon the provider should favour. */
  keyterms: string[]
}

export type Transcription = {
  text: string
  /** The audio's length in seconds, if the provider says. */
  duration?: number
}

export const SPEECH_FORMATS = ['mp3', 'wav', 'pcm'] as const

export type SpeechRequest = {
  text: string
  /** The provider's default when left out. */
  voice?: string
  language: string
  format: (typeof SPEECH_FORMATS)[number]
  /** 1 is the voice's normal pace. */
  speed?: number
}

export type Speech = {
  /** Audio as the provider makes it, not buffered. */
  audio: ReadableStream<Uint8Array>
  /** With the sample rate for `pcm`, such as `audio/pcm;rate=24000`. */
  contentType: string
  /** The voice that spoke, which is the provider's default if none was asked for. */
  voice: string
}

/** Why a provider refused or failed, as the API reports it. */
export class ProviderError extends Error {
  readonly kind: 'invalid' | 'rate-limited' | 'unavailable'

  constructor(kind: ProviderError['kind'], message: string) {
    super(message)
    this.kind = kind
  }
}
