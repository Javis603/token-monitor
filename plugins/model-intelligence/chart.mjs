const brands = {
  amazon:'Amazon', anthropic:'Anthropic', baidu:'Baidu', cohere:'Cohere', deepseek:'DeepSeek',
  google:'Google', inclusionai:'inclusionAI', kt:'KT', liquid:'Liquid AI', meta:'Meta',
  minimax:'MiniMax', mistralai:'Mistral AI', moonshotai:'Moonshot AI', nvidia:'NVIDIA',
  openai:'OpenAI', qwen:'Qwen', reflection:'Reflection', stepfun:'StepFun', tencent:'Tencent',
  thinkingmachines:'Thinking Machines', upstage:'Upstage', 'x-ai':'xAI', xiaomi:'Xiaomi', 'z-ai':'Z.ai'
};

export function vendor(row) { return row.id.split('/')[0]; }
function fallbackColor(row) {
  return ({ google: '#428cf4', anthropic: '#e08154', openai: '#13ad94',
    minimax: '#ae79e9', qwen: '#8675ed', 'z-ai': '#e2a22f', deepseek: '#5174d8',
    moonshotai:'#df76a8', 'x-ai':'#89a5c5', mistralai:'#e49538', stepfun:'#3da4be',
    meta:'#6699f0', xiaomi:'#f09454', nvidia:'#77ab4d', amazon:'#d99452', cohere:'#cd7295'
  })[vendor(row)] ?? '#8999ae';
}

export function presentation(ui) {
  function vendorName(id) {
    return ui.providerName(id) ?? brands[id] ?? id;
  }
  function color(row) {
    const native = ui.providerColor(vendor(row));
    // Ink-only marks need a distinct series colour on a dark or light chart.
    return native && !/^#(?:0{6}|f{6}|16191e)$/i.test(native) ? native : fallbackColor(row);
  }
  function modelMark(row) {
    const icon = ui.modelIcon(row.id) ?? ui.providerIcon(vendor(row));
    const mark = icon ?? document.createElement('span');
    mark.classList.add('mi-mark');
    if (!icon) {
      mark.classList.add('mi-dot');
      mark.setAttribute('aria-hidden', 'true');
    }
    return mark;
  }
  return {vendorName, color, modelMark};
}

function svg(tag, attributes, text) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  if (text != null) node.textContent = text;
  return node;
}

export function plot(ui, container, rows, active, reference, metric, pick, label, t, money) {
  const { color, modelMark } = presentation(ui);
  const width = container.clientWidth;
  const focused = container.contains(document.activeElement);
  container.replaceChildren();
  if (!width || !rows.length) return;
  const height = 280;
  const low = metric === 'ui' ? Math.floor(rows.at(-1).score / 100) * 100 : 0;
  const step = metric === 'ui' ? 100 : 10;
  const high = Math.ceil(rows[0].score / step) * step + step / 2;
  const left = metric === 'ui' ? 42 : 30;
  const bottom = height - 28;
  const min = Math.log10(Math.min(...rows.map(r => r.price))) - 0.08;
  const max = Math.max(min + 1, Math.log10(Math.max(...rows.map(r => r.price))) + 0.1);
  const x = price => left + (width - left - 20) * (Math.log10(price) - min) / (max - min);
  const y = score => bottom - (score - low) * (bottom - 16) / (high - low);
  const canvas = ui.chart({label, width, height});
  container.append(canvas);
  for (let score = low; score <= high; score += step) {
    canvas.append(svg('line', {x1:left, x2:width-8, y1:y(score), y2:y(score)}),
      svg('text', { x: left - 9, y: y(score) + 4, 'text-anchor':'end' }, score));
  }
  let previous = -80;
  for (let exp = Math.floor(min); exp <= max; exp++) {
    for (const multiple of [1, 2, 5]) {
      const value = multiple * 10 ** exp;
      const pos = x(value);
      if (pos < left || pos > width - 19 || pos - previous < 47) continue;
      previous = pos;
      canvas.append(svg('text', { x: pos, y: bottom + 21, 'text-anchor':'middle' }, money(value)));
    }
  }
  const frontier = rows.filter(row => row.efficient).reverse();
  const path = frontier.map(r => x(r.price) + ',' + y(r.score)).join(' ');
  const id = 'mi-' + crypto.randomUUID();
  const gradient = svg('linearGradient', {id, x2:0, y2:1});
  for (const [offset, alpha] of [[0,.18],[1,0]]) {
    gradient.append(svg('stop', {offset, 'stop-color':'var(--plugin-chart)', 'stop-opacity':alpha}));
  }
  canvas.append(gradient, svg('polygon', {points:x(frontier[0].price) + ',' + bottom + ' ' + path + ' ' +
    x(frontier.at(-1).price) + ',' + bottom, fill:'url(#' + id + ')'}),
  svg('polyline', {points:path, class:'mi-frontier'}));
  const priority = row => row === active ? 3 : row === reference ? 2 : row.efficient ? 1 : 0;
  const labels = [];
  const ordered = [...rows].sort((a,b) => priority(b) - priority(a));
  for (const row of ordered.filter(priority)) {
    const slot = row === active ? 'A' : row === reference ? 'B' : '';
    const cx = x(row.price), cy = y(row.score);
    const node = svg('text', {class:'mi-label'}, row.name);
    if (slot) {
      node.dataset.slot = slot;
      node.prepend(svg('tspan', {'font-weight':800}, slot+' · '));
    }
    canvas.append(node);
    // Try both sides of the point before shortening a selected label to A or B.
    function place() {
      const size = node.getComputedTextLength();
      if (size > width-left-5) return false;
      const positions = [[cx-size/2,cy-21]];
      if (row === active && reference && Math.abs(cx-x(reference.price)) < size+30 &&
          Math.abs(cy-y(reference.score)) < 20) {
        positions.unshift([cx < x(reference.price) ? cx-size+6 : cx-6,cy-21]);
      }
      if (slot) positions.push([cx-size,cy-21],[cx,cy-21],[cx-size-17,cy+4],[cx+17,cy+4],[cx-size/2,cy+29],[cx-size/2,cy-42]);
      for (const [offset,base] of positions) {
        const start = Math.max(left+2,Math.min(width-size-2,offset));
        if (base < 11 || base > bottom-3 ||
            labels.some(b => Math.abs(base-b.y) < 17 && start < b.end+9 && start+size > b.start-9) ||
            rows.some(r => Math.abs(y(r.score)-base+4) < (priority(r)>1 ? 16 : 11) &&
              x(r.price) > start-8 && x(r.price) < start+size+8)) continue;
        labels.push({start,end:start+size,y:base});
        node.setAttribute('x', start);
        node.setAttribute('y', base);
        return true;
      }
      return false;
    }
    if (!place()) {
      node.textContent = slot;
      if (!slot || !place()) node.remove();
    }
  }
  // A single point can represent several models at identical rates and scores.
  const groups = new Map();
  for (const row of ordered) {
    const key = row.price + '/' + row.score;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const guide = svg('path', {class:'mi-guide',fill:'none','stroke-dasharray':'3 4'});
  canvas.append(guide);
  for (const group of [...groups.values()].reverse()) {
    const row = group[0];
    const cx = x(row.price), cy = y(row.score);
    if (row === active || row === reference) {
      canvas.append(svg('circle', {cx, cy, r:10, fill:'none', stroke: color(row),
        'stroke-width':2, 'stroke-dasharray': row === active ? 'none' : '3 2'}));
    }
    const dot = document.createElement('button');
    dot.type = 'button';
    dot.className = 'mi-point';
    dot.tabIndex = row === active ? 0 : -1;
    dot.style.left = cx + 'px';
    dot.style.top = cy + 'px';
    dot.style.setProperty('--vendor', color(row));
    dot.classList.toggle('mi-prominent', !!priority(row));
    dot.setAttribute('aria-pressed', String(row === active));
    group.sort((a,b) => a.id.localeCompare(b.id));
    const message = [group.map(item => item.name).join(' / '), row.score, money(row.price)].join(' · ');
    if (group.length > 1) dot.dataset.count = group.length;
    dot.setAttribute('aria-label', message);
    dot.dataset.price = row.price;
    dot.dataset.models = group.map(item => item.id).join(' ');
    dot.dataset.providers = group.map(vendor).join(' ');
    const content = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = group.map(item => item.name).join(' / ');
    if (group.length === 1) {
      title.style.setProperty('--vendor', color(row));
      title.prepend(modelMark(row));
    }
    const details = document.createElement('div');
    details.textContent = ['#' + row.position, (metric === 'ui' ? 'Elo' : t.score) + ' ' + row.score,
      t.price + ' ' + money(row.price)].join('  ·  ');
    content.append(title, details);
    const tip = ui.tooltip(dot, content);
    tip.classList.add('mi-tip');
    tip.addEventListener('beforetoggle', event => {
      if (event.newState === 'open') {
        guide.setAttribute('d', 'M' + left + ' ' + cy + 'H' + cx + 'V' + bottom);
      } else {
        guide.removeAttribute('d');
      }
    });
    container.append(dot, tip);
    dot.addEventListener('click', () => pick(group[(group.indexOf(active) + 1) % group.length]));
  }
  const points = [...container.querySelectorAll('.mi-point')].sort((a,b) => a.dataset.price - b.dataset.price);
  if (focused) container.querySelector('[tabindex="0"]').focus({preventScroll:true});
  container.onkeydown = event => {
    const delta = {ArrowLeft:-1, ArrowRight:1, ArrowUp:-1, ArrowDown:1}[event.key];
    if (!delta) return;
    event.preventDefault();
    points[(points.indexOf(event.target) + delta + points.length) % points.length].focus({preventScroll:true});
  };
}
