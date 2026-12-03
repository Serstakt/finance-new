/* ==========================================================================
   Тема оформления: тёмная/светлая (data-theme на <html>).
   Стартовое значение ставит inline-скрипт в <head> index.html ДО отрисовки
   (localStorage → иначе prefers-color-scheme). Здесь — API для остальных
   модулей и кнопка-переключатель в навбаре.

   Соглашение для JS-рисовалок (canvas/KLineChart/heatmap): подписываться на
   'themechange' на document и перерисовываться; цвета брать через
   themeVar('--token'), чтобы единственным источником палитры оставался CSS.
   ========================================================================== */
(function () {
  'use strict';

  /** Текущая тема: 'dark' | 'light' (по data-theme <html>; дефолт — тёмная,
      чтобы тесты/страница без head-скрипта вели себя как раньше) */
  function getTheme() {
    return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
  }

  /** Применить тему. persist=true — запомнить выбор поверх системной настройки */
  function setTheme(theme, persist) {
    theme = theme === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.theme = theme;
    if (persist) {
      try { localStorage.setItem('theme', theme); } catch (e) { /* приватный режим */ }
    }
    updateToggle();
    // Слушатели (heatmap, futoi, watchlist_chart, portfolio, виджеты главной)
    document.dispatchEvent(new CustomEvent('themechange', { detail: { theme: theme } }));
  }

  function toggleTheme() {
    setTheme(getTheme() === 'dark' ? 'light' : 'dark', true);
  }

  /** Значение CSS-переменной темы (для canvas/KLineChart/Chart.js) */
  function themeVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }

  /* Иконки солнце/луна (stroke- SVG, масштабируются под .nav-icon-btn svg) */
  var SUN_SVG =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<circle cx="12" cy="12" r="4"></circle>' +
    '<path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2' +
    'M4.93 19.07l1.41-1.41m11.32-11.32 1.41-1.41"></path></svg>';
  var MOON_SVG =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"></path></svg>';

  /** На светлом показываем луну (переключить на тёмную) и наоборот */
  function updateToggle() {
    var btn = document.getElementById('theme-toggle');
    if (!btn) return;
    var light = getTheme() === 'light';
    btn.innerHTML = light ? MOON_SVG : SUN_SVG;
    btn.title = light ? 'Переключить тему (сейчас: светлая)' : 'Переключить тему (сейчас: тёмная)';
  }

  // Кнопка появляется вместе с DOM (скрипты defer — DOMContentLoaded ещё впереди),
  // на случай динамической замены навбара — повторная попытка по событию темы.
  document.addEventListener('DOMContentLoaded', updateToggle);
  document.addEventListener('themechange', updateToggle);

  // Системная тема изменилась и пользователь не делал явного выбора — едем вслед за ОС
  var media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null;
  if (media && media.addEventListener) {
    media.addEventListener('change', function (e) {
      var saved = null;
      try { saved = localStorage.getItem('theme'); } catch (err) { /* приватный режим */ }
      if (saved !== 'light' && saved !== 'dark') setTheme(e.matches ? 'light' : 'dark', false);
    });
  }

  window.getTheme = getTheme;
  window.setTheme = setTheme;
  window.toggleTheme = toggleTheme;
  window.themeVar = themeVar;
})();
