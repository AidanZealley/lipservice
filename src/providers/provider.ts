/**
 * What every speech provider does. Anything particular to one, such as its
 * URLs and field names, stays in its own file here.
 */
export type Provider = {
  transcribe(
    request: TranscriptionRequest,
    signal: AbortSignal,
  ): Promise<Transcription>
  speak(request: SpeechRequest, signal: AbortSignal): Promise<Speech>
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
  contentType: string
}

/** Why a provider refused or failed, as the API reports it. */
export class ProviderError extends Error {
  readonly kind: 'invalid' | 'rate-limited' | 'unavailable'

  constructor(kind: ProviderError['kind'], message: string) {
    super(message)
    this.kind = kind
  }
}
