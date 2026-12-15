/**
 * ╔═══════════════════════════════════════════════════════════════════════╗
 * ║   📉 VN30F V13 (Phase 4) — Online Concept Drift Detector (TC57)       ║
 * ╠═══════════════════════════════════════════════════════════════════════╣
 * ║  • Page-Hinkley + rolling net-expectancy degradation monitor          ║
 * ║  • Tracks per-(regime, playbook) performance & feature/error shifts   ║
 * ║  • NEVER auto-retrains or mutates production weights: emits drift     ║
 * ║    alerts for confidence reduction / offline Challenger investigation ║
 * ╚═══════════════════════════════════════════════════════════════════════╝
 */

class ConceptDriftDetector {
  constructor(options = {}) {
    this.delta = options.delta ?? 0.05;               // Page-Hinkley tolerance
    this.lambda = options.lambda ?? 3.0;              // Page-Hinkley cumulative alarm threshold
    this.minSamples = options.minSamples ?? 8;        // Minimum observations before drift alert
    this.windowSize = options.windowSize ?? 20;
    this.streams = new Map(); // streamKey -> state
  }

  _getStream(key) {
    let s = this.streams.get(key);
    if (!s) {
      s = {
        key,
        count: 0,
        mean: 0,
        cumSum: 0,
        maxCumSum: 0,
        recentValues: [],
        driftDetected: false,
        driftTriggeredAt: null,
        alerts: [],
      };
      this.streams.set(key, s);
    }
    return s;
  }

  /**
   * Observes a new realized performance metric (e.g. trade netPoints or negative Brier error; lower = worse).
   * Detects downward degradation in mean expectancy via one-sided Page-Hinkley test.
   */
  observe(streamKey, value, asOfMs = Date.now()) {
    if (!Number.isFinite(value)) {
      return { streamKey, valid: false, driftDetected: false };
    }
    const s = this._getStream(streamKey);
    s.count += 1;

    // Running mean
    const prevMean = s.mean;
    s.mean = prevMean + (value - prevMean) / s.count;

    // Rolling window for recent comparison
    s.recentValues.push(value);
    if (s.recentValues.length > this.windowSize) {
      s.recentValues.shift();
    }

    // One-sided downward Page-Hinkley statistic: detects sustained drop below running mean
    const dropDeviation = (prevMean - value) - this.delta;
    s.cumSum = Math.max(0, s.cumSum + dropDeviation);
    if (s.cumSum > s.maxCumSum) {
      s.maxCumSum = s.cumSum;
    }

    const recentMean = s.recentValues.reduce((a, b) => a + b, 0) / s.recentValues.length;
    const phExceeded = s.count >= this.minSamples && s.cumSum >= this.lambda;

    let justTriggered = false;
    if (phExceeded && !s.driftDetected) {
      s.driftDetected = true;
      s.driftTriggeredAt = asOfMs;
      justTriggered = true;
      s.alerts.push({
        streamKey,
        asOfMs,
        sampleCount: s.count,
        longTermMean: Number(s.mean.toFixed(3)),
        recentMean: Number(recentMean.toFixed(3)),
        phStat: Number(s.cumSum.toFixed(3)),
        recommendedAction: 'REDUCE_CONFIDENCE_AND_INVESTIGATE_OFFLINE_CHALLENGER',
        autoMutatedProduction: false,
      });
    }

    return {
      streamKey,
      valid: true,
      sampleCount: s.count,
      longTermMean: Number(s.mean.toFixed(3)),
      recentMean: Number(recentMean.toFixed(3)),
      phStat: Number(s.cumSum.toFixed(3)),
      driftDetected: s.driftDetected,
      justTriggered,
      recommendedAction: s.driftDetected ? 'REDUCE_CONFIDENCE_AND_INVESTIGATE_OFFLINE_CHALLENGER' : 'NONE',
      autoMutatedProduction: false,
    };
  }

  getStreamStatus(streamKey) {
    const s = this.streams.get(streamKey);
    if (!s) return null;
    const recentMean = s.recentValues.length > 0
      ? Number((s.recentValues.reduce((a, b) => a + b, 0) / s.recentValues.length).toFixed(3))
      : null;
    return {
      streamKey,
      sampleCount: s.count,
      longTermMean: Number(s.mean.toFixed(3)),
      recentMean,
      phStat: Number(s.cumSum.toFixed(3)),
      driftDetected: s.driftDetected,
      driftTriggeredAt: s.driftTriggeredAt,
      alerts: s.alerts.slice(),
    };
  }

  resetStream(streamKey) {
    this.streams.delete(streamKey);
  }
}

module.exports = {
  ConceptDriftDetector,
};
