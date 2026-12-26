# Privacy

August Trading is a **local-first** desktop/web app. Your journal, your charts and
your notebooks live on your machine. This document describes the places data does
leave it, and what never leaves at all.

Last reviewed: 2026-12-26. Up to six outbound paths exist: public market data, the AI
providers you configure, the GitHub update check, the keyless web search a model
can call, HTTPS tools you or a model authored, and (desktop only, opt-in) signed
requests to an exchange you explicitly connected — the last three only ever run
on something you approved.

## What never leaves your machine

- **Your trade journal and its outcomes** — stored locally, exported only when you
  ask for it (Settings → Data: back up / export / import).
- **Your notebooks** — the learned-skill files, your notes, and the doctrine the
  loop consolidates them into.
- **Your drawings on charts.**
- **Your API keys** — stored in app Preferences. On desktop they are encrypted at
  rest with the operating system's keychain (`safeStorage`); in the browser they
  are plaintext in your browser's local storage, which is why the app is meant to
  be run locally or on a machine you trust.
- **Your exchange API keys (desktop, opt-in)** — if you connect Bitget, Binance
  Futures, or OKX in Settings → Paper Trading, credentials are stored separately
  in `exchange-vault.json` encrypted via Windows DPAPI, never included in journal
  backups, and never accessible to AI models, desk tools, or MCP agents. Without
  adding a key, August makes zero authenticated exchange requests.

## What leaves your machine

### 1. Market data from Binance (public, read-only)

The app reads **public** market data to draw charts and compute indicators:

| Endpoint | Used for |
|---|---|
| `api.binance.com/api/v3/klines` | candles |
| `api.binance.com/api/v3/ticker/price` | spot price |
| `data-api.binance.vision/api/v3/*` | Binance's market-data-only host (fallback) |
| `fapi.binance.com/fapi/v1/premium` | funding rate, open interest basis |
| `stream.binance.com`, `fstream.binance.com` | live price/depth websockets |

These market-data requests carry **no API key, no signature, and no account information**.
They are the same requests any price widget on the web makes, and they reveal
nothing about you beyond an ordinary IP connection.

### 2. Your prompts and chart context, to the AI providers *you* configure

When you send a message, the app sends the model whatever that message needs in
order to answer it: your prompt, recent conversation history, and a
code-calculated market packet for the instrument you are looking at (current
price, candles, your drawings, any levels you have set).

**Those providers are third parties you choose in Settings → Providers.** For
example, if you configure OpenRouter, your prompts and market context are sent to
OpenRouter and onward to whichever model it routes to. That data is then subject
to *their* terms and retention policies, not this project's.

Practical consequences worth stating plainly:

- A prompt that contains a position, an entry or a plan is leaving your machine
  when you send it. Do not paste account numbers or anything you would not put
  in a chat window.
- This is why the app is local-first and why you should configure a provider you
  have chosen deliberately. Nothing is sent anywhere until you type a message and
  press send.

### 3. The update check

The app checks GitHub for a newer release. That is an ordinary HTTPS request to
GitHub carrying no personal data.

### 4. Web search, when a model asks for it

A seat can call the `web_search` desk tool. It queries **DuckDuckGo** without an
API key (`api.duckduckgo.com`, falling back to `html.duckduckgo.com`), so the
search query itself leaves your machine — it is composed by the model from your
prompt, so treat it like a message to a third party. No other part of your
journal, notebook or drawings travels with it.

### 5. HTTPS tools you or a model authored

`toolForge` lets a tool be authored in-app — by you, or proposed by a model and
then approved by you — that makes one HTTPS request to a host named in its URL
template. Those calls go to that third party and carry whatever parameters the
tool passes. An unapproved proposal never executes. The destination is validated
on every run: `https` only, private/loopback and cloud-metadata hosts refused,
and a redirect re-validated against the same rules rather than trusted because
the first request was.

### 6. Direct signed exchange requests (desktop only, opt-in)

If you explicitly add a Read + Trade API key in **Settings → Paper Trading → Real
exchanges**, the Rust desktop backend signs direct HTTPS requests (redirects
disabled, strict host allowlist) only to the venue you configured:
`api.bitget.com` (Bitget Live/Demo), `fapi.binance.com` / `demo-fapi.binance.com`
(Binance Futures Live/Demo), or `www.okx.com` (OKX Live/Demo). Requests fire only
when you click **Test & sync**, cancel an order, or complete the 2-step in-app
order approval (preview → single-use 60s token → confirm). AI models and MCP
agents have no code path to these commands.

## Analytics and tracking

There are none. No telemetry, no crash reporting, no usage analytics, no
third-party scripts. Everything that leaves the machine is one of the six paths
above: a public market-data request, a message you sent on purpose, the update
check, a search a model asked for, a tool you approved, or an exchange action you
explicitly triggered.

## Deleting your data

- **Everything of yours** is in the app's local storage. Deleting the app's data
  directory, or using the platform's "clear site data", removes it.
- **At a provider** — your prompts are not retrievable through this app. To
  delete conversation history held by a third-party provider, use that provider's
  own controls (most expose a data export and deletion request).

## Children

August Trading is not intended for anyone under 18, and it is not a financial
service. It does not provide investment advice, execute trades, or hold your
money. See the in-app notice: analysis and journaling only.

## Contact

This project is open source; issues and questions belong on the repository.
