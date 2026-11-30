# Montreal Toolkit — WeChat Mini Program

A WeChat mini program bundling four everyday tools for life in Montréal / Québec into one app with a four-tab bar:

| Tab | What it does | Backend |
|---|---|---|
| **ER Status** （急诊查询） | Live Québec emergency-room occupancy, sorted by distance from your current location or a postal code; adult / pediatric modes | Cloud function `erData` |
| **FQE Chess** (FQE 棋手） | Look up Fédération québécoise des échecs players by member number or name: ratings, tournament history, head-to-head records, opponents table | Cloud function `chessData` |
| **Ticket Book** （罚单本） | A local manager for City of Montréal parking tickets: save the statement number (typed or scanned from the ticket barcode) plus plate or offence date, then copy/call to pay on the official portal | None — on-device storage only |
| **TQ Tennis** （网球查询） | Look up Tennis Québec players by name or member ID: national rankings, career record, match history, head-to-head | Cloud function `tennisData` |

> Unofficial personal project. All data comes from public sources (below) and belongs to its operators; the source sites are authoritative.

## Data sources

- **ER:** Québec MSSS hourly open data, read through the Données Québec CKAN DataStore mirror. Postal-code geocoding is fully offline: `cloudfunctions/erData/fsa.js` bundles a representative point for all ~1,650 Canadian FSAs (GeoNames, CC BY 4.0), so no geocoding service is ever called.
- **Chess:** the FQE's public member pages (fqechecs.qc.ca). The chess tab is FQE-only by design — chess-math.org (CMA) is not reachable from Tencent Cloud egress.
- **Tennis:** Tennis Québec's public tournament site (tq.tournamentsoftware.com). Its TLS chain fails validation from Tencent Cloud egress, so `tennisData` retries without certificate verification **only** on certificate-chain errors, and only for this public read-only data.
- **Tickets:** the official portal's lookup sits behind an invisible reCAPTCHA, so an in-app lookup is not feasible; the tab is a local record keeper with a Luhn check on the 9-digit statement number, a one-tap copy of the portal link, and tap-to-call for the municipal court.

## Setup

You need your own WeChat mini program account — AppIDs and cloud environments are per-account.

1. Register a mini program at mp.weixin.qq.com and note your **AppID**.
2. Import this folder in WeChat DevTools; set your AppID in `project.config.json` (it ships with the placeholder `touristappid`).
3. Enable Cloud Development and create a cloud environment (the code uses your default environment; to pin one, set `CLOUD_ENV` in the root `config.js`).
4. Deploy the three cloud functions from `cloudfunctions/` (right-click each → Upload & deploy, cloud-install dependencies), then in the cloud console set each function's **timeout to 60 s** — the chess and tennis functions fetch and parse several pages per query.
5. Compile and preview. The ER tab also works without deployment: set `DEMO_MODE: true` in `pages/er/config.js` to browse a bundled data snapshot.

Notes:

- One AppID holds exactly one code package — that is why the four tools live in a single project.
- Before submitting for review, declare location collection in the backend privacy guide (the ER tab uses `wx.getLocation`), and note that a personal-subject mini program cannot pick the medical category.
- This public copy is sanitized: no preset players, no default queries, no demo snapshots for the chess/tennis tabs. The pages open empty with a hint.

## Structure

```
pages/er/        ER tab (+ its config.js and demo snapshot)
pages/chess/     FQE chess tab
pages/tickets/   Ticket book (local only)
pages/tennis/    TQ tennis tab
cloudfunctions/erData/      MSSS data + bundled FSA table
cloudfunctions/chessData/   FQE profile / tournaments / name search
cloudfunctions/tennisData/  TQ search / profile / rankings / H2H
```

## Privacy

The mini program has no accounts, no analytics and no server of its own. Lookups are sent to the public source sites listed above via the cloud functions. Ticket records never leave the device (`wx.storage`). Location is used only to sort ERs by distance.
