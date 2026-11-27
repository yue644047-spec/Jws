const select = document.getElementById('view-select');
const sheets = [...document.querySelectorAll('.sheet')];
const shortcuts = [...document.querySelectorAll('[data-view]')];
const viewport = document.getElementById('viewport');
const canvas = document.getElementById('canvas');
const zoomOut = document.getElementById('zoom-out');
const zoomIn = document.getElementById('zoom-in');
let zoom = 1;

function resizeCanvas() {
  const gutter = viewport.clientWidth <= 900 ? 8 : 40;
  canvas.style.width = Math.max(240, Math.min(1800, viewport.clientWidth - gutter)) * zoom + 'px';
  document.getElementById('zoom-level').textContent = Math.round(zoom * 100) + '%';
  zoomOut.disabled = zoom <= 1;
  zoomIn.disabled = zoom >= 3;
}
function show(id) {
  if (id === 'multiagent-writing') id = 'multiagent-collaboration';
  if (!sheets.some(sheet => sheet.id === id)) id = 'architecture';
  select.value = id;
  for (const sheet of sheets) sheet.classList.toggle('active', sheet.id === id);
  for (const button of shortcuts) button.setAttribute('aria-pressed', String(button.dataset.view === id));
  document.getElementById('png').href = id + '.png';
  document.getElementById('svg').href = id + '.svg';
  zoom = 1;
  resizeCanvas();
  viewport.scrollLeft = 0;
}
function navigate(id) { show(id); location.hash = select.value; }
select.addEventListener('change', () => navigate(select.value));
for (const button of shortcuts) button.addEventListener('click', () => navigate(button.dataset.view));
zoomOut.addEventListener('click', () => { zoom = Math.max(1, zoom - .25); resizeCanvas(); });
zoomIn.addEventListener('click', () => { zoom = Math.min(3, zoom + .25); resizeCanvas(); });
document.getElementById('fit').addEventListener('click', () => { zoom = 1; resizeCanvas(); viewport.scrollLeft = 0; });
document.getElementById('print').addEventListener('click', () => print());
addEventListener('hashchange', () => show(location.hash.slice(1)));
addEventListener('resize', resizeCanvas);
show(location.hash.slice(1));
