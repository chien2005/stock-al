/**
 * V11 OMS — Execution Adapter & Separate Paper Simulation Adapter (Section 4.2, 11.2)
 * - Normalizes Entrade DEMO order/deal responses.
 * - Keeps unverified broker capabilities explicitly false (no assumed server stop / reduce-only).
 * - DEMO failure NEVER falls back to PaperExecutionAdapter.
 */

const entradeConfig = require('../entradeConfig');

function normalizeBrokerSide(rawSide) {
  const s = String(rawSide || '').trim().toUpperCase();
  if (['NB', 'BUY', 'B', 'LONG'].includes(s)) return 'LONG';
  if (['NS', 'SELL', 'S', 'SHORT'].includes(s)) return 'SHORT';
  return null;
}

function normalizeBrokerOrder(raw = {}) {
  const orderId = String(raw.orderId ?? raw.id ?? '').trim() || null;
  const symbol = String(raw.symbol ?? raw.contractId ?? '').trim().toUpperCase() || null;
  const side = normalizeBrokerSide(raw.side);
  const quantity = Number(raw.quantity ?? raw.orderQuantity ?? 0) || 0;
  const matchedQty = Number(raw.matchedQuantity ?? raw.filledQuantity ?? raw.matchedQty ?? 0) || 0;
  const matchedPrice = Number(
    raw.matchedPrice ?? raw.avgMatchedPrice ?? raw.averagePrice ?? raw.avgPrice ?? raw.fillPrice ?? 0
  ) || 0;
  const fallbackOrderPrice = Number(raw.price ?? raw.orderPrice ?? 0) || 0;
  const rawStatus = String(raw.status ?? raw.orderStatus ?? '').trim().toUpperCase();
  const isRawFilled = ['FILLED', 'MATCHED', 'ALL_MATCHED', 'DONE', 'COMPLETED'].includes(rawStatus);
  const isRawPartial = ['PARTIAL', 'PARTIALLY_FILLED', 'PARTIAL_MATCHED'].includes(rawStatus);

  let status = 'PENDING';
  let resolvedPrice = matchedPrice;
  if ((quantity > 0 && matchedQty >= quantity && matchedPrice > 0) || isRawFilled) {
    status = 'FILLED';
    if (resolvedPrice <= 0 && fallbackOrderPrice > 0) resolvedPrice = fallbackOrderPrice;
  } else if ((matchedQty > 0 && matchedPrice > 0) || (isRawPartial && matchedQty > 0)) {
    status = 'PARTIAL';
    if (resolvedPrice <= 0 && fallbackOrderPrice > 0) resolvedPrice = fallbackOrderPrice;
  } else if (['REJECTED', 'ERROR', 'FAILED', 'INVALID'].includes(rawStatus)) {
    status = 'REJECTED';
  } else if (['CANCELLED', 'CANCELED', 'EXPIRED', 'DONE_FOR_DAY'].includes(rawStatus)) {
    status = 'CANCELLED';
  }

  const feeRaw = raw.fee ?? raw.tradingFee;
  const taxRaw = raw.tax ?? raw.incomeTax;
  const tsRaw = raw.matchedTime ?? raw.updatedDate ?? raw.modifiedDate ?? raw.createdDate;
  const parsedTs = typeof tsRaw === 'number' ? tsRaw : (tsRaw ? Date.parse(tsRaw) : NaN);

  const effectiveMatchedQty = status === 'FILLED' && matchedQty <= 0 && quantity > 0 ? quantity : matchedQty;

  return {
    orderId,
    symbol,
    side,
    quantity,
    matchedQty: effectiveMatchedQty,
    remainingQty: Math.max(0, quantity - effectiveMatchedQty),
    matchedPrice: resolvedPrice > 0 ? resolvedPrice : null,
    status,
    rawStatus: rawStatus || 'ACK_ONLY',
    actualFeeVnd: feeRaw !== undefined && feeRaw !== null && Number.isFinite(Number(feeRaw)) ? Number(feeRaw) : null,
    actualTaxVnd: taxRaw !== undefined && taxRaw !== null && Number.isFinite(Number(taxRaw)) ? Number(taxRaw) : null,
    fillTs: Number.isFinite(parsedTs) ? parsedTs : null,
    raw,
  };
}

function firstPositiveNumber(...values) {
  for (const v of values) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 0;
}

function normalizeBrokerDeal(raw = {}) {
  const dealId = String(raw.id ?? raw.dealId ?? '').trim() || null;
  const symbol = String(raw.symbol ?? raw.contractId ?? '').trim().toUpperCase() || null;
  const side = normalizeBrokerSide(raw.side);
  const rawStatus = String(raw.status ?? raw.state ?? 'OPEN').trim().toUpperCase();
  const rawState = String(raw.state ?? '').trim().toUpperCase();
  const openQty = Number(raw.openQuantity ?? raw.netQuantity ?? raw.quantity ?? 0) || 0;
  const initialQty = Number(raw.initialQuantity ?? openQty) || openQty;
  // Hỗ trợ cả 2 phương án qua đêm: giá vốn gốc (averageCostPrice/positionCostPrice) hoặc giá reset/settle mới (không bị 0 che khuất)
  const avgEntryPrice = firstPositiveNumber(
    raw.averageCostPrice,
    raw.costPrice,
    raw.positionCostPrice,
    raw.adjustedCostPrice,
    raw.avgPrice,
    raw.openPrice,
    raw.entryPrice,
    raw.stockClosePrice,
    raw.closePrice,
    raw.marketPrice
  );
  const isClosedFlag = raw.closed === true || rawStatus === 'CLOSED' || rawState === 'CLOSED';
  const isOpen = !isClosedFlag && openQty > 0;
  const createdRaw = raw.createdDate ?? raw.openTime ?? raw.createdAt;
  const createdTs = typeof createdRaw === 'number' ? createdRaw : (createdRaw ? Date.parse(createdRaw) : NaN);

  return {
    dealId,
    symbol,
    side,
    openQty: isOpen ? openQty : 0,
    initialQty: initialQty > 0 ? initialQty : (isOpen ? openQty : 0),
    avgEntryPrice: avgEntryPrice > 0 ? Number(avgEntryPrice.toFixed(1)) : null,
    createdTs: Number.isFinite(createdTs) ? createdTs : null,
    status: isOpen ? 'OPEN' : 'CLOSED',
    raw,
  };
}

class EntradeDemoExecutionAdapter {
  constructor(client, options = {}) {
    this.client = client;
    this.mode = 'DEMO';
    this.accountId = options.accountId || 'ENTRADE_DEMO';
    // Unverified broker capabilities explicitly false (Section 11.2)
    this.capabilities = Object.freeze({
      supportsServerStop: typeof client?.placeSmartStopOrder === 'function',
      supportsReduceOnly: false,
      supportsOrderStream: false,
      supportsClientOrderId: false,
      supportsCancelOrder: typeof client?.cancelOrder === 'function',
    });
  }

  async submitOrder(intent) {
    if (!this.client || this.client.env !== 'DEMO') {
      return {
        outcome: 'REJECTED',
        code: 'LIVE_MODE_FORBIDDEN',
        error: 'Adapter requires EntradeClient in DEMO environment',
      };
    }
    if (!entradeConfig.isBrokerVerifiedContractSymbol(intent.contractId)) {
      return {
        outcome: 'REJECTED',
        code: 'INVALID_CONTRACT_SYMBOL',
        error: `Unverified contract symbol: ${intent.contractId}`,
      };
    }

    const res = await this.client.placeOrder({
      symbol: intent.contractId,
      side: intent.side,
      quantity: intent.quantity,
      orderType: intent.orderType || 'MTL',
      ...(intent.orderType === 'LO' ? { price: intent.limitPrice } : {}),
    });

    if (res.unknownOutcome || res.outcome === 'UNKNOWN') {
      return {
        outcome: 'UNKNOWN',
        code: res.code || 'POST_OUTCOME_UNKNOWN',
        error: res.error || 'Order submission outcome unknown (timeout/network)',
      };
    }

    if (!res.success) {
      return {
        outcome: 'REJECTED',
        code: res.code || 'BROKER_REJECTED',
        isTlsError: Boolean(res.isTlsError),
        error: res.error || 'Broker rejected order',
      };
    }

    const normalized = normalizeBrokerOrder(res.order || {});
    return {
      outcome: 'ACK',
      orderId: normalized.orderId,
      orderSnapshot: normalized,
    };
  }

  async fetchOrders() {
    if (typeof this.client.getOrdersResult === 'function') {
      const res = await this.client.getOrdersResult();
      if (!res.success) return { success: false, code: res.code, error: res.error, orders: null };
      return { success: true, orders: (res.data || []).map(normalizeBrokerOrder) };
    }
    try {
      const rawOrders = await this.client.getOrders({ throwOnError: true });
      return { success: true, orders: (rawOrders || []).map(normalizeBrokerOrder) };
    } catch (err) {
      return { success: false, code: err.code || 'ORDERS_FETCH_FAILED', error: err.message, orders: null };
    }
  }

  async fetchDeals() {
    if (typeof this.client.getDealsResult === 'function') {
      const res = await this.client.getDealsResult();
      if (!res.success) return { success: false, code: res.code, error: res.error, deals: null };
      return { success: true, deals: (res.data || []).map(normalizeBrokerDeal) };
    }
    try {
      const rawDeals = await this.client.getDeals({ throwOnError: true });
      return { success: true, deals: (rawDeals || []).map(normalizeBrokerDeal) };
    } catch (err) {
      return { success: false, code: err.code || 'DEALS_FETCH_FAILED', error: err.message, deals: null };
    }
  }

  async fetchBalance() {
    return this.client.getAccountBalance();
  }

  async cancelOrder(orderId) {
    if (!this.capabilities.supportsCancelOrder || !orderId) {
      return { supported: false, cancelled: false, reasonCode: 'CANCEL_CAPABILITY_UNVERIFIED' };
    }
    try {
      const res = await this.client.cancelOrder(orderId);
      return { supported: true, cancelled: Boolean(res?.success), raw: res };
    } catch (err) {
      return { supported: true, cancelled: false, error: err.message };
    }
  }

  async placeServerStopOrder({ contractId, closeSide, quantity, triggerPrice, targetPrice, expiredTime = null } = {}) {
    if (typeof this.client?.placeSmartStopOrder !== 'function') {
      return { supported: false, success: false, reasonCode: 'SERVER_STOP_NOT_SUPPORTED' };
    }
    const res = await this.client.placeSmartStopOrder({
      symbol: contractId,
      side: closeSide,
      quantity,
      triggerPrice,
      targetPrice,
      expiredTime,
    });
    return { supported: true, ...res };
  }

  async cancelServerStopOrder(smartOrderId) {
    if (!smartOrderId || typeof this.client?.cancelSmartOrder !== 'function') {
      return { supported: false, success: false, reasonCode: 'CANCEL_SERVER_STOP_NOT_SUPPORTED' };
    }
    const res = await this.client.cancelSmartOrder(smartOrderId);
    return { supported: true, ...res };
  }

  async fetchServerStopOrders(contractId = null) {
    if (typeof this.client?.getSmartOrders !== 'function') {
      return { supported: false, success: false, data: [] };
    }
    const res = await this.client.getSmartOrders({ symbol: contractId });
    return { supported: true, ...res };
  }
}

/**
 * Isolated Paper Engine for SHADOW / offline tests ONLY.
 * Namespace 'PAPER_SIM' — never mixed with DEMO account or used as DEMO fallback.
 */
class PaperExecutionAdapter {
  constructor(options = {}) {
    this.mode = 'SHADOW_PAPER';
    this.accountId = options.accountId || 'PAPER_SIM_ISOLATED';
    this.clock = options.clock || { now: () => Date.now() };
    this.equityVnd = options.initialEquityVnd || 100000000;
    this.slippagePts = Number.isFinite(options.slippagePts) ? options.slippagePts : 0.1;
    this.seq = 0;
    this.orders = [];
    this.openDeals = new Map(); // contractId -> deal
    this.capabilities = Object.freeze({
      supportsServerStop: false,
      supportsReduceOnly: false,
      supportsOrderStream: false,
      supportsClientOrderId: false,
      supportsCancelOrder: true,
    });
  }

  async submitOrder(intent) {
    if (!entradeConfig.isBrokerVerifiedContractSymbol(intent.contractId)) {
      return { outcome: 'REJECTED', code: 'INVALID_CONTRACT_SYMBOL', error: 'Invalid contract symbol' };
    }
    this.seq += 1;
    const orderId = `PAPER_SIM_${this.seq}`;
    const basePx = Number(intent.decisionQuote?.ask || intent.decisionQuote?.bid || intent.entryPrice || intent.limitPrice);
    const fillPx = Number(
      (intent.side === 'LONG' ? basePx + this.slippagePts : basePx - this.slippagePts).toFixed(1)
    );
    const now = this.clock.now();
    const order = normalizeBrokerOrder({
      orderId,
      symbol: intent.contractId,
      side: intent.side,
      quantity: intent.quantity,
      matchedQuantity: intent.quantity,
      matchedPrice: fillPx,
      status: 'FILLED',
      matchedTime: now,
    });
    this.orders.push(order);

    // Update simulated open deal
    const existing = this.openDeals.get(intent.contractId);
    if (!existing) {
      this.openDeals.set(intent.contractId, {
        dealId: `PDEAL_${this.seq}`,
        symbol: intent.contractId,
        side: intent.side,
        openQty: intent.quantity,
        avgEntryPrice: fillPx,
        status: 'OPEN',
      });
    } else if (existing.side === intent.side) {
      const totalQty = existing.openQty + intent.quantity;
      existing.avgEntryPrice = Number(
        ((existing.avgEntryPrice * existing.openQty + fillPx * intent.quantity) / totalQty).toFixed(2)
      );
      existing.openQty = totalQty;
    } else {
      const rem = existing.openQty - intent.quantity;
      if (rem > 0) {
        existing.openQty = rem;
      } else if (rem === 0) {
        this.openDeals.delete(intent.contractId);
      } else {
        this.openDeals.set(intent.contractId, {
          dealId: `PDEAL_${this.seq}`,
          symbol: intent.contractId,
          side: intent.side,
          openQty: Math.abs(rem),
          avgEntryPrice: fillPx,
          status: 'OPEN',
        });
      }
    }

    return { outcome: 'ACK', orderId, orderSnapshot: order };
  }

  async fetchOrders() {
    return { success: true, orders: [...this.orders] };
  }

  async fetchDeals() {
    return { success: true, deals: Array.from(this.openDeals.values()) };
  }

  async fetchBalance() {
    return {
      success: true,
      investorAccountId: this.accountId,
      totalCash: this.equityVnd,
      availableCash: this.equityVnd,
    };
  }

  async cancelOrder() {
    return { supported: true, cancelled: true };
  }
}

module.exports = {
  EntradeDemoExecutionAdapter,
  PaperExecutionAdapter,
  normalizeBrokerOrder,
  normalizeBrokerDeal,
  normalizeBrokerSide,
};
