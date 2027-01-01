/**
 * AI STOCK HUNTER V6.0 - Public Module Entry Point
 */

const { STOCK_HUNTER_CONFIG, HOLIDAYS_BY_YEAR } = require('./config/stockHunterConfig');
const {
  VN30_DEFAULT_SYMBOLS,
  VN30_DEFAULT_SET,
  CORE_31_SYMBOLS,
  VIETTEL_GROUP_SYMBOLS,
  SEED_INSTRUMENTS,
  SEED_GROUPS,
  SEED_MAP,
  EXTRA_SCAN_CANDIDATES,
  getInstrumentMeta,
  mergeDynamicVn30Instruments,
} = require('./config/universeSeed');
const qualityProfiles = require('./config/qualityProfiles');
const calendar = require('./core/calendar');
const tickRules = require('./core/tickRules');
const marketDataProvider = require('./data/marketDataProvider');
const smartMoneyProvider = require('./data/smartMoneyProvider');
const fundamentalValuationProvider = require('./data/fundamentalValuationProvider');
const eventCalendarService = require('./data/eventCalendarService');
const vnNewsRadarService = require('./data/vnNewsRadarService');
const universe = require('./engines/universe');
const features = require('./engines/features');
const zones = require('./engines/zones');
const marketRegime = require('./engines/marketRegime');
const sectorRotation = require('./engines/sectorRotation');
const supplyDemand = require('./engines/supplyDemand');
const shakeoutClassifier = require('./engines/shakeoutClassifier');
const orderbookTape = require('./engines/orderbookTape');
const { IntradayShockDetector } = require('./engines/intradayShockDetector');
const specialWatch = require('./engines/specialWatch');
const avoidList = require('./engines/avoidList');
const strategies = require('./engines/strategies');
const tradePlan = require('./engines/tradePlan');
const riskEngine = require('./engines/riskEngine');
const exitEngine = require('./engines/exitEngine');
const decisionEngine = require('./engines/decisionEngine');
const dnaEntryPlanner = require('./engines/dnaEntryPlanner');
const antiSharkEngine = require('./engines/antiSharkEngine');
const tplusRanker = require('./engines/tplusRanker');
const mediumTermEngine = require('./engines/mediumTermEngine');
const contrarianBottomEngine = require('./engines/contrarianBottomEngine');
const { LedgerService } = require('./services/ledgerService');
const { StateStore } = require('./services/stateStore');
const { ShadowTrackerService } = require('./services/shadowTrackerService');
const contextBridge = require('./services/contextBridge');
const journalSyncService = require('./services/journalSyncService');
const notifierService = require('./services/notifierService');
const newsDigestAgentService = require('./services/newsDigestAgentService');
const morningTriTierService = require('./services/morningTriTierService');
const scanService = require('./services/scanService');
const stockLearning = require('./learning/stockAgentMemoryBridge');
const v61 = require('./v61');

module.exports = {
  STOCK_HUNTER_CONFIG,
  HOLIDAYS_BY_YEAR,
  VN30_DEFAULT_SYMBOLS,
  VN30_DEFAULT_SET,
  CORE_31_SYMBOLS,
  VIETTEL_GROUP_SYMBOLS,
  SEED_INSTRUMENTS,
  SEED_GROUPS,
  SEED_MAP,
  EXTRA_SCAN_CANDIDATES,
  getInstrumentMeta,
  mergeDynamicVn30Instruments,
  qualityProfiles,
  calendar,
  tickRules,
  marketDataProvider,
  smartMoneyProvider,
  fundamentalValuationProvider,
  eventCalendarService,
  vnNewsRadarService,
  universe,
  features,
  zones,
  marketRegime,
  sectorRotation,
  supplyDemand,
  shakeoutClassifier,
  orderbookTape,
  IntradayShockDetector,
  specialWatch,
  avoidList,
  strategies,
  tradePlan,
  riskEngine,
  exitEngine,
  decisionEngine,
  dnaEntryPlanner,
  antiSharkEngine,
  tplusRanker,
  mediumTermEngine,
  contrarianBottomEngine,
  LedgerService,
  StateStore,
  ShadowTrackerService,
  contextBridge,
  journalSyncService,
  notifierService,
  newsDigestAgentService,
  runScheduledNewsDigest: newsDigestAgentService.runScheduledNewsDigest,
  morningTriTierService,
  stockLearning,
  v61,
  ...scanService,
};
