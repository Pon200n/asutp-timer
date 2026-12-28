/*
 * Проверка согласованности тревог: системные уведомления и внутренний таймер
 * должны давать одни и те же id и одни и те же тексты.
 *
 * Запуск:  node tools/test-alerts.js
 */
const path = require('path');

// --- Заглушки браузера ---
global.window = global;
global.document = {
  getElementById: () => null,
  querySelectorAll: () => [],
  addEventListener: () => {},
  createElement: () => ({ style: {}, classList: { add() {}, remove() {}, toggle() {} } })
};
global.localStorage = { getItem: () => null, setItem: () => {} };
global.navigator = {};
global.speechSynthesis = null;
global.AudioContext = null;

const load = f => require(path.join(__dirname, '..', 'www', 'js', f));
load('config.js');
load('utils.js');
load('state.js');
load('scheduler.js');
load('alerts.js');

// Цепочка: операция 1 (20 мин) пересекает перерыв 09:00–09:15,
// затем операция 2 (10 мин) и операция 3 (5 мин).
const chain = [{
  instanceId: 'inst1',
  name: 'ЩУЭ АСУТП СААТ-4',
  steps: [
    { min: 20, label: 'СААТ-4: Операция 1' },
    { min: 10, label: 'СААТ-4: Операция 2' },
    { min: 5, label: 'СААТ-4: Операция 3' }
  ]
}];

const startMs = new Date(2026, 0, 5, 8, 50, 0, 0).getTime();   // 08:50
const events = App.Scheduler.calculate(chain, startMs, startMs);

console.log('=== СОБЫТИЯ РАСПИСАНИЯ ===');
events.forEach((e, i) => {
  console.log(
    String(i).padStart(2) + '  ' + e.type.padEnd(11) +
    App.Utils.fmtTimeFromMs(e.startMs) + ' → ' + App.Utils.fmtTimeFromMs(e.endMs) +
    '  ' + e.label
  );
});

// 1) Тревоги от каждого события (внутренний путь)
const perEvent = [];
events.forEach((ev, i) => {
  App.Alerts.buildAlerts(ev, i, events).forEach(a => perEvent.push(a));
});

// 2) Полный список тревог смены (путь системных уведомлений)
const shift = App.Alerts.buildShiftAlerts(events, startMs);

console.log('\n=== ТРЕВОГИ СМЕНЫ (как уйдут в уведомления) ===');
shift.forEach(a => {
  console.log(
    'id=' + String(a.id).padStart(3) + '  ' + App.Utils.fmtTimeFromMs(a.atMs) +
    '  ' + a.title.padEnd(22) + ' | ' + a.text
  );
});

// --- Проверки ---
let fail = 0;
const check = (name, cond, extra) => {
  console.log((cond ? '  OK   ' : '  FAIL ') + name + (extra ? ' → ' + extra : ''));
  if (!cond) fail++;
};

console.log('\n=== ПРОВЕРКИ ===');

// id тревог уникальны
const ids = shift.map(a => a.id);
check('id тревог уникальны', new Set(ids).size === ids.length, ids.join(','));

// id из buildShiftAlerts совпадают с id из buildAlerts (иначе уведомление и
// внутренний таймер не поймут друг друга)
const perIds = perEvent.map(a => a.id).sort();
const shiftIds = shift.filter(a => a.id !== 1).map(a => a.id).sort();
check('id уведомлений == id внутренних тревог',
  JSON.stringify(perIds) === JSON.stringify(shiftIds),
  'внутр:[' + perIds + '] уведомл:[' + shiftIds + ']');

// нет двух одинаковых id в уведомлениях
check('нет дублей id', new Set(ids).size === ids.length);

// перерыв не продублирован: событие break_start после частичной операции
// не должно давать вторую тревогу
const breakStarts = shift.filter(a => a.text.indexOf('НАЧАЛСЯ ПЕРЕРЫВ') === 0);
check('перерыв не продублирован', breakStarts.length === 1, 'найдено ' + breakStarts.length);

// каждая тревога попадает в будущее/прошедшее корректно
check('все тревоги имеют atMs', shift.every(a => typeof a.atMs === 'number'));

// событие операции, разорванной перерывом, не объявляет «ЗАКОНЧИЛАСЬ»
// (операция 1 разорвана перерывом 09:00–09:15 и завершается второй частью)
const finished = shift.filter(a => a.text.indexOf('ЗАКОНЧИЛАСЬ') !== -1);
check('«ЗАКОНЧИЛАСЬ» ровно 3 раза (операции 1, 2, 3)', finished.length === 3,
  finished.map(a => a.text).join(' / '));

// в текстах тревог не должно быть служебной приписки «(часть N)»
check('в текстах нет «(часть N)»', !shift.some(a => /\(часть\s*\d+\)/.test(a.text)),
  shift.filter(a => /\(часть\s*\d+\)/.test(a.text)).map(a => a.text).join(' / '));

// ---------- ОДНА ТРЕВОГА НА ГРАНИЦЕ ОПЕРАЦИЙ ----------
// Раньше на стыке операций было ДВА оповещения с ОДНИМ временем срабатывания:
// они приходили за ~70 мс друг за другом, вторая фраза обрывала первую
// (TextToSpeech QUEUE_FLUSH), а нативное окно (singleTask) показывало вторую
// тревогу, а веб-оверлей — первую. Из-за этого подтверждения не совпадали.
console.log('\n=== ПРОВЕРКИ ГРАНИЦЫ ОПЕРАЦИЙ ===');

const setDelays = (blockDelaySec, resumeDelaySec) => {
  App.State.settings.blockDelaySec = blockDelaySec;
  App.State.settings.resumeDelaySec = resumeDelaySec;
};

setDelays(0, 0);
const shift0 = App.Alerts.buildShiftAlerts(events, startMs);
const perEvent0 = [];
events.forEach((ev, i) => {
  App.Alerts.buildAlerts(ev, i, events).forEach(a => perEvent0.push(a));
});

check('на каждое событие — не больше одной тревоги',
  events.every((ev, i) => App.Alerts.buildAlerts(ev, i, events).length <= 1),
  events.map((ev, i) => App.Alerts.buildAlerts(ev, i, events).length).join(','));

// Старт смены (id 1) в по-событийной выборке отсутствует — сравниваем без него
const shift0Ids = shift0.filter(a => a.id !== 1).map(a => a.id).sort();
const perEvent0Ids = perEvent0.map(a => a.id).sort();
check('id тревог смены == id тревог по событиям',
  JSON.stringify(shift0Ids) === JSON.stringify(perEvent0Ids),
  'смена:[' + shift0Ids + '] события:[' + perEvent0Ids + ']');

const boundaries0 = shift0.filter(a => a.text.indexOf('ЗАКОНЧИЛАСЬ. НУЖНО НАЧАТЬ:') !== -1);
check('границы операций объединены в одно оповещение',
  boundaries0.length === 2,
  boundaries0.map(a => a.id + ': ' + a.text).join(' / '));

check('в одной тревоге «НУЖНО НАЧАТЬ» не больше одного раза',
  shift0.every(a => (a.text.match(/НУЖНО НАЧАТЬ/g) || []).length <= 1));

check('нет отдельной тревоги «ВНИМАНИЕ // НАЧАЛО»',
  !shift0.some(a => a.title === 'ВНИМАНИЕ // НАЧАЛО'));

check('у объединённой тревоги есть фраза для голоса',
  boundaries0.every(a => a.voice && a.voice.indexOf(a.text) !== -1),
  boundaries0.map(a => a.voice).join(' / '));

// Задержка на границе БЛОКОВ: цепочка из двух блоков.
const twoBlocks = [
  { instanceId: 'b1', name: 'Блок 1', steps: [{ min: 20, label: 'Оп1' }, { min: 10, label: 'Оп2' }] },
  { instanceId: 'b2', name: 'Блок 2', steps: [{ min: 15, label: 'Оп3' }] }
];
const events2 = App.Scheduler.calculate(twoBlocks, startMs, startMs);

setDelays(0, 0);
const shift2a = App.Alerts.buildShiftAlerts(events2, startMs);
const insideBlock = shift2a.filter(a => a.text.indexOf('ЗАКОНЧИЛАСЬ. НУЖНО НАЧАТЬ: Оп2') !== -1);
const atBlockBorder = shift2a.filter(a => a.text.indexOf('ЗАКОНЧИЛАСЬ. НУЖНО НАЧАТЬ: Оп3') !== -1);
check('внутри блока — одна объединённая тревога', insideBlock.length === 1,
  insideBlock.map(a => a.text).join(' / '));
check('на границе блоков — одна объединённая тревога', atBlockBorder.length === 1,
  atBlockBorder.map(a => a.text).join(' / '));

setDelays(15, 0);
const shift2b = App.Alerts.buildShiftAlerts(events2, startMs);
const splitInside = shift2b.filter(a => a.text.indexOf('НУЖНО НАЧАТЬ: Оп2') !== -1);
const splitBorder = shift2b.filter(a => a.text.indexOf('НУЖНО НАЧАТЬ: Оп3') !== -1);
check('задержка не действует внутри блока', splitInside.length === 1,
  splitInside.map(a => a.text).join(' / '));
check('задержка на границе блоков разделяет тревогу надвое', splitBorder.length === 1,
  splitBorder.map(a => a.text).join(' / '));
const delayed = splitBorder[0];
const fact = shift2b.find(a => a.text.indexOf('Оп2 ЗАКОНЧИЛАСЬ') === 0);
check('«начать следующий блок» позже «операция закончилась»',
  !!(delayed && fact) && delayed.atMs > fact.atMs,
  delayed && fact ? (delayed.atMs - fact.atMs) + ' мс' : 'нет');
check('задержка ровно 15 секунд',
  !!(delayed && fact) && (delayed.atMs - fact.atMs) === 15000,
  delayed && fact ? (delayed.atMs - fact.atMs) + ' мс' : 'нет');

setDelays(0, 0);

// ---------- ПОДТВЕРЖДЕНИЕ: одно подтверждение снимает всё сработавшее ----------
console.log('\n=== ПРОВЕРКИ ОЧЕРЕДИ ===');

const freshQueue = () => {
  App.Alerts.queue = [];
  App.Alerts.currentAlert = null;
  App.Alerts.isShowing = false;
  App.Alerts.handled = {};
};

freshQueue();
App.Alerts.enqueue({ id: 41, title: 'ВНИМАНИЕ', text: 'A', kind: 'op_finish', mode: 'op' });
App.Alerts.enqueue({ id: 51, title: 'ВНИМАНИЕ', text: 'B', kind: 'op_finish', mode: 'op' });
App.Alerts.enqueue({ id: 61, title: 'ВНИМАНИЕ', text: 'C', kind: 'op_finish', mode: 'op' });

check('в очереди три тревоги, на экране первая',
  App.Alerts.currentAlert && App.Alerts.currentAlert.id === 41 &&
  App.Alerts.queue.length === 2,
  'current=' + (App.Alerts.currentAlert && App.Alerts.currentAlert.id) +
  ' queue=' + App.Alerts.queue.length);

App.Alerts.acknowledge();
check('подтверждение снимает всю очередь',
  App.Alerts.currentAlert === null && App.Alerts.queue.length === 0,
  'current=' + (App.Alerts.currentAlert && App.Alerts.currentAlert.id) +
  ' queue=' + App.Alerts.queue.length);

freshQueue();
App.Alerts.enqueue({ id: 41, title: 'ВНИМАНИЕ', text: 'A', kind: 'op_finish', mode: 'op' });
App.Alerts.acknowledge();
check('подтверждённая тревога не показывается снова',
  App.Alerts.currentAlert === null && App.Alerts.queue.length === 0);

// новая тревога после подтверждения — показывается
App.Alerts.onNativeAlarm({ id: 71, title: 'ВНИМАНИЕ', text: 'новая' });
check('новая тревога после подтверждения показывается',
  App.Alerts.currentAlert && App.Alerts.currentAlert.id === 71,
  'current=' + (App.Alerts.currentAlert && App.Alerts.currentAlert.id));

// смена — сброс памяти о показанных тревогах
freshQueue();
App.Alerts.enqueue({ id: 41, title: 'ВНИМАНИЕ', text: 'A', kind: 'op_finish', mode: 'op' });
App.Alerts.resetQueue();
check('смена сбрасывает память о показанных тревогах',
  App.Alerts.handled[41] !== true && App.Alerts.currentAlert === null);

freshQueue();

// ---------- Округление и ранний старт (ТЗ п.6.2 / 6.3) ----------
const T = (h, m, s) => new Date(2026, 0, 5, h, m, s, 0).getTime();
const setMode = (roundingMode, earlyAlertSec) => {
  App.State.settings.roundingMode = roundingMode;
  App.State.settings.earlyAlertSec = earlyAlertSec;
};
const fmt = ms => App.Utils.fmtTimeFromMs(ms);

setMode('off', 0);
check('без округления и раннего старта время не меняется',
  App.Alerts.alarmTimeFor(T(12, 34, 45)) === T(12, 34, 45));

setMode('down', 0);
check('округление вниз: 12:34:45 → 12:34:00',
  App.Alerts.alarmTimeFor(T(12, 34, 45)) === T(12, 34, 0),
  fmt(App.Alerts.alarmTimeFor(T(12, 34, 45))));

setMode('up', 0);
check('округление вверх: 12:34:45 → 12:35:00',
  App.Alerts.alarmTimeFor(T(12, 34, 45)) === T(12, 35, 0),
  fmt(App.Alerts.alarmTimeFor(T(12, 34, 45))));

setMode('off', 30);
check('ранний старт без округления: 12:34:45 → 12:34:15',
  App.Alerts.alarmTimeFor(T(12, 34, 45)) === T(12, 34, 15),
  fmt(App.Alerts.alarmTimeFor(T(12, 34, 45))));

setMode('down', 15);
check('округление + ранний старт: 12:34:45 → 12:33:45',
  App.Alerts.alarmTimeFor(T(12, 34, 45)) === T(12, 33, 45),
  fmt(App.Alerts.alarmTimeFor(T(12, 34, 45))));

setMode('down', 0);
check('округление не трогает время ровно на границе минуты',
  App.Alerts.alarmTimeFor(T(12, 34, 0)) === T(12, 34, 0));

// тревоги строятся с округлённым временем
setMode('down', 0);
const roundedAlerts = App.Alerts.buildShiftAlerts(events, startMs);
check('время тревог округлено по настройке',
  roundedAlerts.every(a => a.atMs % 60000 === 0),
  roundedAlerts.map(a => fmt(a.atMs)).join(' '));

setMode('off', 0);

console.log('\n' + (fail ? '✗ ПРОВАЛЕНО: ' + fail : '✓ Все проверки пройдены'));
process.exit(fail ? 1 : 0);
