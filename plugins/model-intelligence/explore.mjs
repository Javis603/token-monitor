import { alternatives, projectedCost } from './ranking.mjs';

function node(tag, cls, text) {
  const el = document.createElement(tag);
  el.className = cls;
  if (text != null) el.textContent = text;
  return el;
}

function trend(points, key, label, format) {
  const item = node('div','mi-series');
  const values = points.filter(p => p[key] != null);
  const first = values[0], last = values.at(-1);
  item.append(node('span','',label));
  if (!first) { item.append(node('b','','—')); return item; }
  const amount = node('b','',format(last[key]));
  const stamp = node('small','',last.day);
  const info = node('div','mi-lab-head');
  info.append(amount,stamp);
  item.append(info);
  if (values.length > 1) {
    const min = Math.min(...values.map(p => p[key])), max = Math.max(...values.map(p => p[key]));
    const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
    svg.setAttribute('viewBox','0 0 320 52');
    svg.setAttribute('preserveAspectRatio','none');
    svg.setAttribute('aria-hidden','true');
    const coordinates = values.map(p => ({
      x:3 + 314 * (Date.parse(p.day)-Date.parse(first.day)) / (Date.parse(last.day)-Date.parse(first.day)),
      y:max === min ? 26 : 48 - 44*(p[key]-min)/(max-min)
    }));
    const line = document.createElementNS(svg.namespaceURI,'polyline');
    const path = coordinates.map(p=>p.x+','+p.y).join(' ');
    line.setAttribute('points',path);
    const area = document.createElementNS(svg.namespaceURI,'polygon');
    area.setAttribute('points','3,52 '+path+' 317,52');
    svg.append(area,line);
    const chart = node('div','mi-trace');
    const cursor = node('i','');
    const slider = node('input','');
    slider.type = 'range';
    slider.min = '0';
    slider.max = String(values.length-1);
    slider.setAttribute('aria-label',label);
    function inspect(index) {
      const point = values[index];
      amount.textContent = format(point[key]);
      stamp.textContent = point.day;
      cursor.style.left = coordinates[index].x/320*100+'%';
      cursor.style.top = coordinates[index].y/52*100+'%';
      slider.value = String(index);
      slider.setAttribute('aria-valuetext',point.day+' · '+amount.textContent);
    }
    slider.oninput = () => inspect(Number(slider.value));
    slider.onpointermove = event => {
      const box = slider.getBoundingClientRect();
      const x = (event.clientX-box.left)/box.width*320;
      const nearest = coordinates.reduce((best,p,i) => Math.abs(p.x-x)<Math.abs(coordinates[best].x-x) ? i : best,0);
      inspect(nearest);
    };
    slider.onpointerleave = () => inspect(values.length-1);
    inspect(values.length-1);
    chart.append(svg,cursor,slider);
    const extent = node('div','mi-lab-head');
    extent.append(node('small','',first.day),node('small','',last.day));
    item.append(chart,extent);
  }
  return item;
}

export function createExplorer(ui,backend) {
  let mode = '', pins = [];
  const panel = node('div','mi-explorer');
  const bar = node('div','mi-modes');
  const body = node('div','mi-lab');
  panel.append(bar,body);
  function render(state) {
    const {active,reference,rows,t,metric,share,profile,money,percentage,chooseB,modelMark,color} = state;
    panel.hidden = !active;
    if (!active) return;
    const cost = row => profile ? projectedCost(profile,row) : row.price;
    const format = value => profile ? money(Number(value.toPrecision(5))) : money(value);
    const pair = [active,reference].filter(Boolean);
    const extras = pins.map(id=>rows.find(row=>row.id === id)).filter(row=>row && !pair.includes(row));
    const picked = [...pair,...extras];
    function button(label, click) { return ui.button({label,onClick:click}); }
    function model(row) {
      const line = node('span','mi-lab-name',row.name);
      line.style.setProperty('--vendor',color(row));
      line.prepend(modelMark(row));
      return line;
    }
    const modes = ['alternatives','shortlist','history'];
    if (!bar.childElementCount) {
      for (const key of modes) {
        const tab = button('',()=>{ mode = mode === key ? '' : key; render(current); });
        tab.dataset.mode = key;
        bar.append(tab);
      }
    }
    for (const tab of bar.children) {
      const key = tab.dataset.mode;
      tab.textContent = t[key]+(key === 'shortlist' ? '  '+picked.length+'/5' : '');
      tab.setAttribute('aria-expanded',String(mode === key));
    }
    body.replaceChildren();
    body.hidden = !mode;
    if (!mode) return;
    const header = node('div','mi-lab-head');
    body.append(header);
    if (mode === 'history') {
      header.append(model(active),node('small','',t.localHistory));
      const graphs = node('div','mi-trends');
      body.append(graphs);
      const rowsNode = node('div','mi-observations');
      body.append(rowsNode);
      backend.call('history',{id:active.id,slug:active.slug}).then(points=>{
        if (!body.contains(graphs)) return;
        const daily = points.map(p=>({...p,price:(p.input*share+p.output*(100-share))/100}));
        graphs.append(trend(daily,metric,t[metric],String),trend(daily,'price',t.price+' · '+t.unit,formatRate));
        if (points.length < 2) rowsNode.append(node('small','',t.historyEmpty));
        else {
          const details = node('details','');
          details.append(node('summary','',t.history+' · '+points.length));
          for (const p of daily.reverse()) {
            const row = node('div','mi-observation');
            row.append(node('span','',p.day),node('b','',p[metric] ?? '—'),node('span','',formatRate(p.price)));
            details.append(row);
          }
          rowsNode.append(details);
        }
      }).catch(()=>{ rowsNode.textContent = t.offline; });
      return;
    }
    function formatRate(n) { return money(Number(n.toPrecision(12))); }
    const unit = profile ? t.estimate : t.unit;
    if (mode === 'alternatives') {
      const tolerance = metric === 'ui' ? 30 : 3;
      const choices = alternatives(rows,active,tolerance,cost);
      header.append(model(active),node('small','',t[metric]+' ≥ '+(active.score-tolerance)+' · '+unit+' < '+format(cost(active))));
      if (!choices.length) body.append(node('small','',t.noAlternative));
      for (const row of choices) {
        const option = node('div','mi-option');
        option.append(model(row),node('span','',t[metric]+' '+row.score),node('b','',format(cost(row))),
          node('strong','',percentage.format(cost(row)/cost(active)-1)),button(t.setB,()=>chooseB(row)));
        body.append(option);
      }
      return;
    }
    const options = rows.filter(row=>!picked.includes(row)).sort((a,b)=>a.name.localeCompare(b.name))
      .map(row=>({label:row.name,value:row.id}));
    const add = ui.select({label:t.add,options:[{label:t.add,value:''},...options]});
    add.disabled = picked.length >= 5 || !options.length;
    add.onchange = () => {
      if (!add.value || picked.length >= 5) return;
      pins = [...extras.map(row=>row.id),add.value];
      render(current);
    };
    header.append(node('small','',unit),add);
    const cards = node('div','mi-deck');
    body.append(cards);
    for (const [i,row] of picked.entries()) {
      const card = node('div','mi-choice');
      const title = node('div','mi-choice-head');
      title.append(node('b','',String.fromCharCode(65+i)),model(row));
      if (i>=2) {
        const remove = button('×',()=>{pins=pins.filter(id=>id!==row.id);render(current);});
        remove.setAttribute('aria-label',t.remove+' · '+row.name);
        title.append(remove);
      }
      card.append(title,node('strong','',format(cost(row))));
      for (const key of ['intelligence','engineering','ui']) {
        const line = node('div','mi-stat');
        const value = row[key];
        if (value != null && picked.every(m=>m[key] == null || m[key]<=value)) line.classList.add('mi-best');
        line.append(node('span','',t[key]),node('b','',value ?? '—'));
        card.append(line);
      }
      cards.append(card);
    }
  }
  let current;
  return {panel,update(state) {current=state;render(state);},reset(){pins=[];mode='';}};
}
