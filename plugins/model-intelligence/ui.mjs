import { createExplorer } from './explore.mjs';
import { matchedUsage, usageProfile, watchUsage } from './usage.mjs';
import { models as initialModels, dates as initialDates } from './snapshot.mjs';
import { rank, metricPlaces, sortRankings, projectedCost } from './ranking.mjs';
import { plot, vendor, presentation } from './chart.mjs';
import { labels } from './i18n.mjs';

const dimensions = ['intelligence','engineering','ui'];

function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function options(select, items) {
  const current = select.value;
  select.replaceChildren(...items.map(([value, label]) => new Option(label, value)));
  if (items.some(([value]) => value === current)) select.value = current;
}

export function activate({ backend, data }) {
  return { mount: (container, context) => mount(container, context, backend, data) };
}

function mount(container, context, backend, data) {
  const { ui } = context;
  const {color, vendorName, modelMark} = presentation(ui);
  const explorer = createExplorer(ui,backend);
  let models = initialModels, dates = initialDates;
  let visible = context.visible !== false, disposed = false, pending = false;
  let checkedAt = 0, failed = false, timer;
  let locale = context.locale;
  let t = labels(locale);
  let number, percentage;
  const money = n => '$' + number.format(n);
  const indexTitle = key => ({ intelligence:t.index, engineering:t.engineeringIndex, ui:t.designIndex })[key];
  const date = day => new Date(day + 'T00:00:00Z').toLocaleDateString(locale,{timeZone:'UTC',dateStyle:'medium'});
  const root = element('div','mi-root');
  container.append(root);
  let heatmap = false;
  let mine = false, stopUsage, usageRows = [], usageState = 'checking';
  let metric = 'intelligence';
  let selected = '';
  let comparison = '';
  let sort = metric, direction = -1;
  let rows, active, reference;
  const el = selector => root.querySelector(selector);
  let frame, chartWidth;
  const observer = new ResizeObserver(() => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      if (el('.mi-chart').clientWidth !== chartWidth) drawChart();
    });
  });
  function setup() {
    number = new Intl.NumberFormat(locale, { maximumFractionDigits:6, useGrouping:false });
    percentage = new Intl.NumberFormat(locale, {style:'percent', maximumFractionDigits:1, signDisplay:'exceptZero'});
    const budget = ui.select({ label:t.budget, options:[] });
    budget.setAttribute('aria-label', t.budget + ' · ' + t.unit);
    const mix = ui.slider({ label:t.input + ' %', min:0, max:100, step:5, value:75 });
    const versus = ui.select({ label:t.versus, options:[] });
    const provider = ui.select({ label:t.providers, options:[] });
    const search = ui.searchInput({ label:t.search, placeholder:t.search });
    const tabs = ui.segmentedControl({
      label:t.title, value:metric,
      options:dimensions.map(value => ({value,label:t[value]}))
    });
    tabs.onchange = event => { metric = event.target.value; resetFilters({keepMine:true}); refresh(); };
    const budgetLabel = element('label','mi-budget',t.budget);
    budgetLabel.append(budget);
    const mixLabel = element('label','mi-mix');
    mixLabel.append(element('span',''),mix,element('span',''));
    const toolbar = ui.toolbar(tabs,ui.toolbar(budgetLabel,mixLabel));
    toolbar.classList.add('mi-toolbar');
    const hero = element('div','mi-hero');
    const figure = ui.card({title:t.title, actions:element('small','mi-front',t.frontier)});
    figure.classList.add('mi-figure');
    const caption = element('div','mi-line mi-caption');
    caption.append(element('span',''),element('span','',t.axis));
    const sync = element('div','mi-sync');
    const status = element('span','');
    status.setAttribute('role','status');
    const reload = ui.button({label:t.refresh});
    reload.onclick = () => check(true);
    sync.append(status,reload);
    const legend = element('div','mi-legend');
    figure.append(element('div','mi-chart'),legend,caption);
    const reset = ui.button({ label:t.reset });
    reset.classList.add('mi-reset');
    const swap = ui.button({label:t.swap});
    swap.classList.add('mi-swap');
    swap.setAttribute('aria-label',t.swap);
    swap.textContent = '⇅';
    swap.onclick = () => { if (reference) choose(reference); };
    const compare = ui.card({title:t.compare,actions:ui.toolbar(swap,reset)});
    compare.classList.add('mi-compare');
    const versusLabel = element('label','mi-versus',t.versus);
    versusLabel.append(versus);
    compare.append(element('div','mi-pair'),versusLabel);
    hero.append(figure,compare);
    const personal = ui.toggle({label:t.mine,checked:mine});
    personal.classList.add('mi-mine');
    personal.querySelector('input').checked = mine;
    personal.onchange = event => {
      mine = event.target.checked;
      syncUsage();
      renderTable();
    };
    const heat = ui.toggle({label:t.heatmap});
    heat.classList.add('mi-heatmap');
    heat.querySelector('input').checked = heatmap;
    heat.onchange = event => {
      heatmap = event.target.checked;
      ranking.classList.toggle('mi-heat',heatmap);
    };
    const filters = ui.toolbar(ui.toggle({label:t.efficient}),personal,heat,provider,search);
    filters.classList.add('mi-filters');
    const count = element('small','mi-count');
    const title = element('span','',t.ranking);
    title.append(count);
    const ranking = ui.card({title,actions:filters});
    ranking.classList.add('mi-ranking');
    ranking.classList.toggle('mi-heat',heatmap);
    const columns = {position:'#', name:t.model, intelligence:t.intelligence, engineering:t.engineering, ui:t.ui+' · Elo', input:t.input, output:t.output, price:t.price};
    const headers = Object.entries(columns).map(([key, title]) => {
      const button = element('button','',title);
      if (key === 'position') button.setAttribute('aria-label', t.rank);
      button.onclick = () => {
        if (key === 'position') {
          const ranked = dimensions.includes(sort) ? sort : metric;
          direction = sort === ranked ? -direction : -1;
          sort = ranked;
          renderTable();
          return;
        }
        direction = sort === key ? -direction : dimensions.includes(key) ? -1 : 1;
        sort = key;
        renderTable();
      };
      return {label:button, numeric:key !== 'name'};
    });
    const table = ui.table({label:t.models,columns:headers,rows:[]});
    table.classList.add('mi-scroll');
    const keys = Object.keys(columns);
    table.querySelectorAll('th').forEach((th,i) => { th.dataset.key = keys[i]; });
    const empty = ui.emptyState('');
    empty.append(element('span','mi-message'));
    empty.classList.add('mi-empty');
    empty.append(ui.button({label:t.reset}));
    const estimate = element('div','mi-estimate');
    estimate.hidden = true;
    ranking.append(explorer.panel,estimate, table, empty);
    root.replaceChildren(toolbar,hero,ranking);
    const notes = element('details','mi-notes');
    const summary = element('summary','',t.sources + ' · Artificial Analysis / Design Arena · Models.dev');
    summary.append(element('span','mi-warning'));
    notes.append(summary,sync,
      element('p','',t.method + ' ' + t.elo),element('p','mi-attribution'));
    root.append(notes);
    renderSources();
    options(budget, [['Infinity',t.any], ...[.1,.25,.5,1,2,4,6,8,10,16,20,40].map(n=>[String(n),money(n)])]);
    budget.onchange = refresh;
    el('.mi-mix input').oninput = refresh;
    el('.mi-versus select').onchange = event => { comparison = event.target.value; showSelection(); };
    el('.mi-reset').onclick = () => {
      explorer.reset();
      comparison = '';
      selected = '';
      budget.value = 'Infinity';
      el('.mi-mix input').value = 75;
      resetFilters();
      refresh();
    };
    el('.mi-empty button').onclick = () => { resetFilters(); renderTable(); };
    search.oninput = () => renderTable();
    provider.onchange = () => renderTable();
    filters.querySelector('input[type=checkbox]').onchange = () => renderTable();
    updateStatus();
    observer.observe(el('.mi-chart'));
    refresh();
  }

  function resetFilters({keepMine = false} = {}) {
    el('[type=search]').value = '';
    el('[type=checkbox]').checked = false;
    if (mine && !keepMine) {
      mine = false;
      el('.mi-mine input').checked = false;
      syncUsage();
    }
    el('.mi-filters select').value = '';
    sort = metric;
    direction = -1;
  }

  function refresh() {
    const share = Number(el('.mi-mix input').value);
    el('.mi-mix span').textContent = t.input + ' ' + share + '%';
    el('.mi-mix span:last-child').textContent = t.output + ' ' + (100-share) + '%';
    const limit = Number(el('.mi-budget select').value);
    rows = rank(models,metric,share,limit);
    const providers = [...new Set(rows.map(vendor))].sort();
    options(el('.mi-filters select'), [['',t.providers], ...providers.map(name=>[name,vendorName(name)])]);
    el('.mi-figure h3').textContent = indexTitle(metric);
    const legend = el('.mi-legend');
    legend.replaceChildren();
    const popular = [...new Set([ ...rows.slice(0,6), ...rows.filter(row=>row.efficient) ].map(vendor))].slice(0,6);
    for (const id of popular) {
      const item = element('button','mi-provider',vendorName(id));
      item.dataset.provider = id;
      const model = rows.find(r=>vendor(r) === id);
      item.style.setProperty('--vendor',color(model));
      item.onclick = () => {
        const select = el('.mi-filters select');
        select.value = select.value === id ? '' : id;
        select.dispatchEvent(new Event('change',{bubbles:true}));
      };
      legend.append(item);
    }
    el('.mi-caption span').textContent = date(metric === 'ui' ? dates.uiDate : dates.aaDate) + '  ·  ' + rows.length + ' ' + t.models;
    showSelection();
    el('.mi-scroll').scrollTop = 0;
  }

  function choose(row) {
    if (reference === row) comparison = active.id;
    selected = row.id;
    showSelection();
  }

  function drawChart() {
    chartWidth = el('.mi-chart').clientWidth;
    plot(ui, el('.mi-chart'), rows, active, reference, metric, choose, indexTitle(metric), t, money);
    highlightProvider(el('.mi-filters select').value, mine ? matchedUsage(models,usageRows) : null);
  }

  function syncUsage() {
    stopUsage?.();
    usageRows = [];
    usageState = 'checking';
    if (!mine || !visible || disposed) return;
    stopUsage = watchUsage(data, context, (state, nextRows = []) => {
      if (state === 'reset') syncUsage();
      else {
        usageRows = nextRows;
        usageState = state;
      }
      renderTable(false);
    });
  }

  function highlightProvider(provider, usage) {
    root.querySelectorAll('.mi-point').forEach(dot => {
      const used = usage && dot.dataset.models.split(' ').some(id => usage.has(id));
      dot.classList.toggle('mi-used',!!used);
      dot.classList.toggle('mi-dim', (!!provider && !dot.dataset.providers.split(' ').includes(provider)) || (!!usage?.size && !used));
    });
  }

  function showSelection() {
    // Start with the next cheaper frontier point alongside the budget leader.
    active = rows.find(row => row.id === selected) ?? rows.find(row => row.efficient && row.price < rows[0].price) ?? rows[0];
    const others = rows.filter(row => row !== active);
    // Offer a cheaper match when the current choice sits below the frontier.
    const alternative = others.findLast(row => row.efficient && row.score >= active.score && row.price < active.price);
    reference = others.find(row => row.id === comparison) ?? alternative ?? others[0];
    const select = el('.mi-versus select');
    options(select, others.map(row => [row.id, row.name]));
    select.disabled = !reference;
    el('.mi-swap').disabled = !reference;
    if (reference) select.value = reference.id;
    const pair = el('.mi-pair');
    pair.replaceChildren();
    if (!active) pair.append(element('p','',t.empty));
    for (const row of [active,reference].filter(Boolean)) {
      const block = element('div','mi-model');
      block.style.setProperty('--vendor', color(row));
      const name = element('strong','',row.name);
      block.dataset.slot = row === active ? 'A' : 'B';
      const score = element('b','',row.score);
      const line = element('div','mi-line');
      const slot = element('span','mi-slot',block.dataset.slot);
      line.append(modelMark(row),name,slot,score);
      const meter = element('div','mi-meter');
      const fill = element('div','');
      fill.style.width = 100 * row.score / Math.max(rows[0].score,1) + '%';
      meter.append(fill);
      const info = element('div','mi-line');
      info.append(element('span','', '#' + row.position + ' · ' + (row.position === 1 ? t.top : (row.efficient ? t.frontier : t.selected))),
        element('span','',money(row.price)));
      block.append(line,meter,info);
      if (metric === 'ui' && row.uiVariant !== row.name) block.append(element('small','',row.uiVariant));
      pair.append(block);
    }
    if (reference) {
      const delta = element('div','mi-delta');
      delta.append(element('small','mi-direction',t.relative));
      const diff = active.score - reference.score;
      const pct = active.price/reference.price-1;
      const scoreDelta = new Intl.NumberFormat(locale,{signDisplay:'exceptZero',maximumFractionDigits:2}).format(diff);
      for (const [value,label,gain] of [[scoreDelta, metric === 'ui' ? 'Elo' : t.score, diff > 0],
        [percentage.format(pct), t.price, pct < 0]]) {
        const item = element('div',gain ? 'mi-gain' : '');
        item.append(element('small','',label),element('strong','',value));
        delta.append(item);
      }
      pair.append(delta);
      const matrix = element('div','mi-matrix');
      for (const key of dimensions) {
        const title = t[key];
        if (key === metric) continue;
        const line = element('button','mi-cross');
        line.disabled = active[key] == null || reference[key] == null;
        line.setAttribute('aria-label',indexTitle(key) + ' · ' + [active,reference].map(r=>r.name + ' ' + (r[key] ?? '—')).join(' / '));
        line.append(element('span','',key === 'ui' ? title + ' · Elo' : title));
        for (const model of [active, reference]) {
          const cell = element('b','', model[key] ?? '—');
          cell.style.setProperty('--vendor', color(model));
          cell.dataset.slot = model === active ? 'A' : 'B';
          line.append(cell);
        }
        line.onclick = () => {
          selected = active.id;
          comparison = reference.id;
          el('[type=radio][value="' + key + '"]').click();
        };
        matrix.append(line);
      }
      pair.append(matrix);
    }
    drawChart();
    renderTable(false);
  }

  function renderEstimate(profile) {
    const panel = el('.mi-estimate');
    const show = profile && active && reference;
    panel.replaceChildren();
    panel.hidden = !show;
    if (!show) return;
    const costA = projectedCost(profile,active), costB = projectedCost(profile,reference);
    const result = {tokens:[...profile.totals.values()].reduce((a,b)=>a+b,0), costA,costB,difference:costA-costB};
    const amount = new Intl.NumberFormat(locale, {style:'currency', currency:'USD',currencyDisplay:'narrowSymbol',
      maximumFractionDigits:Math.abs(result.difference) < .01 ? 6 : 2});
    const headline = element('div','mi-volume');
    headline.append(element('strong','',t.estimate),element('span','',result.tokens.toLocaleString(locale)+' '+t.tokens));
    panel.append(headline);
    for (const [slot,model,cost] of [['A',active,result.costA],['B',reference,result.costB]]) {
      const item = element('div','mi-cost');
      item.style.setProperty('--vendor',color(model));
      item.append(element('span','',slot+' · '+model.name),element('strong','',amount.format(cost)));
      panel.append(item);
    }
    const diff = element('div',result.difference < 0 ? 'mi-gain' : '');
    diff.append(element('span','',t.relative), element('strong','',(result.difference > 0 ? '+' : '')+amount.format(result.difference)));
    const fmt = n => n.toLocaleString(locale);
    const parts = [[t.input,profile.input],[t.output,profile.output],[t.read,profile.read],[t.write,profile.write],[t.unknown,profile.unknown]];
    const detail = element('small','mi-breakdown');
    for (const [label,n] of parts) if (n) detail.append(element('span','',label+' '+fmt(n)));
    panel.append(diff,detail,element('small','',t.costNote));
  }

  function renderTable(reset = true) {
    const query = el('[type=search]').value.toLowerCase().trim();
    const provider = el('.mi-filters select').value;
    const efficient = el('[type=checkbox]').checked;
    root.querySelectorAll('.mi-provider').forEach(item => item.setAttribute('aria-pressed',String(item.dataset.provider === provider)));
    const profile = mine && usageRows.length ? usageProfile(models,usageRows) : null;
    const usage = mine ? profile?.totals ?? new Map() : null;
    const matched = usage?.size ? profile : null;
    highlightProvider(provider,usage);
    renderEstimate(matched);
    explorer.update({active,reference,rows,t,metric,share:Number(el('.mi-mix input').value),profile:matched,
      money,percentage,modelMark,color,chooseB(row) { comparison=row.id; showSelection(); }});
    el('.mi-message').textContent = (mine ? (usageState === 'ready' ? t.unused : t[usageState]) : t.empty) + ' ';
    const list = rows.filter(r => (!usage || usage.has(r.id)) && (!provider || vendor(r) === provider) && (!efficient || r.efficient)
      && (r.name + ' ' + r.id).toLowerCase().includes(query));
    sortRankings(list,sort,direction);
    const places = dimensions.map(key => metricPlaces(rows,key));
    // Scale each metric independently. Keep ties and filter results the same shade.
    const lastPlaces = places.map(column => Math.max(1,...column.values()));
    const rankBy = dimensions.includes(sort) ? sort : metric;
    const ranks = places[dimensions.indexOf(rankBy)];
    el('th[data-key=position] button').setAttribute('aria-label', t.rank + ' · ' + t[rankBy]);
    for (const key of dimensions) {
      const header = el('th[data-key="' + key + '"]');
      header.querySelector('button').setAttribute('aria-label',indexTitle(key));
    }
    el('.mi-count').textContent = list.length;
    el('.mi-empty').hidden = !!list.length;
    root.querySelectorAll('th').forEach(th => th.setAttribute('aria-sort',
      th.dataset.key !== sort ? 'none' : direction === 1 ? 'ascending' : 'descending'));
    const body = el('tbody');
    const focusId = body.contains(document.activeElement) ? document.activeElement.dataset.id : null;
    const fragment = document.createDocumentFragment();
    let focus;
    for (const row of list) {
      const tr = element('tr',row === active ? 'mi-selected' : row === reference ? 'mi-reference' : '');
      tr.style.setProperty('--vendor', color(row));
      const name = element('button','mi-name',row.name);
      name.prepend(modelMark(row));
      name.dataset.id = row.id;
      if (row === active || row === reference) name.dataset.slot = row === active ? 'A' : 'B';
      name.setAttribute('aria-pressed',String(row === active));
      if (focusId === row.id) focus = name;
      tr.onclick = () => {
        choose(row);
        const panel = el('.mi-compare');
        if (panel.getBoundingClientRect().bottom < 80) panel.scrollIntoView({block:'nearest'});
      };
      const cell = element('td','');
      cell.append(name);
      if (row.efficient) {
        const badge = element('span','mi-efficient','↗');
        badge.setAttribute('role','img');
        badge.setAttribute('aria-label',t.frontier);
        cell.append(badge);
      }
      if (usage) cell.append(element('small','mi-usage',usage.get(row.id).toLocaleString(locale) + ' ' + t.tokens));
      if (row !== active && row !== reference) {
        const pin = element('button','mi-pin','+ B');
        pin.setAttribute('aria-label',t.setB+' · '+row.name);
        pin.onclick = event => {
          event.stopPropagation();
          comparison = row.id;
          showSelection();
          el('.mi-reference .mi-name')?.focus({preventScroll:true});
        };
        cell.append(pin);
      }
      tr.append(element('td','',ranks.get(row[rankBy]) ?? '—'),cell);
      dimensions.forEach((key,i) => {
        const value = row[key];
        const td = element('td','');
        const mark = element('span','mi-result',value ?? '—');
        const place = places[i].get(value);
        if (place === 1) mark.classList.add('mi-top');
        if (place && lastPlaces[i] > 1) {
          const strength = (lastPlaces[i] - place) / (lastPlaces[i] - 1);
          td.style.setProperty('--mi-heat', (18 * strength ** 2).toFixed(2) + '%');
        }
        if (value == null) mark.classList.add('mi-missing');
        if (key === sort) mark.classList.add('mi-current');
        td.append(mark);
        tr.append(td);
      });
      for (const field of ['input','output','price']) tr.append(element('td','',money(row[field])));
      for (const td of tr.cells) if (td !== cell) td.className = 'tm-ui-number';
      fragment.append(tr);
    }
    body.replaceChildren(fragment);
    focus?.focus({preventScroll:true});
    if (reset) el('.mi-scroll').scrollTop = 0;
  }
  function renderSources() {
    el('.mi-attribution').textContent = [
      t.source + ' · Artificial Analysis (artificialanalysis.ai) ' + t.via + ' OpenRouter (openrouter.ai/rankings) · ' + date(dates.aaDate),
      t.source + ' · Design Arena (www.designarena.ai) ' + t.via + ' OpenRouter (openrouter.ai/rankings) · ' + date(dates.uiDate),
      t.license + ' · https://creativecommons.org/licenses/by/4.0/',
      t.rates + ' · models.dev/api.json · OpenRouter · ' + date(dates.priceDate) + ' · MIT'
    ].join('\n');
  }

  function updateStatus() {
    const time = stamp => new Date(stamp).toLocaleString(locale, {dateStyle:'short',timeStyle:'short'});
    const info = dates.generatedAt ? t.published + ' ' + time(dates.generatedAt) : t.builtIn;
    const parts = [info];
    if (checkedAt) parts.push(t.checked + ' ' + time(checkedAt));
    if (pending || failed) parts.push(pending ? t.checking : t.offline);
    el('.mi-warning').textContent = failed && !pending ? ' · ' + t.offline : '';
    el('.mi-sync span').textContent = parts.join(' · ');
    el('.mi-sync').dataset.state = pending ? 'pending' : failed ? 'offline' : 'ready';
    el('.mi-sync button').disabled = pending;
  }

  function apply(result) {
    checkedAt = result.checkedAt;
    failed = !!result.failed;
    if (result.feed.generatedAt > (dates.generatedAt ?? 0)) {
      dates = result.feed;
      models = dates.models;
      refresh();
      renderSources();
    }
  }

  async function check(manual = false) {
    if (pending || disposed || !visible) return;
    clearTimeout(timer);
    pending = true;
    let retryAt;
    updateStatus();
    try {
      if (!checkedAt && !manual) {
        const cached = await backend.call('cached');
        if (disposed || !visible) return;
        apply(cached);
      }
      const result = await backend.call(manual ? 'refresh' : 'check');
      retryAt = result.retryAt;
      if (!disposed) apply(result);
    } catch {
      failed = true;
    } finally {
      pending = false;
      if (!disposed) {
        updateStatus();
        const next = failed ? retryAt || Date.now() + 900000 : checkedAt + 3600000;
        if (visible) timer = setTimeout(check, Math.max(1000, next - Date.now()));
      }
    }
  }

  setup();
  check();
  return {
    update(next) {
      const wasVisible = visible;
      visible = next.visible !== false;
      if (!visible) clearTimeout(timer);
      else if (!wasVisible) check();
      const changed = wasVisible !== visible || context.getDeviceFilter !== next.getDeviceFilter
        || context.period !== next.period || context.source !== next.source;
      context = next;
      if (mine && changed) {
        syncUsage();
        renderTable(false);
      }
      if (next.locale === locale) return;
      const values = ['.mi-budget select','.mi-mix input','.mi-filters select','[type=search]'];
      const saved = values.map(selector => el(selector).value);
      const frontier = el('[type=checkbox]').checked;
      observer.disconnect();
      locale = next.locale;
      t = labels(locale);
      setup();
      el(values[0]).value = saved[0];
      el(values[1]).value = saved[1];
      refresh();
      el(values[2]).value = saved[2];
      el(values[3]).value = saved[3];
      el('[type=checkbox]').checked = frontier;
      renderTable();
    },
    dispose() { disposed = true; stopUsage?.(); clearTimeout(timer); cancelAnimationFrame(frame); observer.disconnect(); root.remove(); }
  };
}
