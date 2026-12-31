# Synthetic usage for Paseo

A Paseo usage source for Synthetic subscriptions. It reports quota data from Synthetic's [`GET /v2/quotas` endpoint](https://dev.synthetic.new/docs/synthetic/quotas).

## Install

```sh
paseo plugin install github:karrots/paseo-synthetic-usage-source
```

Requires Paseo 0.11.0 or later. Paseo 0.19+ honors the server’s `Retry-After` header for automatic refreshes. Provider instance discovery and balance pinning depend on host support.

## Credentials

For global usage, the source checks `PASEO_SYNTHETIC_API_KEY`, then `SYNTHETIC_API_KEY`, in the Paseo daemon environment. If neither variable is set, it looks for Synthetic credentials in OpenCode's local credential store. Environment variables take precedence.

For OpenCode agents using a `synthetic/` model and for configured OpenCode instances, the plugin looks up the profile’s own store using its home directory, `XDG_DATA_HOME`, and `OPENCODE_DB`. Daemon API keys apply only to global usage. A session without a usable store location returns no account.

The plugin prefers the explicitly active Synthetic login. If none is selected, it uses the newest migrated OpenCode login with an unset active flag. Explicitly inactive entries are skipped and prevent fallback to a stale legacy key. If the selected credential changes between discovery and refresh, the plugin stops the request until the next discovery.

For OpenCode credentials, the plugin reads `opencode.db` using Node's `node:sqlite` API when available and supports the legacy `auth.json` store. The OpenCode database is opened read-only. If the daemon runtime cannot load `node:sqlite`, set `PASEO_SYNTHETIC_API_KEY` in the daemon environment as a workaround.

## Usage data

The source displays one usage bar for weekly credits (`planWeeklyLimit`, or `weeklyTokenLimit` on older responses). Paseo shows the percentage used; the remaining percentage is its complement. The countdown estimates when credits will fully regenerate, assuming no further usage. It counts the refill ticks needed from `percentRemaining` and `nextRegenPercent`, starting at `nextRegenAt`, with Synthetic’s [documented 202-minute interval](https://synthetic.new/rate-limits). When the refill amount or next tick is unavailable, or credits are already full, no countdown is shown. Subscription, search, and free tool-call quotas do not add bars when weekly credits are available. If weekly credits are absent, the source falls back to one rolling five-hour or subscription bar. Synthetic may return an empty object when an account has no quota data; Paseo displays an unavailable state for that response.

When legacy weekly credits include amounts, the plugin reports dollar values or plain credits as a pinnable balance. Unrecognized amounts remain text. The rolling and subscription fallbacks each expose a separate request balance.

Only quota requests are sent to Synthetic. The API key is sent in the `Authorization: Bearer` header and is never included in the usage report or account identifier. Synthetic describes this API as under development, and an account without quota data can return an empty response.
