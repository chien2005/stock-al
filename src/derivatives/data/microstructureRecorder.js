/**
 * ╔═══════════════════════════════════════════════════════════════════════╗
 * ║   📼 VN30F V13 (Phase 1) — Append-Only Microstructure Event Recorder  ║
 * ╠═══════════════════════════════════════════════════════════════════════╣
 * ║  • Records canonical v13.0 MarketEvents to daily NDJSON files         ║
 * ║  • Secret redaction (reuses EventJournal redactValue)                 ║
 * ║  • Periodic checkpoints, daily byte cap, & N-day retention pruning    ║
 * ║  • Gated behind V13_RECORD_ONLY (default OFF — zero Champion impact)  ║
 * ╚═══════════════════════════════════════════════════════════════════════╝
 */

const fs = require('fs');
const path = require('path');
const entradeConfig = require('../../entrade/entradeConfig');
const { redactValue } = require('../services/eventJournal');

class MicrostructureRecorder {
  constructor(options = {}) {
    this.baseDir = options.baseDir || path.join(process.cwd(), 'data', 'v13_events');
    this.enabled = options.enabled !== undefined
      ? Boolean(options.enabled)
      : entradeConfig.isFlagEnabled('V13_RECORD_ONLY');
    this.checkpointInterval = options.checkpointInterval ?? 50;
    this.maxDailyBytes = options.maxDailyBytes ?? (25 * 1024 * 1024); // 25 MB/day cap
    this.maxRetentionDays = options.maxRetentionDays ?? 60;
    this.clock = options.clock || { now: () => Date.now() };

    this._statsByDate = new Map();
    this._lastPruneDate = null;
  }

  _dateKey(epochMs) {
    const ts = Number.isFinite(epochMs) ? epochMs : this.clock.now();
    return new Date(ts).toLocaleDateString('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }); // YYYY-MM-DD
  }

  getEventFilePath(dateStr) {
    return path.join(this.baseDir, `${dateStr}.jsonl`);
  }

  getCheckpointFilePath(dateStr) {
    return path.join(this.baseDir, `${dateStr}.checkpoint.json`);
  }

  /**
   * Appends one canonical MarketEvent safely. Never throws into caller hot loop.
   */
  record(event) {
    if (!this.enabled || !event || typeof event !== 'object') {
      return { recorded: false, skipped: !this.enabled };
    }

    try {
      const dateStr = this._dateKey(event.receivedTs ?? event.availableTs);
      fs.mkdirSync(this.baseDir, { recursive: true });

      const filePath = this.getEventFilePath(dateStr);
      let stats = this._statsByDate.get(dateStr);
      if (!stats) {
        let existingBytes = 0;
        try {
          if (fs.existsSync(filePath)) {
            existingBytes = fs.statSync(filePath).size;
          }
        } catch (e) { /* ignore */ }
        stats = {
          date: dateStr,
          count: 0,
          bytes: existingBytes,
          bySource: {},
          byType: {},
          qualityFlagCounts: {},
          lastEventId: null,
          lastAvailableTs: null,
          capReached: existingBytes >= this.maxDailyBytes,
        };
        this._statsByDate.set(dateStr, stats);
      }

      if (stats.bytes >= this.maxDailyBytes) {
        stats.capReached = true;
        return { recorded: false, reasonCode: 'DAILY_BYTE_CAP_REACHED' };
      }

      const sanitized = redactValue(JSON.parse(JSON.stringify(event)));
      const line = `${JSON.stringify(sanitized)}\n`;
      const lineBytes = Buffer.byteLength(line, 'utf8');

      fs.appendFileSync(filePath, line, 'utf8');

      stats.count += 1;
      stats.bytes += lineBytes;
      stats.lastEventId = sanitized.eventId || null;
      stats.lastAvailableTs = sanitized.availableTs ?? null;
      stats.bySource[sanitized.source || 'UNKNOWN'] = (stats.bySource[sanitized.source || 'UNKNOWN'] || 0) + 1;
      stats.byType[sanitized.eventType || 'UNKNOWN'] = (stats.byType[sanitized.eventType || 'UNKNOWN'] || 0) + 1;
      for (const flag of (sanitized.qualityFlags || [])) {
        stats.qualityFlagCounts[flag] = (stats.qualityFlagCounts[flag] || 0) + 1;
      }

      if (stats.count % this.checkpointInterval === 0) {
        this.writeCheckpoint(dateStr);
      }

      if (this._lastPruneDate !== dateStr) {
        this._lastPruneDate = dateStr;
        this.pruneExpiredFiles(dateStr);
      }

      return { recorded: true, date: dateStr, count: stats.count, bytes: stats.bytes };
    } catch (err) {
      console.warn('[V13 Recorder] Isolated write error:', err.message);
      return { recorded: false, error: err.message };
    }
  }

  writeCheckpoint(dateStr) {
    const stats = this._statsByDate.get(dateStr);
    if (!stats) return false;
    try {
      fs.mkdirSync(this.baseDir, { recursive: true });
      const checkpoint = {
        schemaVersion: 'v13.0',
        updatedAt: this.clock.now(),
        ...stats,
      };
      fs.writeFileSync(this.getCheckpointFilePath(dateStr), JSON.stringify(checkpoint, null, 2), 'utf8');
      return true;
    } catch (err) {
      return false;
    }
  }

  readSessionEvents(dateStr) {
    const filePath = this.getEventFilePath(dateStr);
    if (!fs.existsSync(filePath)) return [];
    const raw = fs.readFileSync(filePath, 'utf8');
    const lines = raw.split(/\r?\n/).filter(Boolean);
    const events = [];
    for (const line of lines) {
      try {
        events.push(JSON.parse(line));
      } catch (e) { /* skip corrupted trailing line */ }
    }
    return events;
  }

  pruneExpiredFiles(currentDateStr = null) {
    if (!fs.existsSync(this.baseDir) || !Number.isFinite(this.maxRetentionDays) || this.maxRetentionDays <= 0) {
      return { pruned: 0 };
    }
    const refMs = currentDateStr ? Date.parse(`${currentDateStr}T00:00:00Z`) : this.clock.now();
    const cutoffMs = refMs - (this.maxRetentionDays * 24 * 60 * 60 * 1000);
    let pruned = 0;

    try {
      const files = fs.readdirSync(this.baseDir);
      for (const name of files) {
        const match = name.match(/^(\d{4}-\d{2}-\d{2})\.(?:jsonl|checkpoint\.json)$/);
        if (!match) continue;
        const fileDateMs = Date.parse(`${match[1]}T00:00:00Z`);
        if (Number.isFinite(fileDateMs) && fileDateMs < cutoffMs) {
          fs.unlinkSync(path.join(this.baseDir, name));
          pruned += 1;
        }
      }
    } catch (e) { /* ignore */ }
    return { pruned };
  }

  getSummary() {
    const sessions = {};
    for (const [k, v] of this._statsByDate.entries()) {
      sessions[k] = { count: v.count, bytes: v.bytes, capReached: v.capReached, lastEventId: v.lastEventId };
    }
    return {
      enabled: this.enabled,
      baseDir: this.baseDir,
      sessions,
    };
  }
}

module.exports = {
  MicrostructureRecorder,
};
