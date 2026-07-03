# Autochat

Local web app that reads a YouTube livestream chat, translates messages, and shows them in a live browser feed.

## How it works

1. The server extracts a YouTube video ID from a URL.
2. It calls `videos.list` to find `liveStreamingDetails.activeLiveChatId`.
3. It polls `liveChatMessages.list` using YouTube's `pollingIntervalMillis`.
4. It translates message text with the provider from `.env`.
5. It streams translated messages to the browser with Server-Sent Events.

The server keeps one shared YouTube reader per video ID. Multiple browser clients subscribe to that shared reader, so opening the same stream in several tabs does not multiply YouTube Data API usage.

`YOUTUBE_READER=auto` uses the official YouTube Data API first, then falls back to an unofficial live-chat reader when the YouTube API quota is exhausted. Set `YOUTUBE_READER=unofficial` to avoid YouTube Data API usage entirely.

## Setup

```powershell
cd C:\Projects\crazy\autochat
copy .env.example .env
notepad .env
npm start
```

Open:

```text
http://localhost:5177
```

You can auto-start a stream by passing the livestream URL or video ID in the `url` query parameter:

```text
http://localhost:5177/?url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3DVIDEO_ID
```

## Sending chat messages

Reading chat only needs `YOUTUBE_API_KEY`, but writing messages into YouTube live chat requires a Google OAuth 2.0 Web application client.

Set these values in `.env`:

```text
YOUTUBE_OAUTH_CLIENT_ID=...
YOUTUBE_OAUTH_CLIENT_SECRET=...
YOUTUBE_OAUTH_REDIRECT_URI=https://ytc.xedoc.ru/api/auth/youtube/callback
```

For local development, add this redirect URI in Google Cloud too:

```text
http://localhost:5177/api/auth/youtube/callback
```

## Environment

`YOUTUBE_API_KEY` is required.

The default prototype translator is:

```text
TRANSLATE_PROVIDER=google-free
```

It uses a public Google Translate endpoint without a key. It is convenient for local testing, but not ideal for a production app.

For a local offline-ish option, use LibreTranslate:

```powershell
docker run -it -p 5000:5000 libretranslate/libretranslate
```

Then keep:

```text
TRANSLATE_PROVIDER=libretranslate
LIBRETRANSLATE_URL=http://localhost:5000
```

You can also use:

```text
TRANSLATE_PROVIDER=openai
OPENAI_API_KEY=...
```

or:

```text
TRANSLATE_PROVIDER=google
GOOGLE_TRANSLATE_API_KEY=...
```

## Notes

- The current MVP reads public chat with an API key. If YouTube returns `403 forbidden` for a specific stream, the next step is adding OAuth.
- `liveChatMessages.streamList` can reduce latency and quota use, but polling is simpler for the first version.
