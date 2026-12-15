# lipservice

Audio to text and text to audio, over one small HTTP API, so projects share one set of providers and keys. It's stateless: no sessions, devices or playback, and it keeps and logs neither audio nor text. Anything more, such as deciding when to speak, belongs to what calls it.

| Endpoint                        | Send                                                                                  | Get               |
| ------------------------------- | ------------------------------------------------------------------------------------- | ----------------- |
| `POST /v1/audio/transcriptions` | Multipart `file`, with optional `model`, `language`, `prompt` and repeated `keyterms` | `{ "text": "…" }` |
| `POST /v1/audio/speech`         | JSON `input`, with optional `model`, `voice`, `language`, `speed`, `response_format`  | Audio, streamed   |
| `GET /v1/audio/voices`          |                                                                                       | Voices, below     |
| `GET /health`                   |                                                                                       | `{ "ok": true }`  |

The shapes follow OpenAI's audio API. `keyterms`, names and jargon to favour, is OpenRouter's addition, sent as a part per term and spelled `keyterms` or `keyterms[]`. `prompt` is context about the recording, used by providers that take it; xAI doesn't. `model` names a provider, to use only that one; leave it out, or send `default`, to let lipservice choose. Formats are `mp3` (default), `wav` and `pcm`. Audio may be up to 25 MB and text up to 15,000 characters. Errors are `{ "error": { "message": "…" } }`.

Each caller has its own bearer token, whose name the log gives.

## Voices

`GET /v1/audio/voices` gives every provider's voices, asked for there and then, as `[{ "id": "deep-narrator", "name": "Deep Narrator", "languages": ["en"] }, …]`. lipservice keeps no list of its own: a voice a provider adds can be used at once, and the voices of a provider that's down are missing until it's back.

A request's `voice` goes to the first provider that lists it. If that provider doesn't answer, the next ones speak in their own default voice, so speech still comes out. A voice no provider lists, when they all answered, is refused with the list of valid ones. Without a `voice`, the first provider that answers speaks in its default voice.

## Home Assistant

lipservice speaks [Wyoming](https://github.com/OHF-Voice/wyoming), Home Assistant's protocol for speech services, when `LIPSERVICE_WYOMING_PORT` is set. It offers transcription and every provider's voices, which Home Assistant asks for again every 30 seconds in versions since August 2026, so new voices appear in its picker by themselves. Streamed replies are spoken a sentence at a time, starting as soon as the first is complete. A reply keeps the voice its first sentence was spoken in.

Wyoming has no authentication, so it listens on `LIPSERVICE_HOST`, loopback by default, and is shared with the tailnet alone by Tailscale:

```sh
tailscale serve --bg --tcp 10300 tcp://127.0.0.1:10300
```

In Home Assistant, add the Wyoming Protocol integration with this machine's tailnet IP and port 10300.

## Run

```sh
pnpm install
cp .env.example .env   # fill it in
pnpm start
```

It needs Node 24.19 or newer, which runs the TypeScript as it is. It listens on `127.0.0.1:4330`, and for Wyoming on the port `LIPSERVICE_WYOMING_PORT` gives.

To keep it running on Linux, `pnpm service:install` makes it a systemd user service: started now, restarted if it crashes, and started at login, or at boot with lingering on (`loginctl enable-linger`). Its logs are in `journalctl --user -u lipservice`. Run it again after moving the checkout or changing Node.

### Secrets from Infisical

The service can take secrets, such as `XAI_API_KEY`, from the prod environment of an [Infisical](https://infisical.com) project instead of `.env`. Each setting then lives in one place: secrets in Infisical, everything else in `.env`. Leave each secret out of `.env`; one left there is ignored.

1. In Infisical, add a machine identity with Universal Auth and read access to the project, and make it a client secret.
2. Put its details in `~/.config/lipservice/infisical.env`, readable by you alone (`chmod 600`):

   ```sh
   INFISICAL_UNIVERSAL_AUTH_CLIENT_ID=…
   INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET=…
   INFISICAL_PROJECT_ID=…
   INFISICAL_DOMAIN=http://127.0.0.1:8085
   ```

3. Run `pnpm service:install` again.

The service then starts through `scripts/with-infisical.sh`, which logs in as the identity and runs lipservice under `infisical run`. Secrets are fetched once, at start, and the CLI keeps only an encrypted offline copy, readable by this user alone, so a changed secret needs `systemctl --user restart lipservice`. While Infisical is down, as after a power cut, the service fails to start and systemd tries again every 10 seconds until it's up. Delete the file and install again to go back to `.env` alone.

## Providers

`LIPSERVICE_PROVIDERS` names the ones to use, in the order they're tried:

- **`xai`** speaks and transcribes, with `XAI_API_KEY`. Its voices are fixed in `src/providers/xai.ts`, since asking xAI would add a round trip before each request.
- **`gobsmith`** speaks, through `GOBSMITH_URL` and, if it needs one, `GOBSMITH_API_KEY`. It's the generic provider for OpenAI's audio API in `src/providers/openai.ts`, which also asks for voices at `GET /audio/voices`. One that takes more than 1.5 seconds to list them counts as down.

Each is a `Provider` in `src/providers/`, made in `src/main.ts`. `src/router.ts` chooses between them, and nothing else knows there's more than one. They're called with `fetch` because speech can then be passed on as it arrives.

## License

MIT
