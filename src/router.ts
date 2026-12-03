import {
  ProviderError,
  type Provider,
  type Speech,
  type SpeechRequest,
  type Transcription,
  type TranscriptionRequest,
  type Voice,
} from './providers/provider.ts'

/** A request this service itself refuses. */
export class InvalidRequest extends Error {}

/** Which provider a request asks for: `default`, or left out, means any. */
type Choice = { model?: string }

/**
 * Which provider serves each request. The only part that knows there is
 * more than one, and the only one that falls back.
 *
 * It remembers nothing: voices are asked for when they matter, so a voice a
 * provider adds is usable at once, and one whose provider is down is simply
 * missing. Providers are tried in the order given.
 *
 * - **Speech with a voice** goes to the first provider that lists it. If
 *   that provider fails to answer, or didn't answer the voice list, the next
 *   ones speak in their own default voice instead. A voice no provider lists,
 *   when all of them answered, is refused.
 * - **Speech without one**, and transcription, go to the first provider
 *   that answers.
 * - Only an unavailable provider is passed over. A refused request is the
 *   caller's to fix, so it's reported, not retried elsewhere.
 * - A `model` naming a provider pins the request to it, with no fallback.
 */
export function createRouter(providers: Record<string, Provider>) {
  const names = Object.keys(providers)

  const pinned = (model: string | undefined) => {
    if (!model || model === 'default') {
      return undefined
    }
    if (!Object.hasOwn(providers, model)) {
      throw new InvalidRequest(`model: use default or ${names.join(', ')}`)
    }
    return model
  }

  /** Each attempt in turn, until one isn't unavailable. */
  const first = async <T>(attempts: (() => Promise<T>)[]): Promise<T> => {
    let failure: unknown
    for (const attempt of attempts) {
      try {
        return await attempt()
      } catch (error) {
        if (!(error instanceof ProviderError && error.kind === 'unavailable')) {
          throw error
        }
        failure ??= error
      }
    }
    throw (
      failure ?? new ProviderError('unavailable', 'No provider can do that.')
    )
  }

  /** Every provider's voices, asked for at once: none from one that's down. */
  const ask = (signal: AbortSignal) =>
    names.map((name) => providers[name]!.voices(signal).catch(() => undefined))

  return {
    /** The first provider to list an id has that voice. */
    async voices(signal: AbortSignal): Promise<Voice[]> {
      const lists = await Promise.all(ask(signal))
      signal.throwIfAborted()
      const voices = new Map<string, Voice>()
      for (const voice of lists.flat()) {
        if (voice && !voices.has(voice.id)) {
          voices.set(voice.id, voice)
        }
      }
      return [...voices.values()]
    },

    async speak(
      { model, ...request }: SpeechRequest & Choice,
      signal: AbortSignal,
    ): Promise<Speech & { provider: string }> {
      const speak = (provider: string, voice: string | undefined) => () =>
        providers[provider]!.speak({ ...request, voice }, signal).then(
          (speech) => ({ ...speech, provider }),
        )
      const only = pinned(model)
      if (only) {
        return speak(only, request.voice)()
      }
      if (!request.voice) {
        return first(names.map((name) => speak(name, undefined)))
      }
      // In order, so the voice's provider is known as soon as it answers,
      // without waiting for any slower one after it.
      const lists = ask(signal)
      let owner = -1
      for (const [index, list] of lists.entries()) {
        if ((await list)?.some(({ id }) => id === request.voice)) {
          owner = index
          break
        }
      }
      if (owner < 0) {
        const answered = await Promise.all(lists)
        if (answered.every(Boolean)) {
          const ids = new Set(answered.flat().map((voice) => voice!.id))
          throw new InvalidRequest(`voice: use ${[...ids].join(', ')}`)
        }
      }
      // The voice's own provider, then the rest in order in their defaults.
      const fallbacks = names.flatMap((name, index) =>
        index === owner
          ? []
          : [
              async () => {
                // One that didn't answer for its voices won't for speech.
                if (!(await lists[index])) {
                  throw new ProviderError('unavailable', `${name} is down.`)
                }
                return speak(name, undefined)()
              },
            ],
      )
      return first([
        ...(owner >= 0 ? [speak(names[owner]!, request.voice)] : []),
        ...fallbacks,
      ])
    },

    async transcribe(
      { model, ...request }: TranscriptionRequest & Choice,
      signal: AbortSignal,
    ): Promise<Transcription & { provider: string }> {
      const only = pinned(model)
      const able = (only ? [only] : names).filter(
        (name) => providers[name]!.transcribe,
      )
      if (only && able.length === 0) {
        throw new InvalidRequest(`model: ${only} doesn't transcribe`)
      }
      return first(
        able.map(
          (name) => () =>
            providers[name]!.transcribe!(request, signal).then(
              (transcription) => ({ ...transcription, provider: name }),
            ),
        ),
      )
    },
  }
}

export type Router = ReturnType<typeof createRouter>
