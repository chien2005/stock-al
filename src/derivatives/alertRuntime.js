/**
 * ╔═══════════════════════════════════════════════════════════════╗
 * ║   🚀 VN30F V10.0 — Independent Alert Runtime                 ║
 * ╠═══════════════════════════════════════════════════════════════╣
 * ║  Strictly Alert-Only. Zero dependencies on Entrade client.   ║
 * ║  Single subscriber/poll owner for alerts (ARC-01, ARC-02)     ║
 * ║  Manages FAST, MICRO, SWING pipelines without race conditions║
 * ╚═══════════════════════════════════════════════════════════════╝
 */

const { ALERT_CONFIG, validateAlertConfig } = require('./alertConfig');
const { MarketDataService } = require('./data/marketDataService');
const { SnapshotAdapter } = require('./data/snapshotAdapter');
const { CandleAggregator } = require('./data/candleAggregator');
const { resolveActiveContracts } = require('./data/contractResolver');
const { isMarketHours } = require('./dataFetcher');
const { isTradingDay } = require('../stock_hunter/core/calendar');

class AlertRuntime {
  constructor(config = ALERT_CONFIG) {
    validateAlertConfig(config);
    this.config = config;
    this.isRunning = false;
    this.pollTimer = null;

    // Services
    this.marketDataService = new MarketDataService();
    this.snapshotAdapter = new SnapshotAdapter(this.marketDataService);

    // Candle aggregators
    this.aggregator1m = new CandleAggregator({ timeframeMinutes: 1 });
    this.aggregator5m = new CandleAggregator({ timeframeMinutes: 5 });

    // Ingest lock to ensure serialized processing (no concurrent tick overlaps)
    this.isIngesting = false;
    this.lastTickTime = 0;
    this.generation = 0;
    this.previousSnapshot = null;
  }

  /**
   * Start independent alert loop
   */
  async start() {
    if (this.isRunning || !this.config.enabled || this.config.mode === 'OFF') return;
    this.isRunning = true;
    const generation = ++this.generation;

    console.log(`\n🔮 [AlertRuntime V10.0] Khởi động chế độ: ${this.config.mode.toUpperCase()}`);
    console.log(`   🛡️ Alert-Only: ${this.config.alertOnly} | SendOrders: ${this.config.sendOrders}`);

    // Pre-resolve contracts (chỉ chạy khi ngày giao dịch T2-T6)
    if (isTradingDay()) {
      try {
        const contracts = await resolveActiveContracts(true);
        if (contracts.resolved) {
          console.log(`   ✅ Active F1M: ${contracts.f1m?.symbol} (${contracts.f1m?.chartCode}) | F2M: ${contracts.f2m?.symbol || 'N/A'}`);
        } else {
          console.warn(`   ⚠️ Không resolve được hợp đồng: ${contracts.error}`);
        }
      } catch (e) {
        console.warn(`   ⚠️ [AlertRuntime] Lỗi resolve contracts:`, e.message);
      }
    }

    if (generation !== this.generation) return;

    // Schedule regular polling (CHỈ quét vào ngày giao dịch T2-T6 trong giờ phiên)
    this.pollTimer = setInterval(() => {
      if (!isTradingDay() || !isMarketHours()) return;
      this.pollCycle().catch(err => {
        console.error('   ❌ [AlertRuntime Poll Error]:', err.message);
      });
    }, this.config.snapshotIntervalMs);

    // Run first cycle immediately (chỉ trong giờ phiên T2-T6)
    if (isTradingDay() && isMarketHours()) {
      this.pollCycle().catch(() => {});
    }
  }

  /**
   * Stop independent alert loop
   */
  stop() {
    if (!this.isRunning) return;
    this.isRunning = false;
    this.generation++;
    this.previousSnapshot = null;
    this.aggregator1m.reset();
    this.aggregator5m.reset();
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    console.log('   🛑 [AlertRuntime V10.0] Đã dừng');
  }

  /**
   * Single serialized polling cycle
   */
  async pollCycle() {
    if (!this.isRunning || this.isIngesting) return;
    this.isIngesting = true;
    const generation = this.generation;

    try {
      // 1. Fetch live futures envelope
      const envelope = await this.snapshotAdapter.fetchFuturesEnvelope('VN30F1M');
      if (generation !== this.generation) return;

      const previous = this.previousSnapshot;
      const sameStream = previous &&
        envelope.sessionId === previous.sessionId &&
        envelope.instrument.contractId === previous.instrument.contractId;
      if (previous && envelope.receivedTs <= previous.receivedTs) return;
      if (envelope.flags.cached || envelope.flags.fallback ||
          envelope.instrument.contractId === 'UNKNOWN') return;

      const volumeReset = envelope.quality.state === 'DEGRADED' &&
        envelope.quality.reasons.length === 1 &&
        envelope.quality.reasons[0] === 'VOLUME_CUMULATIVE_DECREASE_RESET_REQUIRED';
      if (envelope.quality.state !== 'FRESH' && !volumeReset) return;

      if (!sameStream || volumeReset) {
        this.aggregator1m.reset();
        this.aggregator5m.reset();
      }
      this.previousSnapshot = envelope;
      this.lastTickTime = envelope.receivedTs;

      // A snapshot reports the size of the last trade, which can repeat on every poll.
      const continuous = sameStream && !volumeReset &&
        envelope.receivedTs - previous.receivedTs <= this.config.snapshotIntervalMs * 2;
      const volumeDelta = continuous ? envelope.cumulativeVolume - previous.cumulativeVolume : 0;
      const tick = { ...envelope, lastTradeVolume: Math.max(0, volumeDelta) };
      this.aggregator1m.ingest(tick);
      this.aggregator5m.ingest(tick);
    } finally {
      this.isIngesting = false;
    }
  }

  getStatus() {
    return {
      isRunning: this.isRunning,
      mode: this.config.mode,
      lastTickTime: this.lastTickTime,
      lastEnvelope: this.marketDataService.getLastEnvelope(),
      m1CompletedBars: this.aggregator1m.getCompletedBars(5).length,
      m5CompletedBars: this.aggregator5m.getCompletedBars(5).length,
    };
  }
}

// Singleton instance
let _runtimeInstance = null;

function getAlertRuntime(config = ALERT_CONFIG) {
  if (!_runtimeInstance) {
    _runtimeInstance = new AlertRuntime(config);
  }
  return _runtimeInstance;
}

function startDerivativeAlerts() {
  const runtime = getAlertRuntime();
  runtime.start();
  return runtime;
}

function stopDerivativeAlerts() {
  if (_runtimeInstance) {
    _runtimeInstance.stop();
  }
}

module.exports = {
  AlertRuntime,
  getAlertRuntime,
  startDerivativeAlerts,
  stopDerivativeAlerts,
};
