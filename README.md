# Exchangeor

A currency converter for every ISO 4217 currency in circulation (~160), with
live quotes from **Yahoo Finance** or **Google Finance**.

- Convert any amount between any two currencies, with a swap button.
- Choose Yahoo Finance or Google Finance as the quote source.
- Pairs a provider doesn't list directly are crossed through USD automatically
  (e.g. `NPR → PEN` = `USD→PEN / USD→NPR`).
- Rate history chart (5D to Max), from Yahoo Finance.
- "All currencies" table: one base against every other currency, searchable;
  click a row to convert to it.
- No dependencies: Python 3.9+ standard library and plain HTML/JS.

## Run

```bash
python3 server.py            # then open http://localhost:8000
python3 server.py --port 9000 --host 0.0.0.0
```

The browser can't call Yahoo/Google directly (CORS), so `server.py` fetches
the quotes, caches them for 60 seconds, and serves the page plus a JSON API:

| Endpoint | Example |
| --- | --- |
| `GET /api/currencies` | list of `{code, name}` |
| `GET /api/convert` | `?from=USD&to=EUR&amount=100&source=yahoo` |
| `GET /api/rates` | `?base=EUR&source=google`: every currency vs `base` |
| `GET /api/history` | `?from=USD&to=JPY&range=1y` (`5d 1mo 3mo 6mo 1y 5y max`) |

## GitHub Pages

GitHub Pages only serves static files, so the site there works from snapshots:
`.github/workflows/pages.yml` runs every hour, runs `scripts/build_site.py`
(which fetches every currency's USD quote from Yahoo and Google, plus Yahoo
history, into `data/*.json`), and deploys the page. The page notices there is no
`/api` and reads those files instead, computing cross rates in the browser.

One-time setup: **Settings → Pages → Build and deployment → Source: GitHub
Actions**, then re-run the workflow (Actions → Deploy to GitHub Pages → Run
workflow). The site will be at `https://<user>.github.io/Exchangeor/`.

To preview the static build locally: `python3 scripts/build_site.py _site`
and serve `_site` with any static file server.

## Android app (APK)

`android/` is a small native app that shows the same page in a WebView and
gives it a native HTTP bridge, so the app fetches **live** quotes straight
from Yahoo/Google (no server, no hourly snapshots). The quote logic is the
JavaScript port in `static/live.js`; keep it in step with `server.py`.

`.github/workflows/android.yml` builds the APK on every change to `android/` or
`static/` and publishes it as the `android-latest` release:

**Download:** `https://github.com/EitanAi-git/Exchangeor/releases/latest/download/Exchangeor.apk`

Open it on the phone and allow installing from that source when Android asks.
Requires Android 8 or newer.

### Signing key (recommended)

Android only installs an update over an existing app if both are signed with
the same key. Without a key of your own, each build is signed with a new debug
key, so you must uninstall the old app first. To fix that once:

```bash
keytool -genkeypair -v -keystore exchangeor.jks -alias exchangeor \
  -keyalg RSA -keysize 2048 -validity 10000
base64 -w0 exchangeor.jks   # copy the output
```

Then add repository secrets (Settings → Secrets and variables → Actions):
`KEYSTORE_BASE64` (the base64 output), `KEYSTORE_PASSWORD`, `KEY_ALIAS`
(`exchangeor`) and `KEY_PASSWORD`. Keep `exchangeor.jks` safe and never commit it.

To build locally with the Android SDK installed: `cd android && ./gradlew assembleRelease`.

## Notes

- Data comes from Yahoo's public chart endpoint and from parsing Google
  Finance quote pages. Neither is an official API, so they can change or
  rate-limit without notice. Don't rely on them for trading.
- A few currencies (e.g. sanctioned or pegged ones) may not be quoted by a
  provider; the app says so rather than showing a wrong number.

## Tests

```bash
python3 -m unittest discover -s tests -v
```

The tests mock the network, so they run offline.
