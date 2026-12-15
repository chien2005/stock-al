# V13 — CANONICAL DATA CONTRACT & SOURCE CAPABILITY MATRIX

- **Schema Version:** `v13.0`
- **Internal Time Standard:** UTC Unix epoch milliseconds (`number`); Display timezone: `Asia/Ho_Chi_Minh`.
- **Causal Rule:** No downstream feature, zone, regime, or decision may read any `MarketEvent` before `asOfMs >= event.availableTs`.

---

## 1. Canonical `MarketEvent` Schema

```json
{
  "schemaVersion": "v13.0",
  "source": "VPS_SNAPSHOT | SSI_MATCHED_FLOW | VPS_VN30_INDEX | VPS_PILLARS | OI_FEED | ENTRADE_OMS | SYNTHETIC_FIXTURE",
  "instrumentId": "41I1GC000",
  "chartAlias": "VN30F1M",
  "sessionId": "2026-12-15-AM",
  "eventType": "TRADE | BOOK_SNAPSHOT | BOOK_DELTA | INDEX | OI | STATUS | NEWS",
  "exchangeTs": null,
  "receivedTs": 1797300000000,
  "availableTs": 1797300000000,
  "processedTs": 1797300000005,
  "sequence": null,
  "eventId": "VPS_SNAPSHOT:41I1GC000:1797300000000:1",
  "capabilities": {
    "hasExchangeTs": false,
    "hasSequence": false,
    "hasOrderIds": false,
    "hasAggressorSide": false,
    "depthLevels": 3,
    "hasTotalBookAggregate": true,
    "samplingMode": "POLLING_SNAPSHOT"
  },
  "qualityFlags": ["ESTIMATED_EXCHANGE_TS", "SAMPLED_SNAPSHOT_LIMITATION"],
  "isValid": true,
  "isTradable": true,
  "payload": {},
  "raw": {}
}
```

### Required Invariants
1. **`instrumentId` vs `chartAlias`:** Derivatives events MUST carry the exchange contract code (`41I1...` / `VN30FyyMM`) in `instrumentId` when resolved; unresolved mappings set `instrumentId: "UNKNOWN"` and flag `UNRESOLVED_CONTRACT_MAPPING` (`isTradable: false`, `TC73`).
2. **`availableTs` Causality:**
   - Realtime polling events: `availableTs = receivedTs` (never earlier than `exchangeTs` when present).
   - Delayed/EOD feeds (e.g., OI, foreign stats, news): `availableTs = publicationTs` (or `receivedTs`, whichever is later), guaranteeing intraday replay NEVER leaks EOD OI into morning bars (`TC68`).
3. **Zero Fabrication:**
   - Missing `exchangeTs` stays `null` (flagged `ESTIMATED_EXCHANGE_TS`).
   - Missing aggressor side stays `UNKNOWN` (never fake `0` or guessed `BUY`/`SELL` without explicit inferred label, `TC25`).
   - Snapshot polling never fabricates order-level add/cancel events (flagged `SAMPLED_SNAPSHOT_LIMITATION`, `TC70`).
4. **No Cross-Provider Double Counting (`TC71`):**
   - Events are scoped by `source`; deduplication key is `(source, instrumentId, eventType, sequence || eventId || contentFingerprint)`.
   - VPS cumulative volume (`lot`) and SSI aggregate `BU/SD` are stored as separate streams and NEVER summed together.

---

## 2. Source Field Mapping & Provenance

### A. VPS Futures Snapshot (`source: "VPS_SNAPSHOT"`, `eventType: "BOOK_SNAPSHOT"`)
- Raw endpoint: `getpsalldatalsnapshot/<instrumentId>`
- Provenance mapping:
  - `lastPrice` -> `payload.lastPrice` (points, tick `0.1`)
  - `lot` -> `payload.cumulativeVolume` (contracts)
  - `lastVolume` -> `payload.lastTradeVolume` (contracts)
  - `highPrice` / `lowPrice` / `r` -> `payload.high` / `payload.low` / `payload.referencePrice`
  - `g1..g3` (`"price|vol|..."`) -> `payload.bids` (Top 3 bid levels; **not** full book)
  - `g4..g6` (`"price|vol|..."`) -> `payload.asks` (Top 3 ask levels; **not** full book)
  - `g7` (`"totalBid|totalAsk|..."`) -> `payload.totalBidVol`, `payload.totalAskVol` (aggregate resting depth reported by VPS; **not** order-by-order depth)
- Validation checks:
  - `bids[0].price > asks[0].price` during continuous session -> flag `CROSSED_BOOK_INVALID` (`isValid: false`, `isTradable: false`).
  - `ageMs > staleThresholdMs` -> flag `STALE_QUOTE` (`isTradable: false`, `TC28`).

### B. SSI Matched Flow (`source: "SSI_MATCHED_FLOW"`, `eventType: "TRADE"`)
- Raw module: `src/derivatives/orderFlowTracker.js`
- Provenance mapping:
  - `longVol` (`BU`), `shortVol` (`SD`), `totalVol`, `deltaLong`, `deltaShort`, `topLongPrices`, `topShortPrices`
  - `capabilities.hasAggressorSide`: `true` when `source === 'SSI_MATCHED'`, `false` (labeled `INFERRED_TICK_RULE`) when fallback `INTRADAY_TICK_FLOW`.

### C. VN30 Spot Index (`source: "VPS_VN30_INDEX"`, `eventType: "INDEX"`)
- Raw endpoint: `getlistindexdetail/11`
- `cIndex` -> `payload.indexValue`, `oIndex` -> `payload.openValue`, `vol` -> `payload.volume`.

### D. OI / Foreign Flow (`source: "OI_FEED"`, `eventType: "OI"`)
- Must carry `payload.publishedAt` and set `availableTs = Math.max(receivedTs, publishedAt)`.

---

## 3. Recorder Storage & Retention Contract

- Path: `data/v13_events/YYYY-MM-DD.jsonl` (append-only NDJSON, 1 event per line).
- Checkpoint file: `data/v13_events/YYYY-MM-DD.checkpoint.json` (written every `checkpointInterval` events with counts, last `eventId`, last `availableTs`, quality flag summary).
- Retention: automatic pruning of files older than `maxRetentionDays` (default `60` days) and hard per-day byte cap (`maxDailyBytes`, default `25 MB`) to protect Render disk/memory.
- Redaction: every object recursively sanitized against sensitive keys (`password`, `token`, `apiKey`, `secret`, `authorization`, `cookie`).
