// Интеграционный тест избранного во вкладке «Новости» раздела WATCHLIST.
// Прогоняет РЕАЛЬНЫЙ frontend/js/api.js через node:vm с мини-DOM и проверяет:
//   • строки компактной ленты рендерятся с флажком-bookmark справа
//     (та же SVG-иконка lucide «bookmark», что у избранных тикеров; красный,
//     если избрана / серый контур — если нет; позиционирование — в CSS, без
//     inline-стилей и onmouseover-обработчиков);
//   • лента сгруппирована по дням (.news-day-header), время — короткое ЧЧ:ММ
//     с полной датой в title;
//   • клик по флажку ставит/снимает избранное оптимистично и отправляет
//     POST /api/news/favorite;
//   • GET /api/news/favorites восстанавливает красные флажки без перезагрузки;
//   • ошибка сети откатывает флажок обратно.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failures = 0;
function assert(cond, msg) {
  if (cond) console.log('PASS:', msg);
  else { failures++; console.error('FAIL:', msg); }
}

// ---------- Мини-DOM ----------
class Node {
  constructor(tag) {
    this.tagName = (tag || '').toUpperCase();
    this._kids = [];
    this.parentNode = null;
    this.dataset = {};
    this.style = {};
    this.attrs = {};
    this.className = '';
    this.textContent = '';
    // синхронный «ризер» innerHTML — как в настоящем DOM: после
    // set innerHTML дочерние узлы доступны сразу, до microtask'ов
    this._renderFn = null;
  }
  get children() { return this._kids.filter(k => k.tagName !== '#TEXT'); }
  appendChild(n) { n.parentNode = this; this._kids.push(n); return n; }
  removeChild(n) { this._kids = this._kids.filter(k => k !== n); n.parentNode = null; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  // innerHTML: храним строку и парсим data-link кнопок/карточек для запросов
  set innerHTML(html) {
    this._html = html;
    if (this._renderFn) this._renderFn(html);
  }
  get innerHTML() { return this._html || ''; }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  querySelectorAll(sel) {
    const out = [];
    const walk = (n) => {
      for (const k of n._kids) {
        if (sel === '.news-item' && k.className === 'news-item') out.push(k);
        if (sel === 'button' && k._isFlagBtn) out.push(k);
        // span.favorite-flag внутри кнопки-флажка (bookmark-иконка)
        if (sel === '.favorite-flag' && k._isFlagSpan) out.push(k);
        // svg внутри флага — нужен updateNewsItemFlag для заливки избранного
        if (sel === 'svg' && k._isFlagSvg) out.push(k);
        walk(k);
      }
    };
    walk(this);
    // селектор вида .news-item[data-link="...\"] — поддержка CSS.escape не нужна
    const mAttr = /^\.news-item\[data-link="(.*)"\]$/.exec(sel);
    if (mAttr) return out.filter(n => n.dataset.link === mAttr[1]);
    return out;
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  closest(cls) {
    let n = this;
    while (n) { if (n.className === cls) return n; n = n.parentNode; }
    return null;
  }
}

const byId = {};
for (const id of ['news-panel', 'news-list', 'news-fav-list', 'notes-list']) byId[id] = new Node('div');

// Синхронный парсер отрисованного HTML: вытаскиваем блоки news-item с их
// data-link и флагом — этого достаточно тесту. Вызывается из сеттера
// innerHTML, как в настоящем DOM (узлы доступны сразу после записи).
function renderNewsItems(node, html) {
  node._kids = [];
  // class может быть "news-item" или "news-item is-fav" (избранная строка)
  const re = /<div class="news-item(?: is-fav)?" data-link="([^"]*)"[\s\S]*?<button[^>]*>([\s\S]*?)<\/button>/g;
  let m;
  while ((m = re.exec(html))) {
    const item = new Node('div');
    item.className = 'news-item';
    item.dataset.link = m[1];
    const btn = new Node('button');
    btn._isFlagBtn = true;
    // Внутри кнопки — span.favorite-flag с SVG-иконкой bookmark
    // (тот же флажок, что у избранных тикеров в списке)
    const span = new Node('span');
    span._isFlagSpan = true;
    const svg = new Node('svg');
    svg._isFlagSvg = true;
    span.appendChild(svg);
    btn.appendChild(span);
    // querySelector для updateNewsItemFlag: флаг-спан и svg внутри кнопки
    btn.querySelector = (sel) => (sel === '.favorite-flag' ? span : (sel === 'svg' ? svg : null));
    btn.innerHTML = m[2]; // храним сырой HTML флага для проверок цвета/иконок
    item.appendChild(btn);
    const a = new Node('a');
    item.appendChild(a);
    node.appendChild(item);
  }
}
byId['news-list']._renderFn = (html) => renderNewsItems(byId['news-list'], html);

const posts = [
  { title: 'Сбер: МСФО за квартал', publisher: 'Smart-Lab News', time: '01.10.2026 10:00', link: 'https://t.me/newssmartlab/111/' },
  { title: 'Лукойл дивиденды', publisher: 'Smart-Lab News', time: '30.09.2026', link: 'http://t.me/newssmartlab/222' },
];

// ---------- Сеть ----------
const favoritesStore = {}; // link -> {ticker,title}
let failNextFavoritePost = false;
let newsTelegramDelayMs = 0; // имитация медленного парсинга Telegram (лента «Новости»)
const fetchLog = [];
const fakeFetch = async (url, opts = {}) => {
  fetchLog.push({ url, method: opts.method || 'GET', body: opts.body });
  if (String(url).includes('/api/news/telegram/')) {
    if (newsTelegramDelayMs > 0) await new Promise(r => setTimeout(r, newsTelegramDelayMs));
    return { ok: true, status: 200, json: async () => ({ symbol: 'MOEX:SBER', news: posts }) };
  }
  // Список для вкладки «Избранные» (GET /api/news/favorites/list?ticker=...):
  // ветка ДО общей проверки /api/news/favorites — иначе «/list» совпадает с ней.
  if (String(url).includes('/api/news/favorites/list')) {
    const ticker = decodeURIComponent((String(url).match(/ticker=([^&]+)/) || [])[1] || '');
    const items = Object.entries(favoritesStore)
      .filter(([, m]) => (m.ticker || '') === ticker)
      .map(([link, m]) => ({ link, ticker: m.ticker, title: m.title, full_text: m.title, time: '01.10.2026 10:00' }));
    return { ok: true, status: 200, json: async () => ({ news: items }) };
  }
  if (String(url).includes('/api/news/favorites')) {
    return { ok: true, status: 200, json: async () => ({ favorites: { ...favoritesStore } }) };
  }
  if (String(url).includes('/api/news/favorite')) {
    if (failNextFavoritePost) { failNextFavoritePost = false; return { ok: false, status: 500, json: async () => ({}) }; }
    const p = JSON.parse(opts.body);
    const norm = p.link.replace(/^http:\/\//, 'https://').replace(/\/+$/, '');
    if (p.favorite) favoritesStore[norm] = { ticker: p.ticker, title: p.title };
    else delete favoritesStore[norm];
    return { ok: true, status: 200, json: async () => ({ status: 'ok' }) };
  }
  return { ok: false, status: 404, json: async () => ({}) };
};

// ---------- sandbox для api.js ----------
const sandbox = {
  console, setTimeout, clearTimeout, CSS: { escape: (s) => s },
  fetch: fakeFetch,
  AbortController: class { constructor() { this.signal = {}; } abort() {} },
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  sessionStorage: { getItem: () => 'news', setItem: () => {} },
  document: {
    getElementById: (id) => byId[id] || null,
    createElement: (t) => new Node(t),
    querySelectorAll: (sel) => (byId['news-list'].querySelectorAll(sel)),
    // api.js при загрузке вешает делегированный guard на a.news-link
    addEventListener() {},
    head: { appendChild: () => {} },
  },
  location: { protocol: 'http:', port: '8000' },
  getCurrentList: () => ({ activeSymbol: 'MOEX:SBER' }),
  switchBottomTab: () => {},
};
sandbox.window = sandbox;
vm.createContext(sandbox);
// state.js — РЕАЛЬНЫЙ и ПЕРВЫМ (как в index.html): объявляет единый escapeHtml,
// которым пользуется отрисовка ленты/вкладки «Избранные» в api.js. Он задаёт
// и свои getCurrentList/switchList — заглушку теста возвращаем после загрузки.
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'utils.js'), 'utf8'), sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'state.js'), 'utf8'), sandbox);
vm.runInContext(`window.getCurrentList = () => ({ activeSymbol: 'MOEX:SBER' });`, sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'api.js'), 'utf8'), sandbox);

(async () => {
  await sandbox.window.loadTickerNews('MOEX:SBER', true);
  await new Promise(r => setTimeout(r, 0)); // дождаться loadNewsFavorites

  const items = byId['news-list'].querySelectorAll('.news-item');
  assert(items.length === 2, 'Отрисованы обе новости как .news-item');
  assert(byId['news-list'].innerHTML.includes('data-link="https://t.me/newssmartlab/111"'),
    'Ссылка канонизирована (https, без хвостового слэша) в data-link');
  // Флажок — тот же bookmark (lucide SVG), что у избранных тикеров; эмодзи-флажки убраны
  assert(byId['news-list'].innerHTML.includes('<svg') && byId['news-list'].innerHTML.includes('m19 21-7-4-7 4V5'),
    'Флажок новости — SVG-иконка bookmark (та же, что в списке тикеров)');
  assert(!byId['news-list'].innerHTML.includes('⚑') && !byId['news-list'].innerHTML.includes('🚩'),
    'Старые текстовые флажки (⚑ / 🚩) больше не используются');
  assert(byId['news-list'].innerHTML.includes('class="news-fav-flag"')
         && byId['news-list'].innerHTML.includes('class="favorite-flag"'),
    'Кнопка-флажок использует классы .news-fav-flag / .favorite-flag (стиль избранного тикера)');
  // Компактная лента: позиционирование строки и флажка — в CSS (absolute
  // справа от текста), inline-стилей и inline-hover-обработчиков быть не должно.
  const cssText = fs.readFileSync(path.join(__dirname, '..', 'css', 'styles.css'), 'utf8');
  assert(/\.news-item\s*\{[^}]*position:\s*relative/.test(cssText)
         && /\.news-fav-flag\s*\{[^}]*position:\s*absolute[^}]*right:\s*8px/.test(cssText),
    'Флажок позиционируется CSS-ом у правого края строки (.news-fav-flag absolute right)');
  // Серый флажок виден только на строке под курсором/фокусом: по умолчанию
  // скрыт (opacity+visibility), :hover / :focus-within / .is-fav показывают.
  assert(/\.news-fav-flag\s*\{[^}]*opacity:\s*0[^}]*visibility:\s*hidden/.test(cssText),
    'Серый флажок скрыт по умолчанию (opacity: 0, visibility: hidden)');
  assert(/\.news-item:hover \.news-fav-flag[\s\S]*?\.news-item:focus-within \.news-fav-flag[\s\S]*?\.news-item\.is-fav \.news-fav-flag\s*\{[^}]*visibility:\s*visible/.test(cssText),
    'Флажок показывают :hover, :focus-within и избранные строки (.is-fav)');
  assert(/@media \(hover: none\)\s*\{\s*\.news-fav-flag\s*\{[^}]*visibility:\s*visible/.test(cssText),
    'На тач-экранах (hover: none) флажок виден всегда');
  assert(!/<div class="news-item[^"]*"[^>]*onmouseover/.test(byId['news-list'].innerHTML),
    'Hover-поведение переехало в CSS: инлайн onmouseover/onmouseout не используются');
  // Строка — ссылка (a.news-link): правый клик и Ctrl/Cmd-клик открывают
  // источник нативно, обычный левый клик гасит делегированный guard в api.js
  // (document.addEventListener('click', …, true) по a.news-link).
  assert(byId['news-list'].innerHTML.includes('class="news-row news-link"')
         && byId['news-list'].innerHTML.includes('target="_blank"'),
    'Строка новости — a.news-link (источник открывается правым/Ctrl-кликом, левый гасится)');
  assert(fs.readFileSync(path.join(__dirname, '..', 'js', 'api.js'), 'utf8')
           .includes("e.target.closest('a.news-link')"),
    'Левый клик по строке гасится делегированным guard-ом в api.js');
  assert(byId['news-list'].innerHTML.includes('class="news-row news-link"'),
    'Строка новости сохраняет класс news-row');
  // Серый текст ленты читаемый: тело новости и время — var(--text-2)
  // (вторичный цвет темы; раньше здесь был литерал #b2b5be, не тусклый #787b86)
  assert(/\.news-body\s*\{[^}]*color:\s*var\(--text-2\)/.test(cssText)
         && /\.news-time\s*\{[^}]*color:\s*var\(--text-2\)/.test(cssText),
    'Текст и время новости — вторичный цвет темы var(--text-2)');
  assert(!cssText.includes('.news-row-link'),
    'Стили ссылки-строки .news-row-link удалены (строка больше не кликабельна)');
  // Группировка по дням + короткое время с полной датой в title
  assert(byId['news-list'].innerHTML.includes('news-day-header')
         && byId['news-list'].innerHTML.includes('октября') && byId['news-list'].innerHTML.includes('сентября'),
    'Лента сгруппирована по дням (шапки с русскими названиями месяцев)');
  assert(/class="news-time" title="01\.10\.2026 10:00">\s*10:00\s*</.test(byId['news-list'].innerHTML),
    'Время в строке короткое (ЧЧ:ММ), полная дата — в title');
  assert(byId['news-list'].innerHTML.includes('color: #787b86') && !byId['news-list'].innerHTML.includes('#ef5350"><span'),
    'Изначально флажки серые (bookmark с серым контуром), избранного нет');

  // --- Клик по флажку первой новости: ставим избранное
  const firstLink = 'https://t.me/newssmartlab/111';
  const firstItem = items.find(i => i.dataset.link === firstLink);
  const btn = firstItem.children[0];
  btn.closest = (cls) => (btn.parentNode.className === cls ? btn.parentNode : null);
  await sandbox.window.toggleNewsFavorite(encodeURIComponent(firstLink), btn);
  assert(!!sandbox.window.newsFavorites[firstLink], 'Флажок сохранён в newsFavorites');
  assert(favoritesStore[firstLink], 'Избранное ушло на сервер (POST /api/news/favorite)');
  const postCall = fetchLog.find(f => f.method === 'POST' && f.url.includes('/api/news/favorite'));
  const body = JSON.parse(postCall.body);
  assert(body.favorite === true && body.ticker === 'SBER', 'POST содержит favorite=true и тикер SBER');
  // Красный bookmark: закрашенная SVG-иконка цвета #ef5350 (как у избранных тикеров)
  const flagSpan = btn.querySelector('.favorite-flag');
  assert(btn.innerHTML.includes('color: #ef5350') || (flagSpan && flagSpan.style.color === '#ef5350'),
    'После клика флажок стал красным bookmark (#ef5350)');
  assert(!!btn.attrs.class && btn.attrs.class.includes('favorite-filled'),
    'На флажке появился класс favorite-filled (закрашенный bookmark)');

  // --- Снятие флажка
  await sandbox.window.toggleNewsFavorite(encodeURIComponent(firstLink), btn);
  assert(!sandbox.window.newsFavorites[firstLink] && !favoritesStore[firstLink],
    'Повторный клик снимает избранное');

  // --- Ошибка сети: откат оптимистичной отметки
  failNextFavoritePost = true;
  await sandbox.window.toggleNewsFavorite(encodeURIComponent(firstLink), btn);
  assert(!sandbox.window.newsFavorites[firstLink],
    'При ошибке сервера флажок откатывается (не остаётся избранным локально)');

  // --- Восстановление из БД: вторая новость избрана на «сервере», лента перерисовывается
  const secondLink = 'https://t.me/newssmartlab/222';
  favoritesStore[secondLink] = { ticker: 'SBER', title: 'Лукойл дивиденды' };
  await sandbox.window.loadTickerNews('MOEX:SBER', true);
  await new Promise(r => setTimeout(r, 0));
  assert(!!sandbox.window.newsFavorites[secondLink], 'loadNewsFavorites подтянул избранное из БД');
  const html2 = byId['news-list'].innerHTML;
  // class может быть "news-item is-fav" — режем по общему префиксу
  const secondBlock = html2.split('<div class="news-item').find(b => b.startsWith(' is-fav" data-link="https://t.me/newssmartlab/222"'));
  assert(secondBlock && secondBlock.includes('favorite-filled') && secondBlock.includes('#ef5350'),
    'Избранная новость отрисована с красным закрашенным bookmark-флажком справа');
  assert(secondBlock && secondBlock.includes('is-fav'),
    'Строка избранной новости получила класс is-fav (лёгкая подсветка вместо красной рамки)');

  // --- ГЛАВНАЯ ПРОВЕРКА: избранные новости по тикеру тянутся из БД НАПРЯМУЮ,
  // без ожидания загрузки ленты «Новости» (парсинга Telegram). Эмулируем
  // медленный Telegram-эндпоинт (600 мс) и убеждаемся, что снимок флажков
  // (GET /api/news/favorites?ticker=...) приходит раньше его ответа.
  newsTelegramDelayMs = 600;
  favoritesStore[firstLink] = { ticker: 'SBER', title: 'Сбер: МСФО за квартал' };
  const favSnapshotBefore = fetchLog.length;
  const loadPromise = sandbox.window.loadTickerNews('MOEX:SBER', true);
  await new Promise(r => setTimeout(r, 50)); // лента ещё «парсит» Telegram
  const telegramStarted = fetchLog.slice(favSnapshotBefore)
    .some(f => String(f.url).includes('/api/news/telegram/'));
  assert(telegramStarted, 'Медленный запрос ленты «Новости» уже стартовал');
  assert(Object.keys(sandbox.window.newsFavorites).length > 0
         && !!sandbox.window.newsFavorites[firstLink],
    'Избранное по тикеру загружено из БД ДО ответа ленты «Новости» (без ожидания парсинга)');
  assert(!byId['news-list'].innerHTML.includes(firstLink),
    'Сама лента при этом ещё не отрисована — избранное её не дожидается');
  await loadPromise;
  assert(byId['news-list'].innerHTML.includes(firstLink),
    'Лента всё же дорисовалась после медленного Telegram-ответа');
  newsTelegramDelayMs = 0;

  // --- ВКЛАДКА «ИЗБРАННЫЕ НОВОСТИ»: полный путь renderNewsFavoritesTab →
  // fetch /api/news/favorites/list → drawNewsFavorites. Регрессия: хелперы
  // trimNewsTeaser/splitNewsTeaser/newsFlagBtnHtml были объявлены ВНУТРИ
  // loadTickerNews — drawNewsFavorites (функция уровня модуля) падала с
  // ReferenceError: splitNewsTeaser is not defined, ошибка гасилась try/catch,
  // и вкладка навсегда оставалась на «Загрузка избранного...» (данные с
  // сервера приходили, но не отрисовывались).
  favoritesStore[firstLink] = { ticker: 'SBER', title: 'Сбер: МСФО за квартал' };
  sandbox.window.newsFavoritesList = [];
  sandbox.window.newsFavoritesListTicker = null;
  await sandbox.window.renderNewsFavoritesTab(true);
  const favHtml = byId['news-fav-list'].innerHTML;
  assert(favHtml.includes(firstLink),
    'Вкладка «Избранные» отрисовала избранную новость из БД (drawNewsFavorites не падает)');
  assert(favHtml.includes('Избранные новости') && favHtml.includes('SBER'),
    'Шапка вкладки «Избранные» с тикером и счётчиком отрисована');
  assert(favHtml.includes('news-fav-count'),
    'Счётчик «Избранные новости (TICKER): N» имеет id news-fav-count (обновляется при снятии флажка)');

  console.log(failures ? `\n${failures} TEST(S) FAILED` : '\nALL TESTS PASSED');
  process.exit(failures ? 1 : 0);
})();
