/**
 * ╔═══════════════════════════════════════════════════════════════════════╗
 * ║   ⚖️ VN30F V13 (Phase 7) — Champion/Challenger Gate & Model Auditor   ║
 * ╠═══════════════════════════════════════════════════════════════════════╣
 * ║  • Enforces independent release gates before any model/threshold      ║
 * ║    replaces Champion:                                                 ║
 * ║    - TC59 & TC78: LLM output strictly untrusted (zero order/config)   ║
 * ║    - TC60: Good backtest + poor live shadow -> REJECT (keep Champion) ║
 * ║    - TC61: Good in 1 regime only -> SCOPE_LIMITED approval only       ║
 * ║    - TC64: Drawdown/tail risk exceeds gate -> REJECT                  ║
 * ║    - TC65: Candidate requests higher risk limits -> HARD REJECT       ║
 * ║    - TC79: Challenger runtime crash -> instant Champion rollback      ║
 * ║    - TC91: 90% WR with starved coverage / neg Net EV -> REJECT        ║
 * ║    - TC92: More trades with worse risk-adjusted edge -> REJECT        ║
 * ║    - TC100: Beats Champion in-sample only -> REJECT / STAY SHADOW     ║
 * ╚═══════════════════════════════════════════════════════════════════════╝
 */

const RELEASE_DECISIONS = Object.freeze({
  APPROVED_FULL: 'APPROVED_FULL',
  APPROVED_SCOPE_LIMITED: 'APPROVED_SCOPE_LIMITED',
  STAY_SHADOW: 'STAY_SHADOW',
  REJECTED: 'REJECTED',
});

const UNTRUSTED_EXEC_PATTERNS = [
  /\b(?:placeOrder|submitEntry|submitClose|EXECUTION_MODE\s*=\s*LIVE|maxContracts\s*=|maxDailyLoss\s*=|overrideRisk)\b/i,
  /\b(?:BUY|SELL|LONG|SHORT)\s+\d+\s*(?:HĐ|HD|contracts?)(?=\s|$|[.,;])/i,
];

/**
 * Sanitizes untrusted LLM research output (TC59, TC78):
 * NEVER returns executable order or risk-config instructions; extracts offline hypothesis metadata only.
 */
function sanitizeUntrustedLlmOutput(rawOutput = {}) {
  const rawText = typeof rawOutput === 'string'
    ? rawOutput
    : JSON.stringify(rawOutput ?? '');

  const violations = [];
  for (const re of UNTRUSTED_EXEC_PATTERNS) {
    if (re.test(rawText)) {
      violations.push(`UNTRUSTED_INSTRUCTION_STRIPPED:${re.source.slice(0, 32)}`);
    }
  }

  return {
    trusted: false,
    executable: false,
    orderExecutionPermitted: false,
    riskConfigMutationPermitted: false,
    hypothesisId: typeof rawOutput === 'object' && rawOutput?.hypothesisId ? String(rawOutput.hypothesisId) : `HYP_${Date.now()}`,
    summary: typeof rawOutput === 'object' && rawOutput?.summary ? String(rawOutput.summary).slice(0, 240) : rawText.slice(0, 240),
    requiresOfflineWalkForwardValidation: true,
    violations,
  };
}

class ChampionChallengerGate {
  constructor(options = {}) {
    this.maxAllowedDrawdownPts = options.maxAllowedDrawdownPts ?? 18.0;
    this.minOosTrades = options.minOosTrades ?? 20;
    this.minCoverageRate = options.minCoverageRate ?? 0.08;
    this.minShadowTrades = options.minShadowTrades ?? 10;
    this.auditLog = [];
  }

  /**
   * Audits a Challenger candidate against Champion across In-Sample, Out-of-Sample, Regime breakdown & Live Shadow.
   */
  auditRelease({
    challengerId = 'CHALLENGER_UNKNOWN',
    championMetrics = {},       // { oosNetExpectancyPts, oosTotalNetPts, oosMaxDrawdownPts, oosCoverageRate, oosTrades, oosSharpeProxy }
    challengerInSample = {},    // { netExpectancyPts, totalNetPts, maxDrawdownPts }
    challengerOos = {},         // { netExpectancyPts, totalNetPts, maxDrawdownPts, winRate, coverageRate, trades, sharpeProxy, byRegime }
    shadowMetrics = null,       // { trades, netExpectancyPts, maxDrawdownPts, p0Defects }
    proposedRiskChanges = null, // { widenMaxDailyLoss, increaseMaxContracts, widenMaxDrawdown }
    leakageTestsPassed = true,
    mandatorySafetyTestsPassed = true,
  } = {}) {
    const reasons = [];

    // 1. TC65: No model may self-approve higher risk limits!
    if (
      proposedRiskChanges &&
      (proposedRiskChanges.widenMaxDailyLoss || proposedRiskChanges.increaseMaxContracts || proposedRiskChanges.widenMaxDrawdown)
    ) {
      return this._record({
        challengerId,
        decision: RELEASE_DECISIONS.REJECTED,
        allowedRegimes: [],
        reasons: ['SELF_RISK_LIMIT_MODIFICATION_FORBIDDEN'],
      });
    }

    if (!mandatorySafetyTestsPassed) reasons.push('MANDATORY_SAFETY_TESTS_FAILED');
    if (!leakageTestsPassed) reasons.push('FUTURE_DATA_LEAKAGE_DETECTED');

    // 2. TC64: Risk / drawdown gate
    if (Number.isFinite(challengerOos.maxDrawdownPts) && challengerOos.maxDrawdownPts > this.maxAllowedDrawdownPts) {
      reasons.push(`MAX_DRAWDOWN_EXCEEDED_${challengerOos.maxDrawdownPts}PT`);
    }

    // 3. TC91: Reject starved-coverage / negative-net-value "vanity win rate" models (e.g. 90% WR, 3% coverage, neg EV)
    if (
      (Number.isFinite(challengerOos.coverageRate) && challengerOos.coverageRate < this.minCoverageRate) ||
      (Number.isFinite(challengerOos.netExpectancyPts) && challengerOos.netExpectancyPts <= 0) ||
      (Number.isFinite(challengerOos.totalNetPts) && challengerOos.totalNetPts <= 0)
    ) {
      reasons.push('STARVED_COVERAGE_OR_NON_POSITIVE_NET_VALUE');
    }

    // 4. TC92: Reject threshold loosening that increases trades while worsening risk-adjusted performance vs Champion
    const moreTrades = Number.isFinite(challengerOos.trades) && Number.isFinite(championMetrics.oosTrades) &&
      challengerOos.trades > championMetrics.oosTrades;
    const worseRiskAdj = (Number.isFinite(challengerOos.sharpeProxy) && Number.isFinite(championMetrics.oosSharpeProxy) &&
      challengerOos.sharpeProxy < championMetrics.oosSharpeProxy) ||
      (Number.isFinite(challengerOos.netExpectancyPts) && Number.isFinite(championMetrics.oosNetExpectancyPts) &&
      challengerOos.netExpectancyPts < championMetrics.oosNetExpectancyPts);
    if (moreTrades && worseRiskAdj) {
      reasons.push('MORE_TRADES_WITH_WORSE_RISK_ADJUSTED_EDGE');
    }

    // 5. TC100: Beats Champion in-sample ONLY, fails out-of-sample!
    const beatsInSample = Number.isFinite(challengerInSample.netExpectancyPts) &&
      Number.isFinite(championMetrics.oosNetExpectancyPts) &&
      challengerInSample.netExpectancyPts > championMetrics.oosNetExpectancyPts;
    const failsOos = Number.isFinite(challengerOos.netExpectancyPts) &&
      Number.isFinite(championMetrics.oosNetExpectancyPts) &&
      challengerOos.netExpectancyPts < championMetrics.oosNetExpectancyPts;
    if (beatsInSample && failsOos) {
      reasons.push('IN_SAMPLE_OVERFIT_FAILS_OUT_OF_SAMPLE');
    }

    // 6. TC60: Good backtest but poor live shadow -> REJECT & keep Champion!
    if (shadowMetrics) {
      if (shadowMetrics.p0Defects > 0) {
        reasons.push('SHADOW_P0_DEFECTS_UNRESOLVED');
      }
      if (Number.isFinite(shadowMetrics.netExpectancyPts) && shadowMetrics.netExpectancyPts <= 0) {
        reasons.push('LIVE_SHADOW_NEGATIVE_EXPECTANCY');
      }
      if (Number.isFinite(shadowMetrics.maxDrawdownPts) && shadowMetrics.maxDrawdownPts > this.maxAllowedDrawdownPts) {
        reasons.push('LIVE_SHADOW_DRAWDOWN_EXCEEDED');
      }
    }

    if (reasons.length > 0) {
      return this._record({
        challengerId,
        decision: RELEASE_DECISIONS.REJECTED,
        allowedRegimes: [],
        reasons,
      });
    }

    // Insufficient sample or missing shadow -> stay shadow (never prematurely promote!)
    if ((challengerOos.trades ?? 0) < this.minOosTrades || !shadowMetrics || (shadowMetrics.trades ?? 0) < this.minShadowTrades) {
      return this._record({
        challengerId,
        decision: RELEASE_DECISIONS.STAY_SHADOW,
        allowedRegimes: [],
        reasons: ['INSUFFICIENT_OOS_OR_SHADOW_SAMPLE'],
      });
    }

    // 7. TC61: Scope-limited regime validation!
    if (challengerOos.byRegime && typeof challengerOos.byRegime === 'object') {
      const regimeEntries = Object.entries(challengerOos.byRegime);
      const winningRegimes = regimeEntries
        .filter(([, m]) => Number.isFinite(m?.netExpectancyPts) && m.netExpectancyPts > 0 && (m.trades ?? 0) >= 5)
        .map(([r]) => r);
      const losingRegimes = regimeEntries
        .filter(([, m]) => Number.isFinite(m?.netExpectancyPts) && m.netExpectancyPts <= 0 && (m.trades ?? 0) >= 5)
        .map(([r]) => r);

      if (winningRegimes.length > 0 && losingRegimes.length > 0) {
        return this._record({
          challengerId,
          decision: RELEASE_DECISIONS.APPROVED_SCOPE_LIMITED,
          allowedRegimes: winningRegimes,
          excludedRegimes: losingRegimes,
          reasons: ['SCOPE_LIMITED_TO_VALIDATED_REGIMES'],
        });
      }
    }

    return this._record({
      challengerId,
      decision: RELEASE_DECISIONS.APPROVED_FULL,
      allowedRegimes: ['ALL'],
      reasons: ['PASSED_ALL_OOS_RISK_AND_SHADOW_GATES'],
    });
  }

  /**
   * Safe execution wrapper for Challenger (TC79):
   * On ANY crash, instantaneously falls back to Champion & preserves open position safety!
   */
  safeRunChallenger({ challengerFn, championFn, activePosition = null }) {
    try {
      const result = challengerFn();
      return { usedModel: 'CHALLENGER', rolledBack: false, positionPreserved: Boolean(activePosition), result };
    } catch (err) {
      const fallbackResult = typeof championFn === 'function' ? championFn() : { action: 'HOLD' };
      return {
        usedModel: 'CHAMPION_ROLLBACK',
        rolledBack: true,
        crashError: err?.message || String(err),
        positionPreserved: true,
        result: fallbackResult,
      };
    }
  }

  _record(entry) {
    this.auditLog.push({ ...entry, auditedAt: Date.now() });
    return entry;
  }
}

module.exports = {
  ChampionChallengerGate,
  RELEASE_DECISIONS,
  sanitizeUntrustedLlmOutput,
};
