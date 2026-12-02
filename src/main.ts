import { serve } from '@hono/node-server'
import { z } from 'zod'
import { createApp } from './app.ts'
import { xai } from './providers/xai.ts'

const env = z
  .object({
    XAI_API_KEY: z.string().min(1),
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
  })
  .parse(process.env)

const app = createApp({
  providers: { xai: xai(env.XAI_API_KEY) },
  defaultProvider: 'xai',
  tokens: env.LIPSERVICE_TOKENS,
  log: (line) => console.log(JSON.stringify(line)),
})

serve(
  {
    fetch: app.fetch,
    hostname: env.LIPSERVICE_HOST,
    port: env.LIPSERVICE_PORT,
  },
  ({ address, port }) => console.log(`lipservice on http://${address}:${port}`),
)
