import { serve } from '@hono/node-server'
import { z } from 'zod'
import { createApp } from './app.ts'
import { openai } from './providers/openai.ts'
import type { Provider } from './providers/provider.ts'
import { xai } from './providers/xai.ts'
import { createRouter } from './router.ts'
import { createWyomingServer } from './wyoming/server.ts'

const env = z
  .object({
    /** Which providers to use, in the order they're tried. */
    LIPSERVICE_PROVIDERS: z
      .string()
      .default('xai')
      .transform((value) => value.split(',').map((name) => name.trim())),
    XAI_API_KEY: z.string().optional(),
    /** Up to and including `/v1`. */
    GOBSMITH_URL: z.url().optional(),
    GOBSMITH_API_KEY: z.string().optional(),
    /** `name:token` pairs, separated by commas: one for each caller. */
    LIPSERVICE_TOKENS: z.string().transform((value, context) => {
      const tokens: Record<string, string> = {}
      for (const pair of value.split(',')) {
        const [name, token] = pair.trim().split(':')
        if (!name || !token || token.length < 32) {
          context.addIssue('needs name:token pairs, 32 characters or more each')
          return z.NEVER
        }
        tokens[token] = name
      }
      return tokens
    }),
    LIPSERVICE_HOST: z.string().default('127.0.0.1'),
    LIPSERVICE_PORT: z.coerce.number().int().default(4330),
    /** Wyoming, for Home Assistant, on the same host. Off when unset. */
    LIPSERVICE_WYOMING_PORT: z.coerce.number().int().optional(),
  })
  .parse(process.env)

/** Each provider lipservice knows, made from its settings. */
const known: Record<string, () => Provider> = {
  xai: () => xai(required('XAI_API_KEY', env.XAI_API_KEY)),
  gobsmith: () =>
    openai({
      label: 'Gobsmith',
      url: required('GOBSMITH_URL', env.GOBSMITH_URL).replace(/\/$/, ''),
      key: env.GOBSMITH_API_KEY,
    }),
}

const router = createRouter(
  Object.fromEntries(
    env.LIPSERVICE_PROVIDERS.map((name) => {
      if (!Object.hasOwn(known, name)) {
        throw new Error(
          `LIPSERVICE_PROVIDERS: ${name} isn't one of ${Object.keys(known).join(', ')}`,
        )
      }
      return [name, known[name]!()]
    }),
  ),
)

const log = (line: Record<string, unknown>) => console.log(JSON.stringify(line))

serve(
  {
    fetch: createApp({ router, tokens: env.LIPSERVICE_TOKENS, log }).fetch,
    hostname: env.LIPSERVICE_HOST,
    port: env.LIPSERVICE_PORT,
  },
  ({ address, port }) => console.log(`lipservice on http://${address}:${port}`),
)

if (env.LIPSERVICE_WYOMING_PORT) {
  createWyomingServer({ router, log }).listen(
    env.LIPSERVICE_WYOMING_PORT,
    env.LIPSERVICE_HOST,
    () =>
      console.log(
        `lipservice Wyoming on tcp://${env.LIPSERVICE_HOST}:${env.LIPSERVICE_WYOMING_PORT}`,
      ),
  )
}

function required(name: string, value: string | undefined) {
  if (!value) {
    throw new Error(`${name} is needed by a provider in LIPSERVICE_PROVIDERS.`)
  }
  return value
}
