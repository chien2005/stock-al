/**
 * ╔═══════════════════════════════════════════════════════════════╗
 * ║   📜 VN30F V11.1 — Forensic Event Journal (Section 8.1)       ║
 * ╠═══════════════════════════════════════════════════════════════╣
 * ║  Append-only event log with monotonic sequence, SHA-256       ║
 * ║  checksum, secret redaction, and optional JSONL persistence.  ║
 * ╚═══════════════════════════════════════════════════════════════╝
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SENSITIVE_KEY_RE = /^(?:password|pass|token|botToken|accessToken|jwt|secret|apiKey|authorization)$/i;

function redactValue(val) {
  if (val === null || val === undefined) return val;
  if (Array.isArray(val)) return val.map(redactValue);
  if (typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactValue(v);
      }
    }
    return out;
  }
  return val;
}

class EventJournal {
  constructor(options = {}) {
    this.events = [];
    this.sequence = 0;
    this.maxEventsInMemory = options.maxEventsInMemory || 5000;
    this.clock = options.clock || { now: () => Date.now() };
    this.filePath = options.filePath || null;
    this.runId = options.runId || `RUN_${this.clock.now()}`;
  }

  logEvent(type, payload = {}, asOf = null) {
    const ts = Number.isFinite(asOf) ? asOf : this.clock.now();
    this.sequence += 1;
    const sanitizedPayload = redactValue(JSON.parse(JSON.stringify(payload ?? {})));
    const core = {
      schemaVersion: 'v11.1',
      journalId: this.sequence,
      sequence: this.sequence,
      runId: this.runId,
      type,
      asOf: ts,
      payload: sanitizedPayload,
    };
    const checksum = crypto
      .createHash('sha256')
      .update(JSON.stringify(core))
      .digest('hex')
      .slice(0, 16);

    const entry = { ...core, checksum };
    this.events.push(entry);
    if (this.events.length > this.maxEventsInMemory) {
      this.events.shift();
    }

    if (this.filePath) {
      try {
        fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
        fs.appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, 'utf8');
      } catch (err) {
        console.error('[EventJournal] Failed to append JSONL:', err.message);
      }
    }

    return entry;
  }

  getEvents(filterType = null) {
    if (!filterType) return [...this.events];
    return this.events.filter(e => e.type === filterType);
  }

  clear() {
    this.events = [];
    this.sequence = 0;
  }
}

module.exports = {
  EventJournal,
  redactValue,
};
