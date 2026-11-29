const finite=(value,min=0,max=Number.MAX_SAFE_INTEGER)=>Number.isFinite(value)&&value>=min&&value<=max;
const timestamp=value=>finite(value,0,8640000000000000);
const fmt=new Intl.NumberFormat('zh-TW',{maximumFractionDigits:2});
function make(tag,text,className){
  const element=document.createElement(tag);
  if(text!==undefined) element.textContent=text;
  if(className) element.className=className;
  return element;
}

export const resourceMetrics = [
  { name: 'CPU 使用率', unit: '%', get: row => finite(row.cpuPercent, 0, 100) ? row.cpuPercent : null, fixed: 100 },
  { name: 'GPU 使用率', unit: '%', get: row => finite(row.gpuPercent, 0, 100) ? row.gpuPercent : null, fixed: 100 },
  { name: 'RAM 使用量', unit: 'GiB', get: row => finite(row.ramUsedBytes) ? row.ramUsedBytes / 1024 ** 3 : null },
  { name: '磁碟使用量', unit: 'GiB', get: row => finite(row.diskUsedBytes) ? row.diskUsedBytes / 1024 ** 3 : null },
  { name: '溫度', unit: '°C', get: row => finite(row.temperatureC, -100) ? row.temperatureC : null },
];

function svg(tag, attributes, text) {
  const item = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attributes)) item.setAttribute(key, value);
  if (text) item.textContent = text;
  return item;
}

function chart(spec, group, scale, bounds, comparing, nodeName, time) {
  const panel = make('article', '', 'panel history-chart');
  const title = spec.name + '（' + spec.unit + '）';
  panel.append(make('h3', comparing ? title + ' · ' + nodeName(group.id) : title));
  const timeline = group.samples.filter(sample => timestamp(sample.sampledAt));
  const values = timeline.map(spec.get).filter(value => value !== null);
  if (!values.length) {
    panel.append(make('p', 'UNKNOWN · 尚無有效採樣', 'muted work-note'));
    return panel;
  }
  const graph = svg('svg', {
    viewBox: '0 0 460 128', role: 'img', 'aria-label': nodeName(group.id) + ' · ' + title + '變化圖。明細見採樣資料表。',
  });
  const [first, last] = bounds;
  const [min, max] = scale;
  for (const [y, value] of [[16, max], [58, (min + max) / 2], [100, min]]) {
    graph.append(svg('line', { x1: 45, x2: 448, y1: y, y2: y, class: 'chart-grid' }),
      svg('text', { x: 41, y: y + 4, 'text-anchor': 'end', class: 'chart-axis' }, fmt.format(value)));
  }
  let previous = null;
  let path = '';
  for (const row of timeline) {
    const value = spec.get(row);
    if (value === null) {
      previous = null;
      continue;
    }
    const x = last === first ? 246.5 : 45 + 403 * (row.sampledAt - first) / (last - first);
    const y = 100 - 84 * (value - min) / (max - min);
    const command = previous !== null && (row.continuous ?? row.sampledAt - previous <= 15000) ? 'L' : 'M';
    path += command + x.toFixed(2) + ' ' + y.toFixed(2);
    graph.append(svg('circle', { cx: x, cy: y, r: 2.6, class: 'chart-point' }));
    previous = row.sampledAt;
  }
  graph.append(svg('path', { d: path, class: 'chart-line' }));
  panel.append(graph, make('p', values.length + ' 筆有效讀數 · ' + time(timeline[0].sampledAt) +
    ' 至 ' + time(timeline.at(-1).sampledAt), 'muted work-note'));
  return panel;
}
export function renderResourceCharts(container,groups,{name,time}){
  const timeline=groups.flatMap(group=>group.samples).filter(sample=>timestamp(sample.sampledAt));
  if(!timeline.length){container.replaceChildren();return;}
  const times=timeline.map(sample=>sample.sampledAt);
  const bounds=[Math.min(...times),Math.max(...times)];
  container.replaceChildren(...resourceMetrics.flatMap(spec=>{
    const values=timeline.map(spec.get).filter(value=>value!==null);
    const scale=[Math.min(0,...values),spec.fixed??Math.max(1,...values)];
    return groups.map(group=>chart(spec,group,scale,bounds,groups.length>1,name,time));
  }));
}
