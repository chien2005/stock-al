/**
 * ╔═══════════════════════════════════════════════════════════════════════╗
 * ║   🧠 V16 APEX SNIPER — EVENT-DRIVEN GEMINI SNIPER VETO GATE           ║
 * ╠═══════════════════════════════════════════════════════════════════════╣
 * ║  • Chỉ kích hoạt 1–3 lần/ngày đúng giây ổ phục kích sắp bóp cò        ║
 * ║    (Chi phí < 100.000đ/tháng, 0đ lãng phí lúc thị trường đi ngang)    ║
 * ║  • Timeout cứng 1.800ms: mạng chậm/hết quota tự fallback về điểm định ║
 * ║    lượng để KHÔNG BAO GIỜ trượt giá khớp lệnh trên sàn!               ║
 * ║  • Đọc gói JSON ngữ cảnh (Hộp cân bằng + Độ lệch Basis + 30 mã VN30 + ║
 * ║    Khối ngoại OI + Tin nóng 4h + Pivot/Fibo 08:05) -> VETO_TRAP nếu   ║
 * ║    phát hiện mâu thuẫn vĩ mô / dòng tiền tổ chức nguy hiểm.           ║
 * ╚═══════════════════════════════════════════════════════════════════════╝
 */

const { GoogleGenerativeAI } = require('@google/generative-ai');
const { config } = require('../../config');

const CANDIDATE_FAST_MODELS = ['gemini-2.5-flash', 'gemini-flash-latest'];

function collectGeminiKeys() {
  const raw = [
    config?.geminiAI1?.apiKey,
    config?.geminiAI2?.apiKey,
    config?.geminiAI3?.apiKey,
    config?.geminiAI4?.apiKey,
    process.env.GEMINI_API_KEY,
    process.env.GEMINI_API_KEY_AI1,
  ];
  const unique = [];
  for (const k of raw) {
    const cleaned = typeof k === 'string' ? k.trim() : '';
    if (cleaned && !cleaned.includes('PASTE_') && !unique.includes(cleaned)) {
      unique.push(cleaned);
    }
  }
  return unique;
}

function parseVerdictJson(rawText = '') {
  const cleaned = String(rawText || '')
    .replace(/```json/gi, '')
    .replace(/```/g, '')
    .trim();
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const obj = JSON.parse(match[0]);
    const verdict = String(obj.verdict || '').trim().toUpperCase();
    if (!['APPROVE', 'VETO_TRAP'].includes(verdict)) return null;
    return {
      verdict,
      confidence: Number.isFinite(Number(obj.confidence)) ? Math.max(0, Math.min(100, Math.round(Number(obj.confidence)))) : 75,
      reason: String(obj.reason || '').trim().slice(0, 220),
    };
  } catch (_) {
    return null;
  }
}

class GeminiSniperGate {
  constructor(options = {}) {
    this.enabled = options.enabled !== undefined
      ? Boolean(options.enabled)
      : (String(process.env.VN30F_V16_GEMINI_GATE ?? 'true').toLowerCase() !== 'false');
    this.timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 1800;
    this.aiClientFn = typeof options.aiClientFn === 'function' ? options.aiClientFn : null;
    this._keyCursor = 0;
    this.stats = {
      totalCalls: 0,
      approvedCount: 0,
      vetoedCount: 0,
      fallbackCount: 0,
      lastResult: null,
    };
  }

  resetStats() {
    this.stats = {
      totalCalls: 0,
      approvedCount: 0,
      vetoedCount: 0,
      fallbackCount: 0,
      lastResult: null,
    };
  }

  buildCompactContextPayload({
    candidate,
    cashSummary = null,
    oiData = null,
    macroShock = null,
    morningPlan = null,
    orderbook = null,
  } = {}) {
    const fnNet = (oiData && Number.isFinite(oiData.foreignBuy) && Number.isFinite(oiData.foreignSell))
      ? (oiData.foreignBuy - oiData.foreignSell)
      : (Number.isFinite(oiData?.foreignNet) ? oiData.foreignNet : null);

    return {
      side: candidate?.side,
      setup: candidate?.setupType,
      entry: candidate?.entryPrice,
      hardStop: candidate?.hardStop,
      tp1: candidate?.tp1,
      tp3: candidate?.tp3,
      quantScore: candidate?.sniperScore,
      box: candidate?.box ? {
        window: candidate.box.tag,
        fLow: candidate.box.fLow,
        fHigh: candidate.box.fHigh,
        sLow: candidate.box.sLow,
        sHigh: candidate.box.sHigh,
      } : null,
      cashVsF1: {
        basis: cashSummary?.metrics?.basis ?? null,
        basisStretch3m: cashSummary?.metrics?.basisStretch3m ?? 0,
        manipulationFlag: cashSummary?.metrics?.manipulationFlag || 'NONE',
        top12Green: cashSummary?.basket?.top12Green ?? null,
        top12Red: cashSummary?.basket?.top12Red ?? null,
        weightedBullPct: cashSummary?.basket?.weightedBullPct ?? null,
        weightedBearPct: cashSummary?.basket?.weightedBearPct ?? null,
      },
      foreignNetContracts: fnNet,
      orderbookBidPct: orderbook?.bidPct ?? null,
      macroNews4h: {
        shockState: macroShock?.state || 'NEUTRAL',
        headlines: (macroShock?.topHeadlines || []).slice(0, 2).map(h => `${h.sentiment}: ${h.title}`),
      },
      morningPlanRef: morningPlan?.summarySnippet ? morningPlan.summarySnippet.slice(0, 280) : null,
    };
  }

  async _invokeGeminiRaw(payloadJson) {
    if (this.aiClientFn) {
      return this.aiClientFn(payloadJson);
    }
    const keys = collectGeminiKeys();
    if (keys.length === 0) {
      const err = new Error('NO_GEMINI_KEY');
      err.code = 'NO_GEMINI_KEY';
      throw err;
    }

    const apiKey = keys[this._keyCursor % keys.length];
    this._keyCursor = (this._keyCursor + 1) % keys.length;
    const genAI = new GoogleGenerativeAI(apiKey);

    const prompt = [
      'Bạn là Giám đốc Quản trị Rủi ro Phái Sinh VN30F1M (V16 Apex Sniper Veto Gate).',
      'Hệ thống định lượng ĐÃ XÁC NHẬN điểm phục kích dưới đây. Nhiệm vụ DUY NHẤT của bạn là kiểm tra xem có BẪY NGỮ CẢNH NGHIÊM TRỌNG nào bị bỏ sót không:',
      '- Chỉ trả về "VETO_TRAP" khi có MÂU THUẪN CỰC LỚN & RÕ RÀNG (VD: định vào LONG nhưng vừa có tin vĩ mô/chính sách cực xấu CRITICAL_BEAR_SHOCK hoặc Khối ngoại xả ròng nặng <= -1200 HĐ kèm cơ sở suy yếu; hoặc định vào SHORT nhưng vừa có tin tốt Chính phủ/NHNN CRITICAL_BULL_SHOCK kèm Khối ngoại gom ròng >= +1200 HĐ).',
      '- Nếu dữ liệu đồng thuận hoặc trung tính bình thường -> BẮT BUỘC trả về "APPROVE". Không tự bịa số liệu.',
      'DỮ LIỆU JSON:',
      JSON.stringify(payloadJson),
      'TRẢ VỀ ĐÚNG 1 DÒNG JSON THUẦN (không giải thích thêm): {"verdict":"APPROVE"|"VETO_TRAP","confidence":85,"reason":"ngắn gọn <= 20 từ"}',
    ].join('\n');

    let lastErr = null;
    for (const modelName of CANDIDATE_FAST_MODELS) {
      try {
        const model = genAI.getGenerativeModel({ model: modelName });
        const resp = await model.generateContent(prompt);
        return resp?.response?.text?.() || '';
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr || new Error('GEMINI_CALL_FAILED');
  }

  /**
   * Đánh giá chốt chặn cuối trước khi bắn lệnh mở vị thế lên OMS.
   * Luôn đảm bảo kết thúc <= timeoutMs (mặc định 1.800ms).
   */
  async evaluateSniperCandidate(context = {}) {
    const t0 = Date.now();
    this.stats.totalCalls += 1;

    if (!this.enabled) {
      this.stats.fallbackCount += 1;
      const out = {
        allowed: true,
        verdict: 'GATE_DISABLED_QUANT_APPROVE',
        fallback: true,
        latencyMs: 0,
        reason: 'Gemini Gate tắt -> duyệt theo điểm định lượng V16',
      };
      this.stats.lastResult = out;
      return out;
    }

    const payload = this.buildCompactContextPayload(context);

    let timerId = null;
    try {
      const timeoutPromise = new Promise((_, reject) => {
        timerId = setTimeout(() => {
          const err = new Error(`GEMINI_TIMEOUT_${this.timeoutMs}MS`);
          err.code = 'GEMINI_TIMEOUT';
          reject(err);
        }, this.timeoutMs);
      });

      const rawText = await Promise.race([
        this._invokeGeminiRaw(payload),
        timeoutPromise,
      ]);
      if (timerId) clearTimeout(timerId);

      const parsed = typeof rawText === 'object' && rawText !== null
        ? rawText
        : parseVerdictJson(rawText);

      if (!parsed || !['APPROVE', 'VETO_TRAP'].includes(parsed.verdict)) {
        this.stats.fallbackCount += 1;
        const out = {
          allowed: true,
          verdict: 'FALLBACK_UNPARSED_QUANT_APPROVE',
          fallback: true,
          latencyMs: Date.now() - t0,
          reason: 'Phản hồi AI không chuẩn JSON -> fallback điểm định lượng V16',
        };
        this.stats.lastResult = out;
        return out;
      }

      const allowed = parsed.verdict === 'APPROVE';
      if (allowed) this.stats.approvedCount += 1;
      else this.stats.vetoedCount += 1;

      const out = {
        allowed,
        verdict: parsed.verdict,
        confidence: parsed.confidence ?? 80,
        fallback: false,
        latencyMs: Date.now() - t0,
        reason: parsed.reason || (allowed ? 'AI xác nhận bối cảnh đồng thuận' : 'AI phát hiện mâu thuẫn vĩ mô/khối ngoại'),
      };
      this.stats.lastResult = out;
      return out;
    } catch (err) {
      if (timerId) clearTimeout(timerId);
      this.stats.fallbackCount += 1;
      const out = {
        allowed: true,
        verdict: 'FALLBACK_QUANT_APPROVE',
        fallback: true,
        latencyMs: Date.now() - t0,
        reason: `Fallback định lượng (${err.code || err.message})`,
      };
      this.stats.lastResult = out;
      return out;
    }
  }
}

module.exports = {
  GeminiSniperGate,
  parseVerdictJson,
};
