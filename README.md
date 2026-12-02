# lipservice

Audio to text and text to audio, over one small HTTP API, so projects share one set of providers and keys. It's stateless: no sessions, devices or playback, and it keeps and logs neither audio nor text. Anything more, such as deciding when to speak, belongs to what calls it.

| Endpoint                        | Send                                                                                  | Get               |
| ------------------------------- | ------------------------------------------------------------------------------------- | ----------------- |
| `POST /v1/audio/transcriptions` | Multipart `file`, with optional `model`, `language`, `prompt` and repeated `keyterms` | `{ "text": "…" }` |
| `POST /v1/audio/speech`         | JSON `input`, with optional `model`, `voice`, `language`, `speed`, `response_format`  | Audio, streamed   |
| `GET /health`                   |                                                                                       | `{ "ok": true }`  |

The shapes follow OpenAI's audio API. `keyterms`, names and jargon to favour, is OpenRouter's addition, sent as a part per term and spelled `keyterms` or `keyterms[]`. `prompt` is context about the recording, used by providers that take it; xAI doesn't. `model` names a provider; leave it out, or send `default`, for the default. Formats are `mp3` (default), `wav` and `pcm`. Audio may be up to 25 MB and text up to 15,000 characters. Errors are `{ "error": { "message": "…" } }`.

Each caller has its own bearer token, whose name the log gives.

## Run

```sh
pnpm install
cp .env.example .env   # fill it in
pnpm start
```

It needs Node 24.19 or newer, which runs the TypeScript as it is. It listens on `127.0.0.1:4330`.

To keep it running on Linux, `pnpm service:install` makes it a systemd user service: started now, restarted if it crashes, and started at login, or at boot with lingering on (`loginctl enable-linger`). Its logs are in `journalctl --user -u lipservice`. Run it again after moving the checkout or changing Node.

## Providers

xAI is the only one. Each is a `Provider` in `src/providers/`, named in `src/main.ts`; nothing else knows which are in use. xAI is called with `fetch` because its speech can then be passed on as it arrives.

## License

MIT
