export function rank(models, metric, inputShare, budget) {
  const sorted = models.filter(model => model[metric] != null).map(model => ({
    ...model,
    score: model[metric],
    price: Number(((model.input * inputShare + model.output * (100 - inputShare)) / 100).toPrecision(12))
  })).filter(row => row.price <= budget)
    .sort((a, b) => b.score - a.score || a.price - b.price || a.id.localeCompare(b.id));
  let cheapest = Infinity;
  let position = 0;
  return sorted.map((row, index) => {
    if (row.score !== sorted[index - 1]?.score) position = index + 1;
    const efficient = row.price < cheapest;
    cheapest = Math.min(cheapest, row.price);
    return { ...row, position, efficient };
  });
}

// Ties share a place. Missing measurements stay out of the distribution.
export function metricPlaces(rows, key) {
  const values = rows.map(row => row[key]).filter(value => value != null).sort((a,b) => b-a);
  const places = new Map();
  values.forEach((value, i) => {
    if (!places.has(value)) places.set(value, i+1);
  });
  return places;
}

export function sortRankings(rows, key, direction) {
  return rows.sort((a,b) => {
    if (a[key] == null || b[key] == null) return Number(a[key] == null) - Number(b[key] == null);
    return direction * (key === 'name' ? a.name.localeCompare(b.name) : a[key] - b[key]);
  });
}

export function projectedCost(profile, model) {
  return (profile.input * model.input + profile.output * model.output +
    profile.read * (model.cacheRead ?? model.input) + profile.write * (model.cacheWrite ?? model.input) +
    profile.unknown * model.price) / 1e6;
}

// Restrict recommendations to a visible score band, then retain cost/score tradeoffs.
export function alternatives(rows, base, tolerance, cost) {
  const candidates = rows.filter(row => row.score >= base.score - tolerance && cost(row) < cost(base))
    .sort((a,b) => b.score-a.score || cost(a)-cost(b));
  let cheapest = Infinity;
  return candidates.filter(row => {
    if (cost(row) >= cheapest) return false;
    cheapest = cost(row);
    return true;
  });
}
