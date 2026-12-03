/**
 * Wyoming's framing, from https://github.com/rhasspy/wyoming: each event is
 * a line of JSON, then `data_length` bytes of JSON merged into its `data`,
 * then `payload_length` bytes of binary, such as audio.
 */
export type WyomingEvent = {
  type: string
  data: Record<string, unknown>
  payload?: Uint8Array
}

/** The protocol version this speaks, which every event states. */
const VERSION = '1.8.0'

/** More than any real event; a longer line is a broken or hostile peer. */
const MAX_HEADER = 64 * 1024
const MAX_BLOCK = 4 * 1024 * 1024

export function encode({ type, data, payload }: WyomingEvent): Uint8Array {
  const body = Buffer.from(JSON.stringify(data))
  const header = Buffer.from(
    JSON.stringify({
      type,
      version: VERSION,
      data_length: body.length,
      ...(payload && { payload_length: payload.length }),
    }) + '\n',
  )
  return Buffer.concat([header, body, ...(payload ? [payload] : [])])
}

export class ProtocolError extends Error {}

/** The events in a byte stream, such as a socket, in order. */
export async function* decode(
  source: AsyncIterable<Uint8Array>,
): AsyncGenerator<WyomingEvent> {
  const input = source[Symbol.asyncIterator]()
  let buffer = Buffer.alloc(0)
  /** Reads more; false at the end of the stream. */
  const more = async () => {
    const { done, value } = await input.next()
    if (done) {
      return false
    }
    buffer = Buffer.concat([buffer, value])
    return true
  }
  const take = async (length: number) => {
    if (length > MAX_BLOCK) {
      throw new ProtocolError('An event is too large.')
    }
    while (buffer.length < length) {
      if (!(await more())) {
        throw new ProtocolError('The stream ended inside an event.')
      }
    }
    const taken = buffer.subarray(0, length)
    buffer = buffer.subarray(length)
    return taken
  }

  while (true) {
    let end: number
    while ((end = buffer.indexOf(0x0a)) < 0) {
      if (buffer.length > MAX_HEADER) {
        throw new ProtocolError('An event header is too long.')
      }
      if (!(await more())) {
        if (buffer.length > 0) {
          throw new ProtocolError('The stream ended inside an event.')
        }
        return
      }
    }
    const line = buffer.subarray(0, end)
    buffer = buffer.subarray(end + 1)
    const header = parse(line)
    const data = { ...object(header.data) }
    if (typeof header.data_length === 'number' && header.data_length > 0) {
      Object.assign(data, object(parse(await take(header.data_length))))
    }
    const payload =
      typeof header.payload_length === 'number' && header.payload_length > 0
        ? new Uint8Array(await take(header.payload_length))
        : undefined
    if (typeof header.type !== 'string') {
      throw new ProtocolError('An event has no type.')
    }
    yield { type: header.type, data, ...(payload && { payload }) }
  }
}

function parse(bytes: Uint8Array): Record<string, unknown> {
  try {
    return object(JSON.parse(Buffer.from(bytes).toString('utf8')))
  } catch {
    throw new ProtocolError('An event is not JSON.')
  }
}

const object = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
