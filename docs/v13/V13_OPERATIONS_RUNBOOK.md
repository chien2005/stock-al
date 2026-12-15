# V13 — OPERATIONS RUNBOOK

## 1. Production Service & Health Monitoring
- **Sole Active Production Service:** `stock-al-2wki` (`https://stock-al-2wki.onrender.com/health`).
- **Retired Legacy Service:** `vn-stock-bot-1` (permanently disabled at startup; returns `{"status":"retired","active":false}`).
- **External Keep-Alive:** `cron-job.org` pings `https://stock-al-2wki.onrender.com/health` every 5 minutes (`200 OK`).
- **Telegram Diagnostics:**
  - `/demo` — Displays service name, build SHA, OMS state, live Entrade balance, broker open deals, and active SL/TP1/TP2/TP3 levels.
  - `/demo sync` — Forces immediate Entrade re-login + broker deal reconciliation.

## 2. Enabling V13 Prospective Recording (`V13_RECORD_ONLY`)
- Default state: **`V13_RECORD_ONLY=false`** (off).
- To begin accumulating live VN30F1M microstructure JSONL logs without affecting trading:
  1. Set `V13_RECORD_ONLY=true` in Render Environment Variables for `stock-al-2wki`.
  2. Verify `/health` stays `200 OK` and Champion OMS stays unaffected.
  3. Recorded events write to `data/v13_events/YYYY-MM-DD.jsonl` with automatic 25 MB/day cap and 60-day retention pruning.
- **Note on Render Free Tier disk:** Redeploys reset container disk; before upgrading/redeploying if you want to archive a session's recorded events, export or configure external storage before Phase 6 walk-forward studies.

## 3. Incident Severity & Response

| Incident | Detection | Automated Safeguard | Operator Action |
|---|---|---|---|
| **Entrade 401 / App login mid-session** | `EntradeClient` 401/token-expired detector | Single-flight auto-relogin on GET & 401-only POST + 90s FLAT / 20s OPEN keepalive | None needed unless credentials changed |
| **External manual close / Margin Call** | `syncOpenPositionWithBroker` (20s poll) | Syncs remaining 1–4 HĐ seamlessly or transitions cleanly to `FLAT` at 0 HĐ + Telegram alert | Verify `/demo` matches Entrade App |
| **08:59 Login / Reconcile Failure** | Deduped Telegram alert + `/health` `lastMorningError` | Retries every 60s; blocks blind entries while `RECONCILING` | Check Render env (`ENTRADE_USERNAME`, `ENTRADE_PASSWORD`), run `/demo sync` |
| **Feed Stale / Sequence Gap / Unresolved Contract** | `DataQualityGate` & `V13MarketDataHub` | Marks `isTradable: false`; blocks new entries; preserves open stops | Wait for snapshot resync; verify VPS/SSI connectivity |
| **Shadow/V13 Defect** | Error logs or failed test gate | All V13 hooks wrapped in isolated `try/catch`; `V13_EXECUTION_ENABLED=false` | Set all `V13_*` env vars to `false` (instant zero-downtime rollback) |

## 4. Hard Safety Rules (Never Override Without Formal Sign-Off)
1. `EXECUTION_MODE=LIVE` remains hard-blocked (`LIVE_MODE_FORBIDDEN`).
2. `ENTRADE_TLS_INSECURE=true` remains hard-blocked (`UNSAFE_TLS_FORBIDDEN`).
3. `V13_EXECUTION_ENABLED` remains `false` until Phase 6–8 walk-forward & live shadow acceptance gates pass with explicit owner approval.
