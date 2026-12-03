const segmenter = new Intl.Segmenter('en', { granularity: 'sentence' })

/** Ends a sentence when nothing more could join it: `. `, `?" `, `!) `… */
const ENDED = /[.!?…]["'”’)\]]*\s+$/u

/**
 * Text arriving in pieces, such as a reply as it's written, out as whole
 * sentences, each as soon as it's complete, so speaking can start before
 * the text is finished. What's left at the end comes out last.
 */
export function sentences() {
  let pending = ''
  return new TransformStream<string, string>({
    transform(text, output) {
      const parts = [...segmenter.segment(pending + text)].map(
        ({ segment }) => segment,
      )
      // The last part may still be growing, unless it visibly ended.
      pending = ENDED.test(parts.at(-1) ?? '') ? '' : (parts.pop() ?? '')
      for (const part of parts) {
        if (part.trim()) {
          output.enqueue(part.trim())
        }
      }
    },
    flush(output) {
      if (pending.trim()) {
        output.enqueue(pending.trim())
      }
    },
  })
}
