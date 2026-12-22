// === ВСПОМОГАТЕЛЬНЫЕ ФУНКЦИИ ===
window.delay = ms => new Promise(res => setTimeout(res, ms));

// База для API-запросов: если страница открыта через этот же сервер (uvicorn),
// используется тот же origin. Иначе (например, фронтенд открыт отдельно) — localhost:8000.
window.API_BASE = (location.protocol === 'http:' || location.protocol === 'https:') && location.port !== ''
  ? '' : 'http://localhost:8000';

// === БЕЗОПАСНЫЙ FETCH С ТАЙМАУТОМ ===
// Обычный fetch к внешнему/зависшему сервису может «висеть» бесконечно —
// из-за этого вкладки крутят индикатор загрузки. Обрываем такие запросы по таймеру.
// Вызывающий код может передать свой options.signal (AbortController) — тогда
// запрос прерывается по любому из двух поводов: внешний сигнал или таймаут
// (поиск символов так отменяет устаревший запрос при продолжении ввода).
window.fetchWithTimeout = function(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const externalSignal = options.signal;
  let onExternalAbort = null;
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else {
      onExternalAbort = () => controller.abort();
      externalSignal.addEventListener('abort', onExternalAbort);
    }
  }
  return fetch(url, { ...options, signal: controller.signal })
    .finally(() => {
      clearTimeout(timer);
      if (externalSignal && onExternalAbort) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    });
};

// === ПОЛУЧЕНИЕ ДАННЫХ ПО ТИКЕРУ ===
// Единые ключ и TTL кэша берём из state.js (загружается раньше этого файла):
// CACHE_KEY и CACHE_DURATION объявлены там. Фолбэки — на случай загрузки
// api.js без state.js (тестовые песочницы).
window.CACHE_KEY = window.CACHE_KEY || 'ticker_cache';

// Одноразовая миграция: раньше очистка кэша обращалась к устаревшему ключу
// 'price_cache', из-за чего в localStorage могли остаться «осиротевшие» записи.
try { localStorage.removeItem('price_cache'); } catch(e) {}

// Кладёт ответ /api/prices в общий кэш цен (ticker_cache). Единая точка записи:
// вызывается из fetchTickerData и из графика (fetchSymbolQuote в
// watchlist_chart.js) — котировка, полученная для легенды графика, не
// запрашивается строкой списка вторым ходом, и наоборот.
window.cacheTickerData = function(symbol, data) {
  if (!symbol || !data) return;
  let cache = {};
  try { cache = JSON.parse(localStorage.getItem(CACHE_KEY) || '{}'); } catch(e) {}
  cache[symbol] = { data, timestamp: Date.now() };
  try { localStorage.setItem(CACHE_KEY, JSON.stringify(cache)); } catch(e) {}
};

window.fetchTickerData = async function(symbol) {
  if (symbol.startsWith('SECTION:')) return null;

  let cache = {};
  try { cache = JSON.parse(localStorage.getItem(CACHE_KEY) || '{}'); } catch(e) {}
  if (cache[symbol] && (Date.now() - cache[symbol].timestamp) < (window.CACHE_DURATION || 120000)) {
    return cache[symbol].data;
  }

  try {
    // Таймаут 20 с: если MOEX/CoinGecko не отвечают — отказ, а не вечная загрузка
    const response = await window.fetchWithTimeout(
      `${API_BASE}/api/prices/${encodeURIComponent(symbol)}`, {}, 20000
    );
    if (!response.ok) return null;
    const data = await response.json();
    // Сохраняем логотип крипты в отдельный долгий кэш (переживает очистку цен)
    if (data && data.logo) rememberCryptoLogo(symbol, data.logo);

    cacheTickerData(symbol, data);

    return data;
  } catch (e) {
    console.error(`Ошибка API для ${symbol}:`, e);
    return null;
  }
};

// === БАТЧ-ЗАПРОС ЦЕН (real-time автообновление) ===
// Один вызов /api/prices/batch вместо запроса на каждый тикер: бэкенд сам
// группирует символы по источникам (акции TQBR — снапшот доски ISS, крипта —
// батч CoinGecko). Свежие ответы мержатся в localStorage-кэш с новым
// timestamp, поэтому последующий render() через fetchTickerData берёт их
// оттуда без повторных запросов.
window.fetchPricesBatch = async function(symbols) {
  if (!symbols || !symbols.length) return {};
  try {
    const response = await window.fetchWithTimeout(
      `${API_BASE}/api/prices/batch?symbols=${encodeURIComponent(symbols.join(','))}`, {}, 15000
    );
    if (!response.ok) return {};
    const prices = (await response.json()).prices || {};

    let cache = {};
    try { cache = JSON.parse(localStorage.getItem(CACHE_KEY) || '{}'); } catch(e) {}
    const now = Date.now();
    for (const [sym, data] of Object.entries(prices)) {
      if (data && data.logo) rememberCryptoLogo(sym, data.logo);
      cache[sym] = { data, timestamp: now };
    }
    try { localStorage.setItem(CACHE_KEY, JSON.stringify(cache)); } catch(e) {}
    return prices;
  } catch (e) {
    console.error('Ошибка батч-запроса цен:', e);
    return {};
  }
};

// === ЛОГОТИПЫ ТИКЕРОВ ===
// Кэш официальных логотипов криптовалют (CoinGecko image) из ответа /api/prices:
// symbol -> url. Пишется при каждой загрузке цены, читается при отрисовке тикера,
// поэтому логотип появляется сразу даже на скелетоне и переживает перезагрузку
// страницы (localStorage).
window.LOGO_CACHE_KEY = 'crypto_logo_cache';
try { window.cryptoLogoCache = JSON.parse(localStorage.getItem(LOGO_CACHE_KEY) || '{}'); }
catch(e) { window.cryptoLogoCache = {}; }

window.rememberCryptoLogo = function(symbol, logoUrl) {
  if (!logoUrl || !symbol) return;
  if (window.cryptoLogoCache[symbol] === logoUrl) return; // не пересохраняем без изменения
  window.cryptoLogoCache[symbol] = logoUrl;
  try { localStorage.setItem(window.LOGO_CACHE_KEY, JSON.stringify(window.cryptoLogoCache)); } catch(e) {}
};

// Вызывается после каждого fetchTickerData: складываем logo из ответа в кэш.
window.cacheLogosFromData = function(symbol, data) {
  if (data && data.logo) rememberCryptoLogo(symbol, data.logo);
};

// === ЛОГОТИПЫ КАК В TRADINGVIEW (s3-symbol-logo.tradingview.com) ===
// У индексов, фьючерсов и валютных пар нет «сайта эмитента» в смысле
// компании-тикера: favicon оператора (S&P Global, CME, центробанки) вводил
// в заблуждение и не совпадал с TradingView, с которым сверяется
// пользователь. Отдаём те же символ-логотипы, что показывает TradingView:
// id сверены с logoid на страницах символов tradingview.com. Формат id —
// '<путь>/<имя>' без расширения (.svg добавляется при подстановке).
window.TV_LOGO_BASE = 'https://s3-symbol-logo.tradingview.com/';

window.getTvLogoId = function(ticker) {
  const TV_INDEX_LOGOS = {
    // Индексы США
    '^GSPC': 'indices/s-and-p-500',
    '^DJI': 'indices/dow-30',
    '^DJT': 'indices/dow-jones-transporation-average-index', // опечатка TV — их id
    '^IXIC': 'indices/nasdaq-composite',
    '^NDX': 'indices/nasdaq-100',
    '^OMX': 'indices/omxs-30',
    '^VIX': 'indices/volatility-s-and-p-500',
    '^VIX3M': 'indices/volatility-s-and-p-500',
    '^VIX9D': 'indices/volatility-s-and-p-500',
    '^OEX': 'indices/s-and-p-100-index',
    // Доходности Treasuries — TV показывает флаг США
    '^TNX': 'country/US', '^FVX': 'country/US', '^TYX': 'country/US', '^IRX': 'country/US',
    '^NYA': 'indices/nyce-composite',
    '^XAX': 'indices/nyce-composite',
    '^NYFANG': 'indices/nyce-composite',
    // Мировые индексы
    '^GDAXI': 'indices/dax',
    '^STOXX50E': 'indices/euro-stoxx-50',
    '^FTSE': 'indices/uk-100',
    '^RUT': 'indices/russell-2000',
    '^FCHI': 'indices/cac-40',
    '^AEX': 'indices/aex-index',
    '^IBEX': 'indices/ibex-35',
    '^SSMI': 'indices/swiss-market-index',
    '^ATX': 'indices/austrian-traded-index-in-eur',
    '^N225': 'indices/nikkei-225',
    '^HSI': 'indices/hang-seng',
    '^KS11': 'indices/korea-composite-index',
    '^TWII': 'indices/taiex',
    '^AXJO': 'indices/asx-200',
    '^NZ50': 'country/NZ',
    '^GSPTSE': 'indices/s-and-p-tsx-composite-index',
    '^BVSP': 'indices/ibovespa',
    '^MERV': 'indices/merval-index',
    '^TA125.TA': 'indices/ta-125',
    '^BSESN': 'indices/bse-sensex',
    '^JKSE': 'indices/jakarta-composite-index',
    '^KLSE': 'indices/ftse-bursa-malaysia',
    '^STI': 'indices/straits-times-index',
    '000001.SS': 'indices/sse-composite',
    '399001.SZ': 'indices/szse-component-index',
    // Долларовый индекс ICE
    'DX-Y.NYB': 'indices/u-s-dollar-index',
    // Индексы Мосбиржи — TV показывает флаг России
    'IMOEX': 'country/RU', 'RTSI': 'country/RU', 'RGBI': 'country/RU', 'IRUS': 'country/RU',
    // ETF — логотип провайдера (как у TLT на TV)
    'TLT': 'ishares',
    // Фьючерсы — логотип базового актива (как на страницах TV)
    'ES=F': 'indices/s-and-p-500', 'NQ=F': 'indices/nasdaq-100',
    'YM=F': 'indices/dow-30', 'RTY=F': 'indices/russell-2000', 'NKD=F': 'indices/nikkei-225',
    'GC=F': 'metal/gold', 'SI=F': 'metal/silver', 'HG=F': 'metal/copper',
    'PL=F': 'metal/platinum', 'PA=F': 'metal/palladium',
    'CL=F': 'crude-oil', 'BZ=F': 'crude-oil', 'NG=F': 'natural-gas',
    'RB=F': 'gasoline', 'HO=F': 'diesel',
    'ZC=F': 'commodity/corn', 'ZW=F': 'commodity/wheat', 'ZS=F': 'commodity/soybean',
    'ZM=F': 'commodity/soybean-meal', 'ZL=F': 'commodity/soybean-oil',
    // Казначейские ноты/облигации и ставка по фондам — флаг США
    'ZN=F': 'country/US', 'ZB=F': 'country/US', 'ZF=F': 'country/US',
    'ZT=F': 'country/US', 'ZQ=F': 'country/US',
    'LE=F': 'cattle', 'GF=F': 'cattle', 'HE=F': 'hog',
    'KC=F': 'commodity/coffee', 'SB=F': 'commodity/sugar',
    'CT=F': 'commodity/cotton', 'CC=F': 'cocoa', 'OJ=F': 'orange-juice',
  };
  return TV_INDEX_LOGOS[String(ticker || '').toUpperCase()] || null;
};

// === ЛОГОТИПЫ БУМАГ МОСБИРЖИ (TradingView, по тикеру) ===
// favicon сайта эмитента (getCompanyDomain -> Google s2) у российских бумаг
// оказался ненадёжен: словарь доменов конечен, а для части доменов из него
// Google больше не отдаёт иконку (GAZP, VTBR, NLMK, MAGN, FLOT... — в строке
// серый «глобус» 16x16 вместо логотипа). Поэтому бумаги доски TQBR идут по
// символ-логотипам TradingView — тот же CDN, что у индексов и фьючерсов выше.
// Ключ — тикер MOEX без префикса ('MOEX:GAZP' -> 'GAZP'),
// значение — logoid ('<путь>/<имя>' без расширения; у привилегированных акций
// логотип эмитента тот же). Словарь сверен 2026-12-18 с поиском символов
// TradingView по всей доске TQBR: поле logo.logoid ответа
// symbol-search.tradingview.com/symbol_search/v3/?text=<тикер>&exchange=RUS&
// search_type=stocks (запрос с заголовком Origin: https://www.tradingview.com,
// иначе 403). Логотип есть у 260 бумаг из 513; у остальных (фонды денежного
// рынка, ETF, РДР) его в TradingView нет — для них остаётся прежняя цепочка
// (словарь доменов -> заглушка). Новые листинги в словарь добавляются вручную.
const TV_MOEX_LOGOS = {
    'ABIO': 'human-stem-cells', 'ABRD': 'abrau-durso', 'AFKS': 'sistema-pjsfc', 'AFLT': 'aeroflot',
    'AKRN': 'acron', 'ALRS': 'alrosa', 'AMEZ': 'amet', 'APRI': 'apri', 'APTK': 'pharmacy-chain-36',
    'AQUA': 'russian-aquacultur', 'ARSA': 'arsagera-asset-mgm', 'ASSB': 'astrakhan-power-sa',
    'ASTR': 'astra-group', 'AVAN': 'avangard-jsb', 'BANE': 'bashneft', 'BANEP': 'bashneft',
    'BAZA': 'gc-basis', 'BELU': 'beluga-group', 'BISVP': 'bashinformsvyaz', 'BLNG': 'belon',
    'BRZL': 'buryatzoloto', 'BSPB': 'bank-saint-petersburg', 'BSPBP': 'bank-saint-petersburg',
    'BTBR': 'b2b-rts', 'CARM': 'stg', 'CBOM': 'credit-bank-of-moscow', 'CHGZ': 'rn-western-siberia',
    'CHKZ': 'chelyabinsk-forge-and', 'CHMF': 'severstal', 'CHMK': 'chelyabinsk-met-pl', 'CNRU': 'cian',
    'CNTL': 'central-telegraph', 'CNTLP': 'central-telegraph', 'DATA': 'arenadata-group',
    'DELI': 'delimobil', 'DIAS': 'diasoft', 'DIOD': 'diod', 'DOMRF': 'pjsc-domrf',
    'DVEC': 'far-eastern-energy', 'DZRD': 'donskoy-factory-of', 'DZRDP': 'donskoy-factory-of',
    'EELT': 'european-eltech', 'ELFV': 'enel', 'ELMT': 'element', 'ENPG': 'en-plus-group',
    'ETLN': 'etalon', 'EUTR': 'evrotrans', 'FEES': 'fsk-ees', 'FESH': 'far-eastern-shipping',
    'FIXR': 'fix-price-pjsc', 'FLOT': 'pao-sovcomflot', 'GAZA': 'gaz-public-joint',
    'GAZAP': 'gaz-public-joint', 'GAZC': 'gazkon-ao', 'GAZP': 'gazprom', 'GAZS': 'gaz-servis-ao',
    'GAZT': 'gaz-tek-pao-ao', 'GCHE': 'cherkizovo-group', 'GECO': 'genetico',
    'GEMA': 'intl-med-cntr-of-b', 'GEMC': 'ipjsc', 'GLRX': 'pjsc-glorax', 'GMKN': 'norilsk',
    'GTRK': 'globaltruck-mgmt', 'HEAD': 'headhunter', 'HIMCP': 'khimprom', 'HNFG': 'henderson',
    'HYDR': 'rushydro', 'IGST': 'izhstal-pao-pubic', 'IGSTP': 'izhstal-pao-pubic',
    'INCB': 'incab-holding', 'IRAO': 'inter-rao-ues', 'IRKT': 'irkut-corporation', 'IVAT': 'pjsc-iva',
    'JNOS': 'slavneft-yaroslavn', 'JNOSP': 'slavneft-yaroslavn', 'KAZT': 'kuibyshevazot',
    'KAZTP': 'kuibyshevazot', 'KBSB': 'tns-energo-kuban', 'KCHE': 'kamchatskenergo-p',
    'KCHEP': 'kamchatskenergo-p', 'KFBA': 'ingrad', 'KGKC': 'kurgan-generation',
    'KGKCP': 'kurgan-generation', 'KLSB': 'kaluga-power-sale', 'KLVZ': 'klvz-kristall', 'KMAZ': 'kamaz',
    'KMEZ': 'kovrov-mechanical', 'KOGK': 'korshynov-mining', 'KRKN': 'saratov-oil-refine',
    'KRKNP': 'saratov-oil-refine', 'KRKOP': 'krasny-kotelshchik', 'KROT': 'krasnyj-octyabr',
    'KROTP': 'krasnyj-octyabr', 'KRSB': 'krasnoyarskenergos', 'KRSBP': 'krasnoyarskenergos',
    'KUZB': 'kuznetsky-bank-pub', 'KZOS': 'organichesky-sinte', 'KZOSP': 'organichesky-sinte',
    'LEAS': 'europlan', 'LENT': 'lenta', 'LIFE': 'pharmsynthez', 'LKOH': 'lukoil', 'LMBZ': 'lambumiz',
    'LPSB': 'lipetsk-power-sale', 'LSNG': 'rosseti', 'LSNGP': 'rosseti', 'LSRG': 'lsr-group',
    'LVHK': 'levenhuk-inc', 'MAGE': 'magadanenergo', 'MAGEP': 'magadanenergo', 'MAGN': 'magnitogorsk',
    'MBNK': 'mtsbank', 'MDMG': 'md-medical-ipjsc', 'MFGS': 'slavneft-megionnef',
    'MFGSP': 'slavneft-megionnef', 'MGKL': 'mgkl', 'MGNT': 'magnit', 'MGNZ': 'solikamsk-magnesiu',
    'MGTS': 'moscow-city-teleph', 'MGTSP': 'moscow-city-teleph', 'MISB': 'tns-energo-mari-el',
    'MISBP': 'tns-energo-mari-el', 'MOEX': 'moscow-exchange', 'MRKC': 'rosseti', 'MRKK': 'rosseti',
    'MRKP': 'rosseti', 'MRKS': 'rosseti', 'MRKU': 'idgc-of-urals-jsc', 'MRKV': 'rosseti',
    'MRKY': 'rosseti', 'MRKZ': 'rosseti', 'MRSB': 'mordovia-energy-re', 'MSNG': 'mosenergo',
    'MSRS': 'rosseti', 'MSTT': 'mostotrest', 'MTLR': 'mechel', 'MTLRP': 'mechel', 'MTSS': 'mts',
    'MVID': 'm-video', 'NAUK': 'npo-nauka', 'NFAZ': 'nefaz-ptc', 'NKHP': 'novorossiysk-grain',
    'NKNC': 'nizhnekamskneftekhim', 'NKNCP': 'nizhnekamskneftekhim', 'NKSH': 'nizhnekamskshina-c',
    'NLMK': 'novolipetsk', 'NMTP': 'novorossiysk-comme', 'NNSB': 'tns-energo-nn',
    'NNSBP': 'tns-energo-nn', 'NSVZ': 'nauka-telecom', 'NVTK': 'novatek', 'OGKB': 'ogk-2',
    'OKEY': 'o-key-sa', 'OMZZP': 'united-heavy-mach', 'OZON': 'ozon', 'OZPH': 'ozon-pharmaceuticals',
    'PAZA': 'pavlovo-bus', 'PHOR': 'phosagro', 'PIKK': 'pik-group', 'PLZL': 'polyus',
    'PMSB': 'perm-energy-supply', 'PMSBP': 'perm-energy-supply', 'POSI': 'positive-gp',
    'PRFN': 'chelyabinsk-plant', 'PRMB': 'primorye-comm-bank', 'PRMD': 'promomed', 'RAGR': 'rusagro',
    'RASP': 'raspadskaya', 'RBCM': 'rbc', 'RDRB': 'rosdorbank', 'RENI': 'renaissance-insura',
    'RGSS': 'rosgosstrakh-ins', 'RKKE': 'energia-rocket-and', 'RNFT': 'russneft', 'ROLO': 'rusolovo',
    'ROSN': 'rosneft', 'ROST': 'rosinter-restauran', 'RTGZ': 'gazprom', 'RTKM': 'rostelecom',
    'RTKMP': 'rostelecom', 'RTSB': 'tns-energo-rostov', 'RTSBP': 'tns-energo-rostov', 'RUAL': 'rusal',
    'RUSI': 'investment-co-ic', 'RZSB': 'ryazanenergosbyt', 'SAGO': 'samaraenergo',
    'SAGOP': 'samaraenergo', 'SARE': 'saratovenergo', 'SAREP': 'saratovenergo', 'SBER': 'sberbank',
    'SBERP': 'sberbank', 'SELG': 'seligdar', 'SFIN': 'sfi', 'SGZH': 'segezha-group', 'SIBN': 'gazprom',
    'SLEN': 'sakhalinenergo', 'SMLT': 'samolet-group', 'SNGS': 'surgutneftegas',
    'SNGSP': 'surgutneftegas', 'SOFL': 'softline', 'SPBE': 'spb', 'STSB': 'stavropolenergosby',
    'STSBP': 'stavropolenergosby', 'SVAV': 'sollers-auto', 'SVCB': 'sovcombank',
    'SVET': 'svetofor-group', 'SVETP': 'svetofor-group', 'T': 'tcs-group-holding',
    'TASB': 'tambov-power-suppl', 'TASBP': 'tambov-power-suppl', 'TATN': 'tatneft', 'TATNP': 'tatneft',
    'TGKA': 'tgc-1', 'TGKB': 'territorial-gener', 'TGKBP': 'territorial-gener', 'TGKN': 'tgc-14',
    'TNSE': 'tns-energo-public', 'TORS': 'tomsk-distribution', 'TORSP': 'tomsk-distribution',
    'TRMK': 'tmk-pao', 'TRNFP': 'transneft', 'TTLK': 'tattelecom', 'TUZA': 'tuimazinskiy-zavod',
    'UGLD': 'ugc', 'UKUZ': 'southern-kuzbass-c', 'UNAC': 'united-aircraft-co',
    'UNKL': 'southern-urals-nic', 'UPRO': 'unipro', 'URKZ': 'urals-stampings', 'USBN': 'bank-uralsib',
    'UTAR': 'utair-aviation', 'UWGN': 'united-wagon-company', 'VEON-RX': 'veon',
    'VGSB': 'volgogradenergosby', 'VGSBP': 'volgogradenergosby', 'VJGZ': 'nnk-varyogannefteg',
    'VJGZP': 'nnk-varyogannefteg', 'VKCO': 'mail-ru-group', 'VLHZ': 'vladimir-chemical',
    'VRSB': 'tns-energo-voronez', 'VRSBP': 'tns-energo-voronez', 'VSEH': 'viru', 'VSMO': 'vsmpo-avisma',
    'VSYD': 'vyborg-shipyard-p', 'VSYDP': 'vyborg-shipyard-p', 'VTBR': 'vtbr',
    'WTCM': 'world-trade-center', 'WTCMP': 'world-trade-center', 'WUSH': 'whoosh',
    'X5': 'x5-corporate-center', 'YAKG': 'yakutsk-fuel-and-ene', 'YDEX': 'yandex',
    'YKEN': 'yakutskenergo', 'YKENP': 'yakutskenergo', 'YRSB': 'tns-energo-yarosav',
    'YRSBP': 'tns-energo-yarosav', 'ZAYM': 'zaymer', 'ZILL': 'likhachov-plant-pj', 'ZVEZ': 'zvezda',
};

window.getTvStockLogoId = function(ticker) {
  return TV_MOEX_LOGOS[String(ticker || '').toUpperCase()] || null;
};

// === ЧИТАЕМЫЕ НАЗВАНИЯ USIDX (индексы/форекс/фьючерсы Yahoo) ===
// Внутренние коды Yahoo ('^GSPC', 'RUB=X', 'GC=F', 'DX-Y.NYB') в списке
// нечитаемы — TradingView те же инструменты показывает как SPX, USDRUB,
// GC1!, DXY. Словарь = сверка 2026-12-18 с поиском символов TradingView
// (symbol-search.tradingview.com/symbol_search/v3, как у логотипов Мосбиржи
// выше): label — тикер в основном листинге TV, name — описание TV (тултип
// строки). Ключ — Yahoo-тикер без префикса; использование ТОЛЬКО для
// отображения (строки списка, меню, статусы графика): данные, свечи и
// виджет TradingView резолвятся по сырому тикеру (tvSymbol из каталога
// бэкенда, см. usidxTvSymbolOf) и от этого словаря не зависят.
const USIDX_DISPLAY = {
    '000001.SS': { label: '000001', name: 'SSE Composite Index' },
    '399001.SZ': { label: '399001', name: 'Shenzhen Component Index' },
    'AUDUSD=X': { label: 'AUDUSD', name: 'AUD/USD' },
    'BZ=F': { label: 'BZ1!', name: 'Brent Crude Oil Futures' },
    'CC=F': { label: 'CC1!', name: 'Cocoa Futures' },
    'CL=F': { label: 'CL1!', name: 'Crude Oil Futures' },
    'CT=F': { label: 'CT1!', name: 'Cotton No. 2 Futures' },
    'DX-Y.NYB': { label: 'DXY', name: 'US Dollar Index' },
    'ES=F': { label: 'ES1!', name: 'E-mini S&P 500 Futures' },
    'EURRUB=X': { label: 'EURRUB', name: 'EUR/RUB' }, 'EURUSD=X': { label: 'EURUSD', name: 'EUR/USD' },
    'GBPRUB=X': { label: 'GBPRUB', name: 'GBP/RUB' }, 'GBPUSD=X': { label: 'GBPUSD', name: 'GBP/USD' },
    'GC=F': { label: 'GC1!', name: 'Gold Futures' },
    'GF=F': { label: 'GF1!', name: 'Feeder Cattle Futures' },
    'HE=F': { label: 'HE1!', name: 'Lean Hog Futures' },
    'HG=F': { label: 'HG1!', name: 'Copper Futures' },
    'HO=F': { label: 'HO1!', name: 'NY Harbor ULSD Futures' },
    'KC=F': { label: 'KC1!', name: 'Coffee C Futures' },
    'LE=F': { label: 'LE1!', name: 'Live Cattle Futures' },
    'NG=F': { label: 'NG1!', name: 'Henry Hub Natural Gas Futures' },
    'NKD=F': { label: 'NKD1!', name: 'Nikkei (USD) Futures' },
    'NQ=F': { label: 'NQ1!', name: 'E-mini Nasdaq-100 Futures' },
    'NZDUSD=X': { label: 'NZDUSD', name: 'NZD/USD' },
    'OJ=F': { label: 'OJ1!', name: 'Orange Juice Futures' },
    'PA=F': { label: 'PA1!', name: 'Palladium Futures' },
    'PL=F': { label: 'PL1!', name: 'Platinum Futures' },
    'RB=F': { label: 'RB1!', name: 'RBOB Gasoline Futures' },
    'RTY=F': { label: 'RTY1!', name: 'E-mini Russell 2000 Futures' },
    'RUB=X': { label: 'USDRUB', name: 'USD/RUB' }, 'RUBUSD=X': { label: 'RUBUSD', name: 'RUB/USD' },
    'SB=F': { label: 'SB1!', name: 'Sugar No. 11 Futures' },
    'SI=F': { label: 'SI1!', name: 'Silver Futures' }, 'USDAED=X': { label: 'USDAED', name: 'USD/AED' },
    'USDBRL=X': { label: 'USDBRL', name: 'USD/BRL' }, 'USDCAD=X': { label: 'USDCAD', name: 'USD/CAD' },
    'USDCHF=X': { label: 'USDCHF', name: 'USD/CHF' }, 'USDCNY=X': { label: 'USDCNY', name: 'USD/CNY' },
    'USDINR=X': { label: 'USDINR', name: 'USD/INR' }, 'USDJPY=X': { label: 'USDJPY', name: 'USD/JPY' },
    'USDKRW=X': { label: 'USDKRW', name: 'USD/KRW' }, 'USDKZT=X': { label: 'USDKZT', name: 'USD/KZT' },
    'USDMXN=X': { label: 'USDMXN', name: 'USD/MXN' }, 'USDTRY=X': { label: 'USDTRY', name: 'USD/TRY' },
    'USDUAH=X': { label: 'USDUAH', name: 'USD/UAH' },
    'YM=F': { label: 'YM1!', name: 'E-mini Dow Jones Futures' },
    'ZB=F': { label: 'ZB1!', name: 'U.S. Treasury Bond Futures' },
    'ZC=F': { label: 'ZC1!', name: 'Corn Futures' },
    'ZF=F': { label: 'ZF1!', name: '5-Year T-Note Futures' },
    'ZL=F': { label: 'ZL1!', name: 'Soybean Oil Futures' },
    'ZM=F': { label: 'ZM1!', name: 'Soybean Meal Futures' },
    'ZN=F': { label: 'ZN1!', name: '10-Year T-Note Futures' },
    'ZQ=F': { label: 'ZQ1!', name: '30 Day Federal Funds Futures' },
    'ZS=F': { label: 'ZS1!', name: 'Soybean Futures' },
    'ZT=F': { label: 'ZT1!', name: '2-Year T-Note Futures' },
    'ZW=F': { label: 'ZW1!', name: 'Chicago SRW Wheat Futures' },
    '^AEX': { label: 'AEX', name: 'AEX-Index' },
    '^ATX': { label: 'ATX', name: 'Austrian Traded Index' },
    '^AXJO': { label: 'XJO', name: 'S&P/ASX 200 Index' },
    '^BSESN': { label: 'SENSEX', name: 'S&P BSE SENSEX' },
    '^BVSP': { label: 'IBOV', name: 'Ibovespa Index' },
    '^DJI': { label: 'DJI', name: 'Dow Jones Industrial Average' },
    '^DJT': { label: 'DJT', name: 'Dow Jones Transportation Average' },
    '^FCHI': { label: 'PX1', name: 'CAC 40 Index' }, '^FTSE': { label: 'UKX', name: 'FTSE 100' },
    '^FVX': { label: 'FVX', name: 'CBOE 5-Year Treasury Yield' },
    '^GDAXI': { label: 'DAX', name: 'DAX Index' }, '^GSPC': { label: 'SPX', name: 'S&P 500 Index' },
    '^GSPTSE': { label: 'TSX', name: 'S&P/TSX Composite Index' },
    '^HSI': { label: 'HSI', name: 'Hang Seng Index' }, '^IBEX': { label: 'IBEX35', name: 'IBEX 35' },
    '^IRX': { label: 'IRX', name: '13-Week Treasury Bill Yield' },
    '^IXIC': { label: 'IXIC', name: 'NASDAQ Composite Index' },
    '^KS11': { label: 'KOSPI', name: 'KOSPI Composite Index' },
    '^N225': { label: 'NI225', name: 'Japan 225 Index' },
    '^NDX': { label: 'NDX', name: 'NASDAQ-100 Index' },
    '^NYA': { label: 'NYA', name: 'NYSE Composite Index' },
    '^NYFANG': { label: 'NYFANG', name: 'NYSE FANG+ Index' },
    '^NZ50': { label: 'NZ50G', name: 'S&P/NZX 50 Gross Index' },
    '^OEX': { label: 'OEX', name: 'S&P 100' },
    '^OMX': { label: 'OMXS30', name: 'OMX Stockholm 30 Index' },
    '^RUT': { label: 'RUT', name: 'Russell 2000' },
    '^SSMI': { label: 'SMI', name: 'Swiss Market Index' },
    '^STOXX50E': { label: 'SX5E', name: 'Euro Stoxx 50' },
    '^TA125.TA': { label: 'TA125', name: 'TA-125 Index' },
    '^TNX': { label: 'TNX', name: 'CBOE 10-Year Treasury Yield' },
    '^TYX': { label: 'TYX', name: 'CBOE 30-Year Treasury Yield' },
    '^VIX': { label: 'VIX', name: 'CBOE Volatility Index' },
    '^VIX3M': { label: 'VIX3M', name: 'CBOE S&P 500 3-Month Volatility Index' },
    '^VIX9D': { label: 'VIX9D', name: 'CBOE S&P 500 9-Day Volatility Index' },
    '^XAX': { label: 'XAX', name: 'NYSE American Composite Index' },
};

// {label, name} читаемого названия USIDX-тикера или null (MOEX/US/крипта)
window.getUsidxDisplay = function(ticker) {
  return USIDX_DISPLAY[String(ticker || '').toUpperCase()] || null;
};

// Подпись тикера для UI: читаемое название USIDX или тикер как есть
window.displayTicker = function(symbol) {
  const t = String(symbol || '').toUpperCase().replace(/^USIDX:/, '');
  const d = USIDX_DISPLAY[t];
  return d ? d.label : t;
};

// Валютная пара -> пара флагов TradingView (logoid + logoid2):
// базовая валюта — во весь круг, валюта котировки — меньшим кругом.
// Два формата тикеров:
//   • Yahoo ('=X'); 'RUB=X' — Yahoo-легаси: это пара USD/RUB (три буквы
//     до '=X' — котировка);
//   • MOEX-пары доски CETS: BYNRUB_TOM / CNYRUB_TOM / TRYRUB_TOM
//     ('<BASE>RUB…'), EUR_RUB__TOM ('BASE_RUB…') и историческое имя
//     USD000UTSTOM (USD/RUB) — котировка всегда рубль, база — первая
//     тройка букв (тот же признак «валюты», что у загрузчика цен MOEX).
window.getFxFlags = function(ticker) {
  const CUR2FLAG = {
    USD: 'US', EUR: 'EU', GBP: 'GB', JPY: 'JP', CHF: 'CH', CAD: 'CA',
    AUD: 'AU', NZD: 'NZ', CNY: 'CN', KRW: 'KR', INR: 'IN', BRL: 'BR',
    MXN: 'MX', TRY: 'TR', KZT: 'KZ', UAH: 'UA', AED: 'AE', RUB: 'RU',
    BYN: 'BY',
    SGD: 'SG', HKD: 'HK', SEK: 'SE', NOK: 'NO', CZK: 'CZ', ZAR: 'ZA', ILS: 'IL',
  };
  const t = String(ticker || '').toUpperCase();
  let base, quote;
  if (t === 'USD000UTSTOM' || t === 'EUR_RUB__TOM') {
    base = t.slice(0, 3); quote = 'RUB';
  } else {
    const moex = /^([A-Z]{3})_?RUB/.exec(t);
    const m = t.endsWith('=X') ? /^([A-Z]{3})([A-Z]{3})=X$/.exec(t) : null;
    if (moex) { base = moex[1]; quote = 'RUB'; }
    else if (m) { base = m[1]; quote = m[2]; }
    else if (t === 'RUB=X') { base = 'USD'; quote = 'RUB'; } // Yahoo-легаси USD/RUB
    else return null;
  }
  if (!CUR2FLAG[base] || !CUR2FLAG[quote]) return null;
  return { base: CUR2FLAG[base], quote: CUR2FLAG[quote] };
};

// HTML логотипа для строки тикера/портфеля.
// Приоритет: официальный логотип крипты (CoinGecko CDN) -> логотипы TradingView
// (валютные пары — getFxFlags; индексы/фьючерсы — getTvLogoId; бумаги Мосбиржи —
// getTvStockLogoId) -> favicon сайта эмитента (Google s2; для USIDX — оператор
// индекса/биржа/центробанк, см. getCompanyDomain) -> логотип US-тикера по тикеру
// (FMP) -> буква-заглушка.
window.buildLogoHtml = function(fullSymbol, baseTicker, data) {
  // Двухбуквенная заглушка (напр. «СБ» для SBER): однобуквенные fallback'и
  // выглядели шумно и повторялись у разных эмитентов. Маркеры Yahoo-символов
  // ('^GSPC', 'RUB=X') из заглушки убираются — «^G» читается хуже, чем «GS».
  const fallbackLetter = (baseTicker || fullSymbol || '?')
    .replace(/[\^=]/g, '').slice(0, 2).toUpperCase();
  const full = String(fullSymbol || '').toUpperCase();
  const parts = full.split(':');
  const isCrypto = parts[0] === 'BINANCE' ||
    /USDT$|BTC$|ETH$/.test(String(baseTicker || '').toUpperCase());
  // US-тикер (NYSE/NASDAQ): явный префикс подсказок/ввода или голый тикер,
  // чью US-биржу поиск/свечи уже запомнили (usExchangeOf).
  const isUs = parts[0] === 'US' ||
    (parts.length === 1 && typeof window.usExchangeOf === 'function' && window.usExchangeOf(full));

  let url = null;
  if (isCrypto) {
    if (data && data.logo) { window.rememberCryptoLogo(fullSymbol, data.logo); url = data.logo; }
    else url = window.cryptoLogoCache[fullSymbol] || window.cryptoLogoCache[`BINANCE:${baseTicker}`] || null;
  }
  // Валютная пара: два флага как в TradingView (базовая валюта — во весь круг,
  // котировка — меньшим кругом в правом нижнем углу, см. CSS .ticker-logo-fx-quote)
  const fx = getFxFlags(baseTicker);
  if (!isCrypto && fx) {
    const baseUrl = `${TV_LOGO_BASE}country/${fx.base}.svg`;
    const quoteUrl = `${TV_LOGO_BASE}country/${fx.quote}.svg`;
    return `<img src="${baseUrl}" class="ticker-logo ticker-logo-fx-base" alt="${fx.base}" loading="lazy" ` +
      `onerror="this.style.display='none'; this.parentElement.querySelector('.ticker-logo-fallback').style.display='flex';" />` +
      `<img src="${quoteUrl}" class="ticker-logo ticker-logo-fx-quote" alt="${fx.quote}" loading="lazy" ` +
      `onerror="this.style.display='none';" />` +
      `<div class="ticker-logo-fallback" style="display: none;">${fallbackLetter}</div>`;
  }
  if (!url) {
    // Индексы/фьючерсы: те же символ-логотипы, что на TradingView
    const tvId = getTvLogoId(baseTicker);
    if (tvId) url = `${TV_LOGO_BASE}${tvId}.svg`;
  }
  if (!url && !isUs) {
    // Бумаги Мосбиржи: логотип TradingView по тикеру (TV_MOEX_LOGOS) — до
    // словаря доменов: у GAZP или VTBR домен в словаре есть, но favicon Google
    // больше не отдаёт. US-тикер с тем же написанием (AQUA на NYSE) не здесь:
    // его логотип ниже, по тикеру FMP.
    const stockId = window.getTvStockLogoId(baseTicker);
    if (stockId) url = `${TV_LOGO_BASE}${stockId}.svg`;
  }
  if (!url) {
    const domain = window.getCompanyDomain(baseTicker);
    if (domain) url = `https://www.google.com/s2/favicons?domain=${domain}&sz=128`;
  }
  if (!url && isUs) {
    // Словарь доменов конечен — без этого фолбэка у большинства тикеров
    // NYSE/NASDAQ вместо логотипа была бы буква-заглушка. FMP отдаёт логотип
    // по тикеру без ключей; класс-акции — с тире (BRK-B, как в подсказках и
    // свечах v8), по неизвестному тикеру 404 -> сработает onerror-заглушка.
    const t = String(baseTicker || '').replace(/\./g, '-').toUpperCase();
    if (t) url = `https://financialmodelingprep.com/image-stock/${encodeURIComponent(t)}.png`;
  }
  if (!url) {
    return `<div class="ticker-logo-fallback" style="display: flex;">${fallbackLetter}</div>`;
  }
  return `<img src="${url}" class="ticker-logo" alt="${fallbackLetter}" loading="lazy" ` +
    `onerror="this.style.display='none'; this.parentElement.querySelector('.ticker-logo-fallback').style.display='flex';" />` +
    `<div class="ticker-logo-fallback" style="display: none;">${fallbackLetter}</div>`;
};

// === СЛОВАРЬ ДОМЕНОВ ДЛЯ ЛОГОТИПОВ ===
window.getCompanyDomain = function(ticker) {
  const domains = {
    'SBER': 'sber.ru', 'SBERP': 'sber.ru', 'VTBR': 'vtb.ru', 'SVCB': 'sovcombank.ru',
    'T': 't-technologies.ru', 'CBOM': 'cbom.ru', 'MOEX': 'moex.com', 'IMOEX': 'moex.com',
    'INDEX_RTS': 'moex.com', 'ASSB': 'absolutbank.ru', 'AVAN': 'avangard.ru', 'SFIN': 'sfin.ru',
    'GAZP': 'gazprom.ru', 'SIBN': 'gazprom.ru', 'LKOH': 'lukoil.ru', 'ROSN': 'rosneft.ru',
    'RNFT': 'rosneft.ru', 'NVTK': 'novatek.ru', 'TATN': 'tatneft.ru', 'TATNP': 'tatneft.ru',
    'SNGS': 'surgutneftegas.ru', 'SNGSP': 'surgutneftegas.ru', 'TRNFP': 'transneft.ru',
    'NGTK': 'ngtk.ru', 'LSNGP': 'lenenergo.ru', 'GMKN': 'nornickel.ru', 'GMKNP': 'nornickel.ru', 'NLMK': 'nlmk.com',
    'CHMF': 'severstal.com', 'CHMFP': 'severstal.com', 'CHMK': 'chmk.ru', 'ALRS': 'alrosa.ru', 'ALRSP': 'alrosa.ru', 'RUAL': 'rusal.ru',
    'PLZL': 'polyus.com', 'DOMRF': 'дом.рф', 'POLY': 'polymetal.com', 'SPBE': 'spbexchange.ru',
    'RASP': 'raspadskaya.ru', 'TGMK': 'tugmk.ru', 'IRGZ': 'irg.ru', 'AKRN': 'akron.ru',
    'PHOR': 'phosagro.ru', 'URKZ': 'urkz.ru', 'RBCM': 'rbcm.ru', 'SMLT': 'samlet.ru',
    'FEES': 'rosseti.ru', 'RENI': 'renins.ru', 'IRAO': 'interrao.ru', 'ENPG': 'enplusgroup.com',
    'MAGN': 'mmk.ru',
    'UPRO': 'unipro.ru', 'MSNG': 'mosenergo.ru', 'DVEC': 'dvec.ru', 'OGKB': 'ogk2.ru',
    'TGKA': 'tgka.ru', 'TGKB': 'tgkb.ru', 'TGKD': 'tgkd.ru', 'TGSN': 'tgsn.ru',
    'VGSB': 'vgsb.ru', 'VGSO': 'vgso.ru', 'VJGZ': 'vjgz.ru', 'MSRS': 'msrs.ru',
    'KOGK': 'kogk.ru', 'RKKE': 'rkke.ru', 'THRO': 'thro.ru', 'TKIM': 'tkim.ru',
    'YNDX': 'yandex.ru', 'MTSS': 'mts.ru', 'RTKM': 'rostelecom.ru', 'RTKMP': 'rostelecom.ru',
    'VKCO': 'vk.company', 'OZON': 'ozon.ru', 'POSI': 'group.ptsecurity.com', 'HEAD': 'investor.hh.ru',
    'DIAS': 'diasoft.ru', 'CNRU': 'ir.ciangroup.ru', 'ASTS': 'asts.ru', 'MGNT': 'magnit.ru',
    'YDEX': 'yandex.ru', 'SOFL': 'softline.com', 'ASTR': 'astra.ru',
    'BAZA': 'basis.ru', 'DATA': 'arenadata.tech', 'BTBR': 'bitriver.com',
    'X5': 'x5.ru', 'FIVE': '5ka.ru', 'LENT': 'lenta.com', 'DETL': 'detmir.ru', 'MVID': 'mvideo.ru',
    'SELG': 'seligdar.com', 'OKEY': 'ok.ru', 'AFLT': 'aeroflot.ru', 'FLOT': 'sovcomflot.ru',
    'FESH': 'fesco.ru', 'NMTP': 'nmtport.ru', 'TRMK': 'tmk-group.com', 'RAGR': 'rusagro.ru',
    'AGRO': 'rusagrogroup.ru', 'AFKS': 'afksistema.ru', 'SGZH': 'sgzh.ru', 'TORS': 'tors.ru',
    'SGBE': 'sgbe.ru', 'MRKY': 'mrk-group.ru', 'MRKS': 'mrk-group.ru', 'MRK': 'mrk-group.ru',
    'MRKP': 'mrk-group.ru', 'MRKU': 'mrk-group.ru', 'BELU': 'beluga.ru', 'BLNG': 'beluga.ru',
    'DZRD': 'dzerzhinsk.ru', 'KMAZ': 'kamaz.ru', 'USBN': 'usbn.ru',
    'UTAR': 'utar.ru', 'UTII': 'utii.ru', 'UVEK': 'uvek.ru', 'MDMG': 'mcclinics.ru',
    'YRSB': 'yrsb.ru', 'APTK': '366.ru', 'PRMD': 'promomed.pro', 'BTCUSDT': 'bitcoin.org',
    'ETHUSDT': 'ethereum.org', 'BNBUSDT': 'binance.com', 'SOLUSDT': 'solana.com',
    'XRPUSDT': 'ripple.com', 'ADAUSDT': 'cardano.org', 'DOGEUSDT': 'dogecoin.com',
    'TONUSDT': 'ton.org', 'AAPL': 'apple.com', 'TSLA': 'tesla.com', 'MSFT': 'microsoft.com',
    'GOOGL': 'abc.xyz', 'GOOG': 'abc.xyz', 'AMZN': 'amazon.com', 'NVDA': 'nvidia.com',
    'META': 'meta.com', 'NFLX': 'netflix.com', 'INTC': 'intel.com', 'AMD': 'amd.com',
    'CSCO': 'cisco.com', 'ADBE': 'adobe.com', 'PEP': 'pepsico.com', 'COST': 'costco.com',
    'TMUS': 't-mobile.com', 'AVGO': 'broadcom.com', 'TXN': 'ti.com', 'QCOM': 'qualcomm.com',
    'BABA': 'alibaba.com', 'TCEHY': 'tencent.com', 'NIO': 'nio.com',

    // === USIDX (индексы/форекс/фьючерсы Yahoo) ===
    // У индексов и фьючерсов нет «сайта эмитента» в смысле компании-тикера —
    // иконкой служит favicon оператора: индексы -> владелец/оператор индекса
    // (S&P DJI, Nasdaq, Cboe, биржи), фьючерсы -> биржа листинга, валютные
    // пары -> центробанк базовой валюты (у пары нет эмитента в одном лице).
    // У всех свой favicon — иконки в списке визуально различимы.
    // Индексы США
    '^GSPC': 'spglobal.com', '^DJI': 'spglobal.com', '^DJT': 'spglobal.com',
    '^IXIC': 'nasdaq.com', '^NDX': 'nasdaq.com', '^OMX': 'nasdaq.com',
    '^VIX': 'cboe.com', '^VIX3M': 'cboe.com', '^VIX9D': 'cboe.com', '^OEX': 'cboe.com',
    '^TNX': 'cboe.com', '^FVX': 'cboe.com', '^TYX': 'cboe.com', '^IRX': 'cboe.com',
    '^NYA': 'nyse.com', '^XAX': 'nyse.com', '^NYFANG': 'nyse.com',
    // Мировые индексы
    '^GDAXI': 'deutsche-boerse.com', '^STOXX50E': 'stoxx.com',
    '^FTSE': 'ftserussell.com', '^RUT': 'ftserussell.com',
    '^FCHI': 'euronext.com', '^AEX': 'euronext.com',
    '^IBEX': 'grupobme.es', '^SSMI': 'six-group.com', '^ATX': 'wienerborse.at',
    '^N225': 'nikkei.com', '^HSI': 'hsi.com.hk', '^KS11': 'krx.co.kr',
    '^TWII': 'twse.com.tw', '^AXJO': 'asx.com.au', '^NZ50': 'nzx.com',
    '^GSPTSE': 'tsx.com', '^BVSP': 'b3.com.br', '^MERV': 'byma.com.ar',
    '^TA125.TA': 'tase.co.il', '^BSESN': 'bseindia.com', '^JKSE': 'idx.co.id',
    '^KLSE': 'bursamalaysia.com', '^STI': 'sgx.com',
    '000001.SS': 'sse.com.cn', '399001.SZ': 'szse.cn',
    // Долларовый индекс ICE
    'DX-Y.NYB': 'theice.com',
    // Валютные пары — центробанк базовой валюты (USDJPY -> ФРС, EURUSD -> ЕЦБ)
    'RUB=X': 'federalreserve.gov', 'USDJPY=X': 'federalreserve.gov',
    'USDCHF=X': 'federalreserve.gov', 'USDCAD=X': 'federalreserve.gov',
    'USDCNY=X': 'federalreserve.gov', 'USDKRW=X': 'federalreserve.gov',
    'USDINR=X': 'federalreserve.gov', 'USDBRL=X': 'federalreserve.gov',
    'USDMXN=X': 'federalreserve.gov', 'USDTRY=X': 'federalreserve.gov',
    'USDKZT=X': 'federalreserve.gov', 'USDUAH=X': 'federalreserve.gov',
    'USDAED=X': 'federalreserve.gov',
    'EURRUB=X': 'ecb.europa.eu', 'EURUSD=X': 'ecb.europa.eu',
    'GBPRUB=X': 'bankofengland.co.uk', 'GBPUSD=X': 'bankofengland.co.uk',
    'RUBUSD=X': 'cbr.ru', 'AUDUSD=X': 'rba.gov.au', 'NZDUSD=X': 'rbnz.govt.nz',
    // Фьючерсы — биржа листинга (CME Group: CME/CBOT/COMEX/NYMEX; ICE)
    'ES=F': 'cmegroup.com', 'NQ=F': 'cmegroup.com', 'YM=F': 'cmegroup.com',
    'RTY=F': 'cmegroup.com', 'NKD=F': 'cmegroup.com',
    'GC=F': 'cmegroup.com', 'SI=F': 'cmegroup.com', 'HG=F': 'cmegroup.com',
    'PL=F': 'cmegroup.com', 'PA=F': 'cmegroup.com',
    'CL=F': 'cmegroup.com', 'BZ=F': 'cmegroup.com', 'NG=F': 'cmegroup.com',
    'RB=F': 'cmegroup.com', 'HO=F': 'cmegroup.com',
    'ZC=F': 'cmegroup.com', 'ZW=F': 'cmegroup.com', 'ZS=F': 'cmegroup.com',
    'ZM=F': 'cmegroup.com', 'ZL=F': 'cmegroup.com',
    'ZN=F': 'cmegroup.com', 'ZB=F': 'cmegroup.com', 'ZF=F': 'cmegroup.com',
    'ZT=F': 'cmegroup.com', 'ZQ=F': 'cmegroup.com',
    'LE=F': 'cmegroup.com', 'HE=F': 'cmegroup.com', 'GF=F': 'cmegroup.com',
    'KC=F': 'theice.com', 'SB=F': 'theice.com', 'CT=F': 'theice.com',
    'CC=F': 'theice.com', 'OJ=F': 'theice.com',
  };
  return domains[ticker] || null;
};

// === ПАМЯТЬ БИРЖ US-ТИКЕРОВ ===
// Код биржи TradingView (NASDAQ/NYSE/NYSEARCA/…) для каждого известного
// US-тикера. Наполняется из подсказок поиска (каждый US-результат несёт
// tvExchange) и из candles-ответа Yahoo (exchange) — используется в
// виджете TradingView (US:NVDA -> NASDAQ:NVDA; голый тикер виджет не
// резолвит) и в detectExchange для «голого» ввода уже известного тикера.
const US_EXCHANGE_LS_KEY = 'wl_us_exchanges';
let usExchanges = {};
try { usExchanges = JSON.parse(localStorage.getItem(US_EXCHANGE_LS_KEY) || '{}'); }
catch (e) { usExchanges = {}; }

window.rememberUsExchange = function (ticker, tvExchange) {
  const t = String(ticker || '').toUpperCase().replace(/^US:/, '');
  const ex = String(tvExchange || '').toUpperCase();
  if (!t || !ex || usExchanges[t] === ex) return;
  usExchanges[t] = ex;
  try { localStorage.setItem(US_EXCHANGE_LS_KEY, JSON.stringify(usExchanges)); } catch (e) {}
};

// Биржа тикера ('NVDA' или 'US:NVDA' -> 'NASDAQ') или null, если неизвестна
window.usExchangeOf = function (symbol) {
  const s = String(symbol || '').toUpperCase();
  const t = s.startsWith('US:') ? s.slice(3) : s;
  return usExchanges[t] || null;
};

// === ПАМЯТЬ TV-СИМВОЛОВ USIDX (индексы/форекс/фьючерсы Yahoo) ===
// Полный код TradingView ('SP:SPX' для '^GSPC') для каждого известного
// USIDX-тикера. У этих групп fullExchangeName Yahoo ('SNP', 'CCY', 'CME')
// кодом TV не является — код приходит из статического каталога бэкенда
// (us_service.USIDX_SYMBOLS) в подсказках поиска (tvSymbol) и в
// candles-ответе (tvSymbol). Используется в виджете TradingView и в
// ссылке «Открыть на TradingView» (ui.js rowMenuItems).
const USIDX_TV_LS_KEY = 'wl_usidx_tvsymbols';
let usidxTvSymbols = {};
try { usidxTvSymbols = JSON.parse(localStorage.getItem(USIDX_TV_LS_KEY) || '{}'); }
catch (e) { usidxTvSymbols = {}; }

window.rememberUsidxTvSymbol = function (ticker, tvSymbol) {
  const t = String(ticker || '').toUpperCase().replace(/^USIDX:/, '');
  const tv = String(tvSymbol || '').toUpperCase();
  if (!t || !tv || usidxTvSymbols[t] === tv) return;
  usidxTvSymbols[t] = tv;
  try { localStorage.setItem(USIDX_TV_LS_KEY, JSON.stringify(usidxTvSymbols)); } catch (e) {}
};

// Код TV тикера ('^GSPC' или 'USIDX:^GSPC' -> 'SP:SPX') или null, если
// ещё не доехал ни из подсказок, ни из candles-ответа
window.usidxTvSymbolOf = function (symbol) {
  const s = String(symbol || '').toUpperCase();
  const t = s.startsWith('USIDX:') ? s.slice(6) : s;
  return usidxTvSymbols[t] || null;
};

// === ПАМЯТЬ ОБЛИГАЦИЙ MOEX ===
// Тип актива в БД не хранится: тикеры облигаций запоминаются при выборе из
// поиска (symbol_search.js pickItem) и используются в тепловой карте — там
// без префиксных маркеров облигацию от акции не отличить (classifyAssetType
// в heatmap.js). Записи НЕ удаляются: у облигации SECID постоянен, даже
// завершённый выпуск остаётся облигацией в истории списка.
const BOND_TICKERS_LS_KEY = 'wl_bond_tickers';
let bondTickers = {};
try { bondTickers = JSON.parse(localStorage.getItem(BOND_TICKERS_LS_KEY) || '{}'); }
catch (e) { bondTickers = {}; }

window.rememberBondTicker = function (ticker) {
  const t = String(ticker || '').toUpperCase().replace(/^MOEX:/, '');
  if (!t || bondTickers[t]) return;
  bondTickers[t] = 1;
  try { localStorage.setItem(BOND_TICKERS_LS_KEY, JSON.stringify(bondTickers)); } catch (e) {}
};

// Облигация ли это ('SU26238RMFS4', 'MOEX:SU26238RMFS4') — true только для
// тикеров, выбранных из поиска как облигация
window.isBondTicker = function (symbol) {
  const s = String(symbol || '').toUpperCase();
  const t = s.startsWith('MOEX:') ? s.slice(5) : s;
  return !!bondTickers[t];
};

// === ОПРЕДЕЛЕНИЕ БИРЖИ ПО ТИКЕРУ ===
window.detectExchange = function(symbol) {
  const sym = symbol.toUpperCase().trim();

  // 1. Явное исправление валютных пар MOEX
  if (sym === 'MOEX:BYNRUB' || sym === 'BYNRUB') return 'MOEX:BYNRUB_TOM';
  if (sym === 'MOEX:USD' || sym === 'USD') return 'MOEX:USD000UTSTOM';
  if (sym === 'MOEX:EUR' || sym === 'EUR') return 'MOEX:EUR_RUB__TOM';
  if (sym === 'MOEX:CNY' || sym === 'CNY') return 'MOEX:CNYRUB';

  // 2. Если уже есть корректный префикс, оставляем как есть
  if (symbol.includes(':')) return symbol;

  // 2b. Индексы/форекс/фьючерсы Yahoo Finance (префикс USIDX:) — символы
  //     Yahoo с характерными маркерами: '^' (индексы), '=X'/ '=F' (валюты/
  //     фьючерсы), суффиксы бирж '.SS'/'.SZ'/'.TA' (Шанхай/Шэньчжэнь/
  //     Тель-Авив) и долларовый индекс ICE. Проверяем ДО крипты и MOEX —
  //     наборы не пересекаются (в них нет '^' и '=X').
  if (/^(\^\S+|\S+=X|\S+=F|DX-Y\.NYB|\S+\.SS|\S+\.SZ|\S+\.TA)$/.test(sym)) {
    return `USIDX:${sym}`;
  }

  // 3. Криптовалюты
  if (sym.endsWith('USDT') || sym.endsWith('BTC') || sym.endsWith('ETH') || sym === 'BNBUSDT') {
    return `BINANCE:${sym}`;
  }

  // 4. Индексы Мосбиржи
  const moexIndices = ['IMOEX', 'IRUS', 'RTSI', 'RGBI', 'RUBIUSDT', 'MOEX'];

  // 5. Остальные валюты и акции Мосбиржи
  const moexCurrencies = ['BYNRUB_TOM', 'USD000UTSTOM', 'EUR_RUB__TOM', 'CNYRUB', 'RUB'];
  const moexTickers = new Set(['SBER', 'GAZP', 'LKOH', 'VTBR', 'YNDX', 'YDEX', 'TATN', 'MGNT', 'RTKM', 'OZON', 'FIVE', 'LENT', 'AFLT', 'AFKS', 'AKRN', 'ENPG', 'FEES', 'FLOT', 'HYDR', 'IRGZ', 'TRMK', 'UPRO', 'VKCO', 'RAGR', 'AGRO', 'LSNGP', 'NGTK', 'T', 'CBOM', 'ASSB', 'AVAN', 'SFIN', 'TRNFP', 'TGMK', 'URKZ', 'RBCM', 'SMLT', 'TGKA', 'TGKB', 'TGKD', 'TGSN', 'VGSB', 'VGSO', 'VJGZ', 'MSRS', 'KOGK', 'RKKE', 'THRO', 'TKIM', 'HEAD', 'MGTSP', 'CNTL', 'ASTS', 'DETL', 'MVID', 'SELG', 'OKEY', 'FESH', 'NMTP', 'SGBE', 'MRKY', 'MRKS', 'MRK', 'MRKP', 'MRKU', 'BELU', 'BLNG', 'DZRD', 'KMAZ', 'SPBE', 'USBN', 'UTAR', 'UTII', 'UVEK', 'MDMG', 'YRSB', 'APTK', 'PRMD', 'SBERP', 'SIBN', 'TATNP', 'ROSN', 'RNFT', 'GMKN', 'NVTK', 'CHMF', 'CHMK', 'ALRS', 'NLMK', 'PLZL', 'POLY', 'RUAL', 'SNGS', 'SNGSP', 'PHOR', 'IRAO', 'MTSS']);

  if (moexIndices.includes(sym) || moexCurrencies.includes(sym) || moexTickers.has(sym)) {
    return `MOEX:${sym}`;
  }

  // 6. Популярные акции США (NYSE/NASDAQ) — котировки/свечи Yahoo Finance
  //    (us_service). Проверяем ПОСЛЕ наборов MOEX: «T» — это Т-Банк
  //    Мосбиржи, а не AT&T. Редкие US-тикеры вводятся через поиск
  //    (подсказки вернут готовый 'US:...') или с явным префиксом 'US:'.
  //    Тикер, чью US-биржу поиск/свечи уже запомнили, тоже узнаётся
  //    без префикса — даже если он не входит в популярный набор.
  const knownUs = typeof window.usExchangeOf === 'function'
    ? window.usExchangeOf(sym) : null;
  if (knownUs) {
    return `US:${sym}`;
  }
  const usTickers = new Set([
    'AAPL', 'MSFT', 'NVDA', 'TSLA', 'GOOGL', 'GOOG', 'AMZN', 'META', 'NFLX',
    'AMD', 'INTC', 'CSCO', 'ADBE', 'PEP', 'COST', 'AVGO', 'TXN', 'QCOM',
    'KO', 'JPM', 'V', 'MA', 'WMT', 'XOM', 'JNJ', 'PG', 'HD', 'MCD',
    'NKE', 'DIS', 'BABA', 'BA', 'CAT', 'CVX', 'LLY', 'ORCL', 'CRM', 'ABT',
    'TMO', 'ACN', 'UNH', 'GE', 'HON', 'RTX', 'SPGI', 'PLTR', 'UBER', 'ABNB',
    'TLT', // ETF казначейских облигаций (iShares 20+ Year) — частый запрос
  ]);
  if (usTickers.has(sym)) {
    return `US:${sym}`;
  }

  // 7. Сырьевые товары и мировые индексы — только для отображения на TradingView,
  //    цены по ним через внешний API не запрашиваются (котировки берут MOEX/крипто).

  // По умолчанию считаем тикером Мосбиржи
  return `MOEX:${sym}`;
};

// === ЛЕНТА НОВОСТЕЙ ИЗ TELEGRAM (@newssmartlab) ===
// Панель под графиком — двухтабовая («Новости» / «Заметки»). Вкладка
// «Новости» активна по умолчанию; loadTickerNews показывает панель, но
// НЕ переключает табы — если пользователь открыл «Заметки», новости
// догружаются в скрытую вкладку.
// === ДОСЛЕДКА ЛЕНТЫ ПОСЛЕ ФОНОВОГО ПЕРЕОБНОВЛЕНИЯ (stale-while-revalidate) ===
// Бэкенд отдал устаревшую ленту с revalidating=true и парсит Telegram в фоне.
// Long-poll GET /api/news/refresh/wait возвращает управление, как только
// фоновый парсинг завершился, — тогда перезапрашиваем ленту (force_refresh=
// false): кэш к этому моменту уже свежий, ответ мгновенный. Повторный вызов
// loadTickerNews не зацикливается (revalidating=false) и не мелькает
// скелетоном (список уже не пуст). Если пользователь ушёл на другой тикер —
// _newsActiveSymbol изменился и доследка просто не перерисовывает чужую ленту.
window.scheduleNewsRefetch = function(symbol, tickerNorm) {
  (async () => {
    try {
      // Таймаут больше серверного (90 с), чтобы сервер успел ответить сам
      await window.fetchWithTimeout(
        `/api/news/refresh/wait?ticker=${encodeURIComponent(tickerNorm || '')}`, {}, 100000);
    } catch (e) {
      return; // сеть/таймаут — следующее обновление придёт при следующем визите
    }
    // Пользователь мог уйти на другой тикер, пока мы ждали сигнал
    if (window._newsActiveSymbol !== symbol) return;
    console.log("🔄 [DEBUG] Фоновый парсинг завершён — перезапрашиваем ленту:", symbol);
    window.loadTickerNews(symbol, false);
  })();
};

// === ПОМОЩНИКИ ТЕКСТА НОВОСТИ И ФЛАЖКА ИЗБРАННОГО (уровень модуля) ===
// ВАЖНО: эти функции/константы обязаны жить ВНЕ loadTickerNews — их использует
// и отрисовка ленты, и верхнеуровневая drawNewsFavorites (вкладка «Избранные»).
// Раньше splitNewsTeaser объявлялась внутри loadTickerNews: первая отрисовка
// вкладки «Избранные» падала с ReferenceError и раздел навсегда оставался
// на «Загрузка избранного...».

// Цвета флажка новости — те же, что у избранных тикеров (красная заливка /
// серый контур). Используются и функциями уровня модуля
// (toggleNewsFavorite / updateNewsItemFlag / drawNewsFavorites).
window.NEWS_FAV_RED = '#ef5350';
window.NEWS_FAV_GRAY = '#787b86';
const NEWS_FAV_RED = window.NEWS_FAV_RED;
const NEWS_FAV_GRAY = window.NEWS_FAV_GRAY;

// Фолбэк: если ui.js (единственный источник BOOKMARK_SVG) ещё не загружен,
// используем ту же иконку lucide «bookmark», что и в списке тикеров.
if (typeof window.BOOKMARK_SVG !== 'string') {
  window.BOOKMARK_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"/></svg>';
}

// Обрезка текста новости для UI: Telegram-посты часто заканчиваются словами
// «Читать далее» / «показать полностью» и т.п. — на вкладке «Новости», а также
// на вкладке «Избранные» (новости, отмеченные флажком), всё начиная с этих
// слов и до конца отсекаем. Клик по строке никуда не ведёт (см. newsRowHtml):
// переход на внешний сайт новости намеренно убран.
const trimNewsTeaser = (text) => {
  const s = String(text == null ? '' : text);
  const re = /(?:читать\s+далее|подробнее\s+в\s+источнике|перейти\s+к\s+публикации|показать\s+полностью|смотреть\s+полностью|читать\s+полностью|\bread\s+more\b|\bview\s+post\b|\bopen\s+post\b)/i;
  const m = re.exec(s);
  if (!m) return s.trim();
  return s.slice(0, m.index).replace(/[\s….,:;«»"'\-\u2013\u2014]+$/g, '').trim();
};
window.trimNewsTeaser = trimNewsTeaser;

// Разделение тизера на заголовок и основной текст для карточки новости.
// Короткая первая строка поста читается как заголовок (жирный), остальное —
// обычным текстом с переносами строк (white-space:pre-line на отрисовке).
// Однострочный пост: короткий показываем целиком жирным, длинный — обычным
// текстом без «заголовка».
const splitNewsTeaser = (teaser) => {
  const t = String(teaser || '').trim();
  if (!t) return { heading: '', body: '' };
  const nl = t.indexOf('\n');
  const firstLine = (nl === -1 ? t : t.slice(0, nl)).trim();
  const rest = nl === -1 ? '' : t.slice(nl + 1).trim();
  if (firstLine.length <= 120 && rest) return { heading: firstLine, body: rest };
  if (nl === -1 && firstLine.length <= 120) return { heading: firstLine, body: '' };
  return { heading: '', body: t };
};

// HTML кнопки-флажка для новости (isFav — избрана ли она). Тот же флажок,
// что используется в списке тикеров для избранного: SVG-иконка lucide
// «bookmark» (BOOKMARK_SVG — определена в js/ui.js; см. также
// .favorite-flag в js/ui.js и css/styles.css). Кнопка прижата к правому
// краю строки новости (position:absolute + стили .news-fav-flag в styles.css).
function newsFlagBtnHtml(link, isFav) {
  const color = isFav ? NEWS_FAV_RED : NEWS_FAV_GRAY;
  const svg = typeof window.BOOKMARK_SVG === 'string' ? window.BOOKMARK_SVG : '';
  return `<button type="button" class="news-fav-flag${isFav ? ' favorite-filled' : ''}"`
    + ` title="${isFav ? 'Убрать из избранного' : 'В избранное'}" aria-pressed="${isFav}"`
    + ` onclick="event.preventDefault(); event.stopPropagation(); toggleNewsFavorite('${encodeURIComponent(link)}', this)"`
    + ` style="color: ${color};">`
    + `<span class="favorite-flag${isFav ? ' favorite-filled' : ''}" style="color: ${color}">${svg}</span></button>`;
}
window.newsFlagBtnHtml = newsFlagBtnHtml;

// === ХЕЛПЕРЫ КОМПАКТНОЙ ЛЕНТЫ НОВОСТЕЙ ===
// Каноничная ссылка на пост — идентификатор новости (как на бэкенде:
// https-схема, без хвостового слэша). Используется и как data-link карточки,
// и как ключ сверки флажков.
const canonicalNewsLink = (l) => {
  let s = (l || '').trim();
  if (s.startsWith('http://')) s = 'https://' + s.slice(7);
  return s.replace(/\/+$/, '');
};

// Guard строк-ссылок новостей (a.news-link в newsRowHtml): строка — ссылка
// ради правого клика (браузерное меню «Открыть ссылку в новой вкладке») и
// Ctrl/Cmd-клика, но ОБЫЧНЫЙ левый клик navigацию не меняет — текст новости
// читается в ленте, а единственное действие строки — флажок-закладка.
// Средняя кнопка (auxclick) не проходит через click и открывает вкладку сама.
document.addEventListener('click', (e) => {
  const a = e.target && e.target.closest ? e.target.closest('a.news-link') : null;
  if (a && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) e.preventDefault();
}, true);

// Русская плюрализация «новость»: 1 новость / 2 новости / 5 новостей.
const pluralNews = (n) => {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return 'новость';
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return 'новости';
  return 'новостей';
};

// Разбор времени поста бэкенда «DD.MM.YYYY HH:MM» (HH:MM может отсутствовать):
// возвращает ключ дня, подпись («Сегодня», «Вчера», «24 ноября») и короткое
// время для колонки строки. null — если формат неожиданный.
const NEWS_MONTHS_RU = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня',
  'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
function parseNewsTime(raw) {
  const s = String(raw == null ? '' : raw).trim();
  const m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})(?:\s+(\d{1,2}):(\d{2}))?$/.exec(s);
  if (!m) return null;
  const day = +m[1], mon = +m[2] - 1, year = +m[3];
  const d = new Date(year, mon, day);
  if (d.getMonth() !== mon || d.getDate() !== day) return null; // несуществующая дата
  const key = `${year}-${String(mon + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const diffDays = Math.round((today - d) / 86400000);
  let label;
  if (diffDays === 0) label = 'Сегодня';
  else if (diffDays === 1) label = 'Вчера';
  else {
    label = `${day} ${NEWS_MONTHS_RU[mon]}`;
    if (year !== now.getFullYear()) label += ` ${year}`;
  }
  const timeShort = m[4] != null ? `${String(m[4]).padStart(2, '0')}:${m[5]}` : '';
  return { key, label, timeShort, full: s };
}

// Группировка ленты по дням (порядок элементов сохраняется — лента приходит
// свежими сверху, поэтому и группы идут от сегодняшнего дня вглубь).
function newsDayGroups(items) {
  const groups = [];
  const byKey = new Map();
  for (const n of items) {
    const p = parseNewsTime(n && n.time);
    const key = p ? p.key : '';
    let g = byKey.get(key);
    if (!g) { g = { key, label: p ? p.label : 'Другие даты', items: [] }; byKey.set(key, g); groups.push(g); }
    g.items.push({ n, p });
  }
  return groups;
}

// Текст поста одной строкой для тизера: Telegram-посты многострочные,
// в компактной строке переносы схлопываются; длина страхуется лимитом
// (визуальный обрез — CSS line-clamp на .news-body).
const collapseNewsBody = (s) => {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return t.length > 280 ? t.slice(0, 280).trimEnd() + '…' : t;
};

// Строка новости — общий шаблон ленты «Новости» и вкладки «Избранные».
// ticker — для вкладки «Избранные»: бейдж тикера рисуем только когда пост
// принадлежит другому тикету, чем выбранный.
// Строка — ссылка (a.news-link) на страницу новости: правый клик открывает
// браузерное меню («Открыть ссылку в новой вкладке»), Ctrl/Cmd+клик и средняя
// кнопка открывают вкладку нативно. Обычный левый клик гасится делегированным
// обработчиком (см. newsRowLinkGuard ниже) — текст читается в ленте, а
// единственное действие строки, как и раньше, — флажок-закладка справа.
// data-link остаётся ключом сверки флажков (canonicalNewsLink).
function newsRowHtml(n, isFav, ticker, parsed) {
  const link = canonicalNewsLink(n.link);
  const teaser = trimNewsTeaser(n.full_text || n.title || link);
  const parts = splitNewsTeaser(teaser);
  const body = parts.body ? collapseNewsBody(parts.body) : '';
  const timeFull = parsed ? parsed.full : String(n.time || '').trim();
  const timeShort = parsed ? (parsed.timeShort || '—') : (timeFull || '—');
  let badge = '';
  if (ticker) {
    const itemTicker = String(n.ticker || '').replace('MOEX:', '').trim().toUpperCase();
    if (itemTicker && itemTicker !== String(ticker).toUpperCase()) {
      badge = `<span class="news-ticker-badge">${escapeHtml(itemTicker)}</span>`;
    }
  }
  return `
    <div class="news-item${isFav ? ' is-fav' : ''}" data-link="${escapeHtml(link)}">
        <a class="news-row news-link" href="${escapeHtml(link)}"
           target="_blank" rel="noopener noreferrer">
            <div class="news-time" title="${escapeHtml(timeFull)}">${escapeHtml(timeShort)}</div>
            <div class="news-text">
                ${parts.heading ? `<div class="news-title">${badge}${escapeHtml(parts.heading)}</div>` : ''}
                ${body ? `<div class="news-body">${escapeHtml(body)}</div>` : ''}
            </div>
        </a>
        ${newsFlagBtnHtml(link, isFav)}
    </div>`;
}

// Лента сгруппированной по дням разметки (шапки дней + строки). isFavAll —
// «всё избранное» (вкладка «Избранные»); для обычной ленты состояние флажка
// берётся из снимка window.newsFavorites по каноничной ссылке.
// Счётчик один — общий размер ленты в первой шапке дня; по дням без счётчиков.
function newsFeedHtml(items, isFavAll, ticker) {
  const groups = newsDayGroups(items);
  return `<div class="news-feed">` + groups.map((g, i) => {
    const countHtml = i === 0
      ? `<span class="news-day-count" title="Всего новостей в ленте">${items.length} ${pluralNews(items.length)}</span>`
      : '';
    return `<div class="news-day-header"><span class="news-day-label">${escapeHtml(g.label)}</span>${countHtml}</div>`
      + g.items.map(({ n, p }) => newsRowHtml(n,
          isFavAll || !!window.newsFavorites[canonicalNewsLink(n.link)], ticker, p)).join('');
  }).join('') + `</div>`;
}

window.loadTickerNews = async function(symbol, forceRefresh = false) {
  console.log("🚀 [DEBUG] loadTickerNews вызвана для:", symbol, "Force:", forceRefresh);

  // Активная лента: доследка после фонового переобновления (см. ниже)
  // перерисовывает список, только если пользователь всё ещё на этом тикере.
  window._newsActiveSymbol = symbol || null;

  if (!symbol || symbol.startsWith('SECTION:')) {
    const panel = document.getElementById('news-panel');
    if (panel) panel.style.display = 'none';
    return;
  }

  const newsPanel = document.getElementById('news-panel');
  const newsList = document.getElementById('news-list');

  if (!newsPanel || !newsList) {
    console.error("❌ [DEBUG] Не найдены элементы!");
    return;
  }

  console.log("✅ [DEBUG] Показываем панель и скелетон...");
  newsPanel.style.display = 'flex';
  // Синхронизируем видимость вкладок с сохранённым выбором (по умолчанию — Новости).
  // Раздел «Избранные новости» отображается только когда в нём есть добавленные
  // новости: если сохранён выбор «news-fav», а избранного у этого тикета нет
  // (например, лента открылась по другому символу, пока снимок флажков ещё не
  // догружен), switchBottomTab сам вернёт пользователя на «Новости».
  const savedTab = sessionStorage.getItem('bottomTab') || 'news';
  if (typeof switchBottomTab === 'function') switchBottomTab(savedTab);

  // Раздел «Избранные новости» показываем только когда в нём реально есть
  // добавленные новости: сразу прячем вкладку для тикета, чей снимок флажков
  // ещё не загружен (актуальное состояние выставит loadNewsFavorites ниже —
  // после него лента рисуется только при наличии избранного у этого тикета).
  if (typeof updateNewsFavTabVisibility === 'function') updateNewsFavTabVisibility();

  // Показываем скелетон только если это принудительное обновление или первый запуск
  if (forceRefresh || newsList.children.length === 0) {
      newsList.innerHTML = `
        <div style="text-align: center; color: var(--muted); padding: 40px;">
          <div style="font-size: 24px; margin-bottom: 12px;">⏳</div>
          <div>${forceRefresh ? 'Принудительное обновление новостей...' : 'Загрузка новостей...'}</div>
        </div>
      `;
  }

  const tickerNorm = String(symbol || '').replace('MOEX:', '').trim().toUpperCase();

  // === ИЗБРАННОЕ НОВОСТЕЙ — НЕЗАВИСИМО ОТ ЛЕНТЫ «НОВОСТИ» ===
  // Флажки и вкладка «Избранные новости» тянутся НАПРЯМУЮ из БД
  // (GET /api/news/favorites?ticker=... читает таблицу news_favorites),
  // поэтому запрашиваем их СРАЗУ, не дожидаясь медленного парсинга
  // Telegram во вкладке «Новости». Раздел «Избранные» появляется и
  // открывается сразу после выбора тикета, даже если лента ещё грузится
  // (или вовсе не загрузилась из-за ошибки/таймаута).
  if (!window.newsFavorites) window.newsFavorites = {};
  // Сохраняем промис загрузки избранного — лента будет ждать его только
  // перед отрисовкой карточек (чтобы флажки не «догонялись» позже), но
  // сам запрос стартует немедленно, параллельно с лентой «Новости».
  window.newsFavoritesLoad = Promise.all([
    window.loadNewsFavorites(tickerNorm).catch(() => {}),
    window.loadNewsAllFavorites().catch(() => {}),
  ]).then(() => {
    // Снимок флажков готов — обновляем видимость раздела и, если
    // пользователь уже сидит на вкладке «Избранные», рисуем её по
    // данным из БД, НЕ дожидаясь ответа ленты «Новости».
    updateNewsFavTabVisibility();
    if (sessionStorage.getItem('bottomTab') === 'news-fav'
        && typeof renderNewsFavoritesTab === 'function') {
      renderNewsFavoritesTab(true);
    }
  }).catch(() => {});

  try {
    let news = [];
    // Криптопары (BINANCE:BTCUSDT) — лента Yahoo Finance по имени монеты
    // (/api/news/crypto, запрос 'BTCUSDT' -> 'Bitcoin' на бэкенде);
    // индексы/форекс/фьючерсы Yahoo (USIDX:...) — без новостей; US-тикеры
    // (US:AAPL) — лента Yahoo Finance (/api/news/us), остальные — бумаги
    // Мосбиржи, лента Telegram @newssmartlab. Для MOEX-ветки проверяем НЕ
    // префикс MOEX:, а отсутствие крипто-префикса: старые записи watchlist
    // хранятся без префикса ('SBER', 'GAZP'), и по гейту startsWith('MOEX:')
    // лента для них не грузилась вовсе («Нет новостей по тикеру» при
    // работающем бэкенде). tickerNorm уже срезает 'MOEX:', а бэкенд
    // принимает и голый тикер, и prefixed-форму.
    if (symbol.startsWith("BINANCE:")) {
      // Крипто-ветка: срезаем 'BINANCE:' — бэкенд сам возвращает symbol
      // с префиксом. tickerNorm префикс сохраняет (срезается только 'MOEX:'),
      // поэтому пару берём из него.
      const pair = tickerNorm.replace("BINANCE:", "");
      const url = `/api/news/crypto/${pair}?force_refresh=${forceRefresh}`;
      console.log("📡 [DEBUG] Отправляем fetch на:", url);

      // Таймаут тот же, что у Telegram/Yahoo-веток: фетч может медлить
      // на резолвинге имени монеты (CoinGecko) при холодном кэше
      const response = await window.fetchWithTimeout(url, {}, 60000);
      console.log("📥 [DEBUG] Ответ получен, статус:", response.status);

      if (response.ok) {
        const data = await response.json();
        news = data.news || [];
        // Stale-while-revalidate: бэкенд отдал устаревшую ленту и фетчит
        // Yahoo в фоне (revalidating=true). Дожидаемся сигнала о завершении
        // и перезапрашиваем ленту — свежие заголовки появляются сами, без
        // перезагрузки страницы. tickerNorm несёт префикс 'BINANCE:' —
        // /api/news/refresh/wait маршрутизирует по нему крипто-ключ.
        if (data.revalidating && !forceRefresh) scheduleNewsRefetch(symbol, tickerNorm);
      }
    } else if (symbol.startsWith("USIDX:")) {
      // Индексы/форекс/сырьё Yahoo (^GSPC, GC=F, DX-Y.NYB) — тот же
      // эндпоинт, что у US-акций: Yahoo ищет новости по символу и отдаёт
      // их с этим символом в relatedTickers. Символ кодируется (^ -> %5E,
      // '=' в GC=F -> %3D); бэкенд сам возвращает symbol с префиксом US:.
      // Ленты может не быть у части символов (DX-Y.NYB) — пустое состояние.
      const ticker = tickerNorm.replace("USIDX:", "");
      const url = `/api/news/us/${encodeURIComponent(ticker)}?force_refresh=${forceRefresh}`;
      console.log("📡 [DEBUG] Отправляем fetch на:", url);

      const response = await window.fetchWithTimeout(url, {}, 60000);
      console.log("📥 [DEBUG] Ответ получен, статус:", response.status);

      if (response.ok) {
        const data = await response.json();
        news = data.news || [];
        // Stale-while-revalidate работает как у US-ветки; ключ события —
        // 'US:^GSPC' (бэкенд маршрутизирует по префиксу US:)
        if (data.revalidating && !forceRefresh) scheduleNewsRefetch(symbol, tickerNorm);
      }
    } else {
      // US-ветка: срезаем 'US:' — бэкенд сам возвращает symbol с префиксом
      const isUs = tickerNorm.startsWith("US:");
      const ticker = isUs ? tickerNorm.replace("US:", "") : tickerNorm;

      // Добавляем параметр force_refresh в URL запроса
      const url = `${isUs ? '/api/news/us' : '/api/news/telegram'}/${ticker}?force_refresh=${forceRefresh}`;
      console.log("📡 [DEBUG] Отправляем fetch на:", url);

      // Парсинг Telegram-канала может занимать десятки секунд — ставим таймаут 60 с,
      // чтобы запрос не «висел» бесконечно и не удерживал индикатор загрузки вкладки
      const response = await window.fetchWithTimeout(url, {}, 60000);
      console.log("📥 [DEBUG] Ответ получен, статус:", response.status);

      if (response.ok) {
        const data = await response.json();
        news = data.news || [];
        // Stale-while-revalidate: бэкенд отдал устаревшую ленту и парсит
        // Telegram в фоне (revalidating=true). Дожидаемся сигнала о
        // завершении и перезапрашиваем ленту — новые посты появляются
        // сами, без перезагрузки страницы.
        if (data.revalidating && !forceRefresh) scheduleNewsRefetch(symbol, tickerNorm);
      }
    }

    // Ждём снимок флажков только перед отрисовкой ЛЕНТЫ: иначе уже
    // избранные новости мелькнули бы серыми флажками (догоняющая
    // перерисовка выглядит дёрганьем). Важно: сам запрос избранного
    // стартовал выше, параллельно с лентой — лента не ждёт избранное,
    // а избранное и вкладка «Избранные» не ждут ответ Telegram-парсера.
    if (window.newsFavoritesLoad) {
      try { await window.newsFavoritesLoad; } catch (e) { /* не критично */ }
    }

    // Ссылка на пост — каноничный идентификатор новости (как на бэкенде:
    // https-схема, без хвостового слэша), по нему сверяем флажки.
    // Канонизация вынесена на уровень модуля (canonicalNewsLink).

// trimNewsTeaser / splitNewsTeaser / newsFlagBtnHtml / NEWS_FAV_* объявлены
// на уровне модуля (см. начало файла) — здесь только отрисовка ленты.

// Компактная лента: строки, сгруппированные по дням (см. newsFeedHtml).
// Пустая лента — дружелюбное пустое состояние вместо чипа «Найдено 0».
newsList.innerHTML = news.length
    ? newsFeedHtml(news, false, '')
    : `<div class="news-empty">Нет новостей по тикеру</div>`;

  } catch (error) {
    console.error('Ошибка загрузки новостей:', error);
    newsList.innerHTML = `<div style="text-align: center; color: #ef5350; padding: 20px;">Ошибка загрузки</div>`;
  }
};

// === КНОПКА ОБНОВЛЕНИЯ НОВОСТЕЙ ===
window.refreshNews = function() {
  const currentList = getCurrentList();
  if (currentList && currentList.activeSymbol) {
    // Передаем true, чтобы бэкенд проигнорировал кэш и спарсил заново
    window.loadTickerNews(currentList.activeSymbol, true);
  }
};

// === ИЗБРАННЫЕ НОВОСТИ (вкладка «Новости» раздела WATCHLIST) ===
// newsFavorites — актуальное избранное {link: {ticker, title}} из БД.
// ВАЖНО (логика «избранное по тикерам»): когда выбран тикет, по нему
// выгружается лента новостей; флажок-закладка ставится в контексте этого тикера
// (в POST сохраняется ticker), и вкладка «Избранные» показывает только
// избранные новости выбранного тикера. Для другого тикета — своё избранное.
// Флажок-кнопка справа у каждой строки новости: bookmark (как у избранных
// тикеров) — серый контур = не избранная, красный закрашенный = избранная.
// Отметка ставится/снимается на сервере (POST /api/news/favorite), поэтому
// переживает смену браузера/устройства.
// Вкладка «Избранные» (между «Новостями» и «Заметками») отображается
// только когда в ней есть добавленные новости — т.е. у выбранного тикета
// есть хотя бы одна избранная новость (см. currentTickerHasFavorites и
// renderNewsFavoritesTab ниже).
window.newsFavorites = window.newsFavorites || {};

// Все избранные новости по всем тикерам {link: {ticker, title}} — нужно
// только для видимости вкладки «Избранные». Вкладка показывается ТОЛЬКО
// когда в ней есть добавленные новости: т.е. выбран тикет и у этого тикета
// есть хотя бы одна избранная новость. При выборе другого тикета без его
// собственного избранного вкладка скрывается. Заполняется
// loadNewsAllFavorites() (используется как словарь меты тикер→название).
window.newsFavoritesAll = window.newsFavoritesAll || {};

// Тикер, чьё избранное сейчас лежит в window.newsFavorites (синхронизация
// при переключении тикеров без перезагрузки страницы).
window.newsFavoritesTicker = window.newsFavoritesTicker || null;

// Кэш списка избранного для вкладки «Избранные Новости» выбранного тикера
// (GET /api/news/favorites/list?ticker=...): [{link, ticker, title, time}, ...].
window.newsFavoritesList = window.newsFavoritesList || [];
window.newsFavoritesListTicker = window.newsFavoritesListTicker || null;

// Есть ли у ВЫБРАННОГО тикета избранные новости. Источник истины —
// window.newsFavorites: снимок избранного именно текущего тикера
// (GET /api/news/favorites?ticker=...), который перезапрашивается при каждом
// выборе тикета вместе с лентой новостей. newsFavoritesTicker — защита от
// «опоздавших» ответов: если снимок относится к другому тикеру, считаем
// избранного нет до его обновления.
function currentTickerHasFavorites() {
  const ticker = currentNewsTicker();
  if (!ticker) return false;
  if (window.newsFavoritesTicker !== ticker) return false;
  return Object.keys(window.newsFavorites || {}).length > 0;
}

// Показывает/скрывает раздел «Избранные новости» (вкладка между «Новостями»
// и «Заметками»). Раздел отображается ТОЛЬКО когда в нём есть добавленные
// новости: т.е. у выбранного тикета есть хотя бы одна избранная новость
// (флажок-закладка). Кнопка вкладки изначально скрыта (style="display:none" в
// index.html); при выборе другого тикета без его собственного избранного
// вкладка скрывается, а если активная вкладка была «Избранные» — возвращаемся
// на «Новости».
window.updateNewsFavTabVisibility = function() {
  const btn = document.getElementById('news-fav-tab-btn');
  if (!btn) return;
  const hasAny = currentTickerHasFavorites();
  btn.style.display = hasAny ? '' : 'none';
  // Панель-контейнер раздела — тоже видима только при наличии избранного
  // (иначе под вкладками оставалась бы пустая полоса прокрутки).
  const pane = document.getElementById('news-fav-list');
  if (pane && !hasAny && sessionStorage.getItem('bottomTab') !== 'news-fav') {
    pane.style.display = 'none';
  }
  if (!hasAny && sessionStorage.getItem('bottomTab') === 'news-fav'
      && typeof switchBottomTab === 'function') {
    switchBottomTab('news');
  }
};

// Актуальное избранное по всем тикерам — словарь метаинформации
// {link: {ticker, title}} (используется как fallback при отрисовке вкладки;
// видимость вкладки определяется избранным выбранного тикета).
window.loadNewsAllFavorites = async function() {
  try {
    const res = await window.fetchWithTimeout(`${API_BASE}/api/news/favorites`, {}, 15000);
    if (!res.ok) return;
    const data = await res.json();
    window.newsFavoritesAll = data.favorites || {};
    updateNewsFavTabVisibility();
  } catch (e) {
    console.error('Ошибка загрузки всего избранного новостей:', e);
  }
};

// Флажки выбранного тикера: GET /api/news/favorites?ticker=SBER.
// При смене тикета лента новостей перезапрашивается вместе с этим списком,
// поэтому красные флажки (и содержимое вкладки «Избранные») всегда
// соответствуют именно текущему тикету.
window.loadNewsFavorites = async function(ticker) {
  const norm = String(ticker || '').replace('MOEX:', '').trim().toUpperCase();
  // Раздел «Избранные новости» отображается только когда в нём реально есть
  // добавленные новости. При смене тикета сразу помечаем снимок флажков
  // устаревшим (пустым) и прячем вкладку: иначе до ответа сервера на экране
  // висело бы избранное предыдущего тикета. Актуальное состояние выставит
  // updateNewsFavTabVisibility() после загрузки ответа ниже.
  window.newsFavoritesTicker = norm || null;
  window.newsFavorites = {};
  updateNewsFavTabVisibility();
  try {
    const url = `${API_BASE}/api/news/favorites` +
      (norm ? `?ticker=${encodeURIComponent(norm)}` : '');
    const res = await window.fetchWithTimeout(url, {}, 15000);
    if (!res.ok) return;
    const data = await res.json();
    window.newsFavorites = data.favorites || {};
    window.newsFavoritesTicker = norm || null;
    // Если лента уже отрисована — обновляем флажки без полной перерисовки
    document.querySelectorAll('#news-list .news-item').forEach(updateNewsItemFlag);
    updateNewsFavTabVisibility();
  } catch (e) {
    console.error('Ошибка загрузки избранного новостей:', e);
  }
};

// Точечное обновление одной кнопки-флажка (без поиска карточки по document):
// перекрашивает bookmark (красная заливка / серый контур) под состояние
// isFav. Используется и для мгновенного отклика на клик, и для синхронизации
// карточек после загрузки избранного из БД.
function applyNewsFlagState(btn, isFav) {
  if (!btn) return;
  const hex = isFav ? NEWS_FAV_RED : NEWS_FAV_GRAY;
  const svg = typeof window.BOOKMARK_SVG === 'string' ? window.BOOKMARK_SVG : '';
  // 1) Обновляем span.favorite-flag, если он реально есть среди детей узла
  //    (в настоящем DOM — это querySelector, в мини-DOM тестов — _kids).
  let flagEl = null;
  try { flagEl = (typeof btn.querySelector === 'function') ? btn.querySelector('.favorite-flag') : null; } catch (e) { flagEl = null; }
  if (!flagEl && Array.isArray(btn._kids)) {
    flagEl = btn._kids.find(k => k && k._isFlagSpan) || null;
  }
  if (flagEl) {
    flagEl.style.color = hex;
    flagEl.className = 'favorite-flag' + (isFav ? ' favorite-filled' : '');
    flagEl.innerHTML = svg;
    const svgEl = (typeof flagEl.querySelector === 'function') ? flagEl.querySelector('svg') : null;
    if (svgEl && typeof svgEl.setAttribute === 'function' && isFav) {
      svgEl.setAttribute('fill', hex);
      svgEl.setAttribute('stroke', hex);
    }
  }
  // 2) Всегда обновляем разметку самой кнопки (в реальном DOM children[0]
  //    тот же span, что обработан выше — двойная запись безвредна; в
  //    тестовом мини-DOM именно innerHTML кнопки виден проверкам теста).
  btn.innerHTML = `<span class="favorite-flag${isFav ? ' favorite-filled' : ''}" style="color: ${hex}">${svg}</span>`;
  if (isFav) {
    // Закрашенный bookmark: fill/stroke прямо на SVG (как в updateRow ui.js)
    btn.innerHTML = btn.innerHTML.replace('<svg ', `<svg fill="${hex}" stroke="${hex}" `);
  }
  btn.className = 'news-fav-flag' + (isFav ? ' favorite-filled' : '');
  btn.attrs = btn.attrs || {};
  btn.attrs.class = btn.className;
  btn.title = isFav ? 'Убрать из избранного' : 'В избранное';
  if (typeof btn.setAttribute === 'function') btn.setAttribute('aria-pressed', String(isFav));
}

// Перекрашивает одну карточку новости под текущее состояние избранного.
// Ищет карточку по data-link во всех списках: и в ленте «Новости»,
// и во вкладке «Избранные Новости». Вкладка теперь индивидуальна по
// тикерам, поэтому там флажок всегда красный — не зависит от снимка
// window.newsFavorites выбранного тикета (иначе карточка из «Избранного»
// при синхронизации состояния стала бы серой).
window.updateNewsItemFlag = function(itemOrLink) {
  const items = (typeof itemOrLink === 'string')
    ? document.querySelectorAll(`.news-item[data-link="${CSS.escape(itemOrLink)}"]`)
    : [itemOrLink];
  for (const item of items) {
  if (!item) continue;
  const link = item.dataset.link || '';
  const inFavPane = !!(item.closest && item.closest('#news-fav-list'));
  const isFav = inFavPane || !!window.newsFavorites[link];
  const btn = item.querySelector('button');
  applyNewsFlagState(btn, isFav);
  // Подсветка строки теперь классом (см. .news-item.is-fav в styles.css):
  // фон/hover целиком в CSS, никаких inline-стилей и onmouseover-обработчиков.
  // Прямая запись className (а не classList) — чтобы работать и в мини-DOM тестов.
  item.className = 'news-item' + (isFav ? ' is-fav' : '');
  }
};

// Клик по флажку: ставим/снимаем избранное. Ссылка передаётся закодированной,
// чтобы не ломать inline-обработчик спецсимволами. Работает и из ленты
// «Новости», и из вкладки «Избранные Новости» (там флажок всегда красный —
// клик по нему снимает отметку, и карточка исчезает из избранной вкладки).
window.toggleNewsFavorite = async function(encodedLink, btnEl) {
  let link = encodedLink;
  try { link = decodeURIComponent(encodedLink); } catch (e) { /* оставляем как есть */ }
  if (!link) return;

  const item = btnEl ? btnEl.closest('.news-item') : null;
  // Если карточка лежит во вкладке «Избранные» — она избрана по определению,
  // даже если снимок window.newsFavorites ещё не содержит эту ссылку (например,
  // избранное подтянулось из БД уже после отрисовки вкладки). Иначе первый
  // клик по флажку там ошибочно считался бы «добавлением», сервер возвращал
  // дубликат и отметка не ставилась.
  const inFavPane = !!(item && item.closest && item.closest('#news-fav-list'));
  const wasFav = inFavPane || !!window.newsFavorites[link];

  // Тикер, по которому открыта лента — сохраняем в контекст избранной новости
  const cur = typeof getCurrentList === 'function' ? getCurrentList() : null;
  const ticker = cur && cur.activeSymbol ? cur.activeSymbol.replace('MOEX:', '').toUpperCase() : null;
  const titleEl = item ? item.querySelector('a div div') : null;

  // Мгновенный отклик: меняем состояние до ответа сервера.
  if (wasFav) delete window.newsFavorites[link];
  else window.newsFavorites[link] = { ticker: ticker || null, title: titleEl ? titleEl.textContent.trim().slice(0, 300) : null };
  // Перекрашиваем ВСЕ карточки с этой ссылкой (лента «Новости» и вкладка
  // «Избранные») по актуальному снимку window.newsFavorites. Раньше здесь
  // вызывалась несуществующая функция updateNewsFlagButton — из-за этого
  // клик падал с ReferenceError и избранное не сохранялось.
  updateNewsItemFlag(link);
  // Дополнительно обновляем и саму нажатую кнопку напрямую: в реальном DOM
  // это тот же узел, что найден выше, но если он лежит в панели, недоступной
  // document.querySelectorAll (или мини-DOM теста), вид флажка всё равно
  // должен измениться сразу.
  if (btnEl && btnEl.tagName === 'BUTTON') applyNewsFlagState(btnEl, !wasFav);
  // Синхронизируем «глобальный» снимок избранного (словарь метаинформации).
  // Видимость вкладки «Избранные» зависит от избранного выбранного тикета:
  // первый флажок — вкладка появляется, снятие последнего у этого тикета —
  // скрывается (избранное других тикетов на это не влияет).
  if (wasFav) delete window.newsFavoritesAll[link];
  else window.newsFavoritesAll[link] = window.newsFavorites[link];
  updateNewsFavTabVisibility();
  syncNewsFavoritesList(link, !wasFav, item);

  try {
    const res = await window.fetchWithTimeout(`${API_BASE}/api/news/favorite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        link: link,
        favorite: !wasFav,
        ticker: ticker,
        title: titleEl ? titleEl.textContent.trim().slice(0, 300) : null,
      }),
    }, 15000);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } catch (e) {
    console.error('Ошибка сохранения избранной новости:', e);
    // откат оптимистичного изменения при ошибке сети/сервера
    if (wasFav) window.newsFavorites[link] = { ticker: ticker || null, title: titleEl ? titleEl.textContent.trim().slice(0, 300) : null };
    else delete window.newsFavorites[link];
    if (wasFav) window.newsFavoritesAll[link] = window.newsFavorites[link];
    else delete window.newsFavoritesAll[link];
    updateNewsItemFlag(link);
    updateNewsFavTabVisibility();
    syncNewsFavoritesList(link, wasFav, item);
  }
};

// Обновляет кэш newsFavoritesList после локального переключения флажка,
// чтобы вкладка «Избранные Новости» оставалась синхронной без лишнего
// запроса к серверу. Список относится только к выбранному тикеру: при
// снятии флажка карточка убирается из вкладки, при добавлении — полный
// перезапрос списка (нужны заголовок/время поста, которых у нас локально
// может не быть).
window.syncNewsFavoritesList = function(link, added, item) {
  if (!Array.isArray(window.newsFavoritesList)) window.newsFavoritesList = [];
  const idx = window.newsFavoritesList.findIndex(n => n.link === link);
  if (!added) {
    // снимаем везде: удаляем карточку из вкладки «Избранные», если она там есть
    if (idx !== -1) window.newsFavoritesList.splice(idx, 1);
    const favPane = document.getElementById('news-fav-list');
    const favItem = favPane ? favPane.querySelector(`.news-item[data-link="${CSS.escape(link)}"]`) : null;
    if (favItem) favItem.remove();
    // Карточка удалена точечно, без полной перерисовки — обновляем счётчик
    // в шапке вкладки («Избранные новости (TICKER): N»), иначе он остаётся
    // устаревшим до следующей полной отрисовки.
    const cnt = document.getElementById('news-fav-count');
    if (cnt) cnt.textContent = String(window.newsFavoritesList.length);
    if (favPane && sessionStorage.getItem('bottomTab') === 'news-fav'
        && window.newsFavoritesList.length === 0) renderNewsFavoritesTab();
    return;
  }
  if (idx !== -1) return; // уже в списке
  if (item && item.closest('#news-fav-list')) return; // пришла из этой же вкладки
  if (typeof renderNewsFavoritesTab === 'function') renderNewsFavoritesTab(true);
};

// Тикер, чьё избранное показывается во вкладке «Избранные Новости»:
// активный символ текущего списка watchlist (у каждого тикета своё
// избранное). Пустая строка, если тикет ещё не выбран.
function currentNewsTicker() {
  const cur = typeof getCurrentList === 'function' ? getCurrentList() : null;
  return cur && cur.activeSymbol
    ? cur.activeSymbol.replace('MOEX:', '').trim().toUpperCase()
    : '';
}

// === ВКЛАДКА «ИЗБРАННЫЕ НОВОСТИ» (между «Новостями» и «Заметками») ===
// Раздел отображается только когда в нём есть добавленные новости: т.е.
// у ВЫБРАННОГО тикета есть хотя бы одна избранная новость (флажок-закладка).
// Внутри — избранные посты именно выбранного тикера (свежие сверху),
// каждая строка с красным флажком-закладкой справа; клик по флажку снимает
// избранное и убирает строку. При выборе другого тикета перерисовывается его
// собственное избранное (а своего нет — вкладка скрывается).
window.renderNewsFavoritesTab = async function(force = false) {
  const pane = document.getElementById('news-fav-list');
  if (!pane) return;
  const ticker = currentNewsTicker();
  // Избранное привязано к тикету: без выбранного тикета или без избранного
  // у него раздел пуст — прячем вкладку (updateNewsFavTabVisibility сама
  // вернёт пользователя на «Новости», если он сидел на «Избранных»).
  if (!ticker || !currentTickerHasFavorites()) {
    window.newsFavoritesList = [];
    window.newsFavoritesListTicker = null;
    pane.innerHTML = `<div class="news-empty">
        Избранных новостей пока нет — отметьте новость флажком-закладкой во вкладке «Новости»
    </div>`;
    updateNewsFavTabVisibility();
    return;
  }
  updateNewsFavTabVisibility();
  // Черновая отрисовка из имеющегося кэша — но только если кэш относится
  // к тому же тикеру (иначе под ним избранное другого тикета — мигаем
  // пустой вкладкой до ответа сервера, это честнее чужого списка).
  if (window.newsFavoritesListTicker === (ticker || null)) {
    drawNewsFavorites(pane, window.newsFavoritesList.filter(n => window.newsFavorites[n.link]), ticker);
  } else {
    pane.innerHTML = `<div class="news-empty">Загрузка избранного...</div>`;
  }
  // Данные тянутся НАПРЯМУЮ из БД (GET /api/news/favorites/list?ticker=...):
  // бэкенд читает news_favorites + news_cache и отвечает сразу, не дожидаясь
  // загрузки ленты во вкладке «Новости» и не запуская парсинг Telegram.
  // Поэтому здесь нет ни принудительного loadTickerNews, ни ожидания её
  // ответа — вкладка «Избранные» полностью независима от «Новостей».
  try {
    const url = `${API_BASE}/api/news/favorites/list` +
      (ticker ? `?ticker=${encodeURIComponent(ticker)}` : '');
    const res = await window.fetchWithTimeout(url, {}, 15000);
    if (!res.ok) return;
    const data = await res.json();
    window.newsFavoritesList = data.news || [];
    window.newsFavoritesListTicker = ticker || null;
    // Сервер мог ответить уже для другого тикета (пользователь переключился) —
    // рисуем только актуальный ответ.
    if (currentNewsTicker() === ticker) {
      drawNewsFavorites(pane, window.newsFavoritesList, ticker);
    }
  } catch (e) {
    console.error('Ошибка загрузки списка избранных новостей:', e);
  }
};

// escapeHtml — единая копия в state.js (подключён раньше api.js); здесь
// локальных дубликатов больше нет.

function drawNewsFavorites(pane, items, ticker) {
  if (!items || items.length === 0) {
    const who = ticker ? ` по тикеру ${escapeHtml(ticker)}` : '';
    pane.innerHTML = `<div class="news-empty">
        Избранных новостей${who} пока нет — отметьте новость флажком-закладкой во вкладке «Новости»
    </div>`;
    return;
  }
  const shownTicker = (items[0] && items[0].ticker) || ticker || '';
  // Тихая шапка с тикером и счётчиком (news-fav-count обновляется при снятии
  // флажка — см. syncNewsFavoritesList), далее та же компактная лента по дням,
  // что и во вкладке «Новости», но все строки избранной (is-fav).
  pane.innerHTML = `
<div class="news-fav-head">
    <span class="favorite-flag favorite-filled" aria-hidden="true"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"/></svg></span>
    <span>Избранные новости${shownTicker ? ` · ${escapeHtml(shownTicker)}` : ''}</span>
    <strong id="news-fav-count" title="Новостей в избранном">${items.length}</strong>
</div>
${newsFeedHtml(items, true, ticker)}
`;
}

// === АНИМАЦИЯ СКЕЛЕТОНА ===
if (!document.getElementById('news-skeleton-style')) {
  const style = document.createElement('style');
  style.id = 'news-skeleton-style';
  style.textContent = `@keyframes pulse { 0% { opacity: 0.6; } 50% { opacity: 1; } 100% { opacity: 0.6; } }`;
  document.head.appendChild(style);
}