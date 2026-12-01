// Candidates from different sessions or scopes are never silently combined.
function reconcile(candidates, key) {
  const eligible = candidates.filter(row => ['date','contractId','scope'].every(k => row[k] === key[k] && key[k]));
  const fields = {}, conflicts = [];
  for (const name of ['close','volume','foreignBuy','foreignSell','proprietaryBuy','proprietarySell','oi','providerOiDelta']) {
    const observed = eligible.map(row => row[name]).filter(v => v != null);
    const valid = v => name === 'close' ? Number.isFinite(v) && v > 0 :
      Number.isSafeInteger(v) && (name === 'providerOiDelta' || v >= 0);
    if (!observed.every(valid)) conflicts.push(name);
    const values = [...new Set(observed.filter(valid))];
    if (values.length > 1) conflicts.push(name);
    fields[name] = values.length === 1 ? values[0] : null;
  }
  return { fields, conflicts, status: conflicts.length ? 'CONFLICT' : eligible.length ? 'PROVISIONAL' : 'MISSING' };
}
module.exports = { reconcile };
