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
