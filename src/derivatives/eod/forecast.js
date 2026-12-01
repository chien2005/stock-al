const {hash} = require('./snapshotStore');
const {dailyFeatures,riskGuard} = require('./analysis');
function forecastArtifact(session, indicators, levels, view) {
  const features = dailyFeatures(session.bars);
  const valid = session.status === 'PROVISIONAL' && !session.stale && !!session.contractId && Number.isFinite(session.close.close);
  const rule = valid && Number.isFinite(features.adx) && view.direction !== 'WATCH';
  const direction = rule ? view.direction : null;
  const invalidation = direction === 'DOWN' ? levels?.resistance?.price : direction === 'UP' ? levels?.support?.price : null;
  const status = !valid ? 'BLOCKED' : rule ? 'RULE_WATCH' : 'ABSTAIN';
  const artifact = {snapshotId:session.snapshotId,contractId:session.contractId,sessionDate:session.sessionDate,
    targetSessionDate:session.nextSessionDate, modelVersion:'daily-watch-1', featureVersion:'daily-1',
    status, regime:!valid || features.adx === null ? 'UNKNOWN' : features.adx < 20 ? 'RANGE_CANDIDATE' :
      direction === 'UP' ? 'TREND_UP' : direction === 'DOWN' ? 'TREND_DOWN' : 'TRANSITION',
    heads:{open:null,early30:null,early60:null,close:rule ? {direction,probabilities:null,horizon:'SESSION_CLOSE'} : null,
      firstTouch:null,range:null}, path:{invalidation:invalidation ?? null,firstZone:null}, features,
    zones:levels?.support && levels?.resistance ? {lower:levels.support.price,upper:levels.resistance.price} : null,
    strategy:riskGuard({validated:false}),reasonCodes:valid ? ['UNCALIBRATED','COSTS_UNVERIFIED'] : ['INVALID_CORE'] };
  return {...artifact,forecastId:hash(artifact).slice(0,16)};
}
module.exports={forecastArtifact};
