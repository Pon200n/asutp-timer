window.App = window.App || {};

App.Alerts = {
  audioCtx: null,
  silentAudio: null,
  alarmLoopTimer: null,
  availableVoices: [],
  queue: [],
  currentAlert: null,
  isShowing: false,
  // Какие тревоги уже показаны/подтверждены (id из buildAlerts).
  // Нужно, чтобы системное уведомление и внутренний таймер не дублировали друг друга.
  handled: {},

  // ---------- ИНИЦИАЛИЗАЦИЯ ----------
  init: function () {
    this.loadVoices();
    // Разблокировка AudioContext по первому жесту (иначе браузер блокирует звук)
    const unlock = () => this.initAudio();
    document.addEventListener('click', unlock);
    document.addEventListener('touchstart', unlock);
  },

  loadVoices: function () {
    if (!window.speechSynthesis) return;
    const reload = () => {
      const all = window.speechSynthesis.getVoices();
      const googleRu = all.filter(v =>
        v.lang && v.lang.toLowerCase().includes('ru') &&
        v.name.toLowerCase().includes('google'));
      const fallbackRu = all.filter(v => v.lang && v.lang.toLowerCase().includes('ru'));
      this.availableVoices = googleRu.length ? googleRu : (fallbackRu.length ? fallbackRu : []);
    };
    reload();
    window.speechSynthesis.onvoiceschanged = reload;
  },

  initAudio: function () {
    try {
      if (!this.audioCtx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (AC) this.audioCtx = new AC();
      }
      if (this.audioCtx && this.audioCtx.state === 'suspended') {
        this.audioCtx.resume();
      }
      if (!this.silentAudio) {
        this.silentAudio = new Audio(
          "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA"
        );
        this.silentAudio.loop = true;
      }
      this.silentAudio.play().catch(() => {});
    } catch (e) {}
  },

  // ---------- ГОЛОС ----------
  speak: function (text) {
    if (!text) return;
    if (App.State.settings.voiceMode === 'signal') return;

    // Нативный синтез — работает при погашенном экране (в WebView speechSynthesis
    // на Android вообще не работает).
    if (App.Native && App.Native.available && App.Native.tts) {
      App.Native.speak(text);
      return;
    }

    // Браузерный запасной вариант (веб-прототип).
    try {
      if (!window.speechSynthesis) return;
      window.speechSynthesis.cancel();
      const utt = new SpeechSynthesisUtterance(text);
      utt.lang = 'ru-RU';
      utt.pitch = App.State.settings.voicePitch || 1.35;
      utt.rate  = App.State.settings.voiceRate  || 1.03;
      if (this.availableVoices[0]) utt.voice = this.availableVoices[0];
      window.speechSynthesis.speak(utt);
    } catch (e) {}
  },

  buildPhrase: function (text, kind) {
    const style = App.State.settings.voiceStyle || 'edgerunners';
    if (style === 'edgerunners') {
      if (kind === 'break_start_text') return 'Перерыв, чумба! Таймер на паузе, можно выдохнуть.';
      if (kind === 'break_end_text')   return 'Перерыв окончен, нетраннер! Возвращаемся к работе.';
      if (kind === 'op_finish') {
        const intros = ['Эй, чумба, время вышло!', 'Найт-Сити не ждёт!', 'Сигнал системы!'];
        return intros[Math.floor(Math.random() * intros.length)] + ' ' + text;
      }
      // Граница операций: одна тревога на «конец + начало».
      if (kind === 'op_boundary') {
        const intros = ['Эй, чумба, операция сменилась!', 'Найт-Сити не ждёт!', 'Сигнал системы!'];
        return intros[Math.floor(Math.random() * intros.length)] + ' ' + text;
      }
      return text;
    } else {
      if (kind === 'break_start_text') return 'Внимание. Начался перерыв. Операция на паузе.';
      if (kind === 'break_end_text')   return 'Перерыв окончен. Продолжаем работу.';
      return text;
    }
  },

  // ---------- ЗВУК И ВИБРАЦИЯ ----------
  playBeep: function () {
    try {
      this.initAudio();
      if (!this.audioCtx) return;
      const now = this.audioCtx.currentTime;
      const freqs = [880, 1174, 880, 1318];
      freqs.forEach((f, i) => {
        const osc = this.audioCtx.createOscillator();
        const gain = this.audioCtx.createGain();
        osc.type = 'sawtooth';
        osc.frequency.setValueAtTime(f, now + i * 0.14);
        gain.gain.setValueAtTime(0.28, now + i * 0.14);
        gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.14 + 0.13);
        osc.connect(gain);
        gain.connect(this.audioCtx.destination);
        osc.start(now + i * 0.14);
        osc.stop(now + i * 0.14 + 0.13);
      });
    } catch (e) {}
  },

  vibrate: function () {
    try { if (navigator.vibrate) navigator.vibrate([400, 150, 400, 150, 600]); } catch (e) {}
  },

  // ---------- ВРЕМЯ ЗВОНКА: ОКРУГЛЕНИЕ И РАННИЙ СТАРТ ----------

  /**
   * Время звонка для события, закончившегося в endMs.
   *
   * Два независимых механизма (ТЗ п.6.2 и 6.3):
   *   1) округление: 'down' — к началу минуты (12:34:45 → 12:34:00),
   *      'up' — к концу минуты;
   *   2) ранний старт: отнимаем N секунд ОТ ОКРУГЛЁННОГО времени.
   *
   * Включаются по отдельности и вместе:
   *   только округление → 12:34:00
   *   только ранний     → 12:34:15 (за 30 с до 12:34:45)
   *   вместе           → 12:34:00 − 15 с = 12:33:45
   */
  alarmTimeFor: function (endMs) {
    let t = endMs;
    const mode = App.State.settings.roundingMode || 'off';
    if (mode === 'down') {
      t = Math.floor(t / 60000) * 60000;
    } else if (mode === 'up') {
      t = Math.ceil(t / 60000) * 60000;
    }
    const sec = parseInt(App.State.settings.earlyAlertSec, 10) || 0;
    if (sec > 0) t -= sec * 1000;
    return t;
  },

  /** То же, но без «в прошлое»: если округление увело время за момент
   *  начала события — звоним сразу, иначе будильник был бы пропущен. */
  alarmTimeForSafe: function (endMs, nowMs) {
    let t = this.alarmTimeFor(endMs);
    const now = nowMs || Date.now();
    if (t < now && endMs > now) t = now + 1000;
    return t;
  },

  // ---------- ПОСТРОЕНИЕ ТРЕВОГ ----------
  // Единый источник правды: и экран тревоги, и системное уведомление
  // строятся из одних и тех же объектов, поэтому тексты не разъезжаются.
  //
  // id тревоги: 11 + индексСобытия*10 + номерТревогиВСобытии.
  // Старт смены имеет id 1 — не пересекается с событиями (11, 12, 21, ...).
  // id нужен, чтобы уведомление и внутренний таймер не дублировали друг друга.
  buildAlerts: function (ev, idx, events) {
    const all = events || (App.Shift.events || []);
    const next = all[idx + 1] || null;
    const prev = all[idx - 1] || null;
    const isPartial = String(ev.label || '').indexOf('(часть') !== -1;
    const out = [];

    const push = function (k, title, text, kind, mode, delayMs) {
      out.push({
        id: 11 + idx * 10 + k,
        // Время звонка — с учётом округления и раннего старта.
        // delayMs — дополнительная задержка (настройка задержки сигнала);
        // она прибавляется ПОСЛЕ округления, чтобы округление не ломалось.
        atMs: App.Alerts.alarmTimeForSafe(ev.endMs) + (delayMs || 0),
        title: title,
        text: text,
        // Фраза для озвучки (стиль Edgerunners / деловой) — её произносит
        // нативная часть, чтобы голос был слышен в беззвучном режиме.
        // В режиме «Только сигнал + вибрация» фраза пустая — голос не произносится.
        voice: (App.State.settings.voiceMode === 'signal')
          ? ''
          : App.Alerts.buildPhrase(text, kind),
        kind: kind,
        mode: mode,
        eventIdx: idx,
        chainIdx: ev.chainIdx,
        // Как показывать уведомление тревоги: постоянное (не смахивается) или
        // обычное (нужно, чтобы браслет/часы его получали). И что делает
        // смахивание: только убрать уведомление или погасить тревогу.
        persistent: App.State.settings.alarmNotifMode !== 'dismissible',
        swipeAck: App.State.settings.alarmSwipeAction === 'ack'
      });
    };

    // --- Конец операции ---
    if (ev.type === 'op') {
      if (isPartial) {
        // Операция разорвана перерывом — «операция закончилась» НЕ говорим,
        // только оповещаем о начале перерыва
        if (next && next.type === 'break_start') {
          push(0, 'ПЕРЕРЫВ // ПАУЗА', 'НАЧАЛСЯ ПЕРЕРЫВ. Поставить на ПАУЗУ', 'break_start_text', 'break');
        }
        return out;
      }

      // Следующая операция? Тогда операция закончилась И следующая начинается.
      const nextIsOp = next && next.type === 'op'
        && String(next.label || '').indexOf('(часть') === -1;

      if (!nextIsOp) {
        // Последняя операция (дальше перерыв или конец смены)
        push(0, 'ВНИМАНИЕ // ОПЕРАЦИЯ', ev.label + ' ЗАКОНЧИЛАСЬ', 'op_finish', 'op');
        return out;
      }

      // Граница БЛОКОВ? (следующая операция — из другого блока цепочки).
      // На такой границе можно дать оператору фору: «начало следующего блока»
      // приходит с задержкой, а «операция закончилась» — вовремя.
      const isBlockBorder = next.chainIdx !== ev.chainIdx;
      const delaySec = isBlockBorder
        ? (Number(App.State.settings.blockDelaySec) || 0)
        : 0;

      if (delaySec > 0) {
        // Два сигнала: факт — вовремя, «начать следующий блок» — с задержкой
        push(0, 'ВНИМАНИЕ // ОПЕРАЦИЯ', ev.label + ' ЗАКОНЧИЛАСЬ', 'op_finish', 'op');
        push(1, 'ВНИМАНИЕ // НАЧАЛО',
          'НУЖНО НАЧАТЬ: ' + App.Alerts.cleanLabel(next.label), 'op_start', 'op',
          delaySec * 1000);
      } else {
        // Одна тревога на обе части (по умолчанию).
        // Раньше здесь были два отдельных оповещения с ОДНИМ временем
        // срабатывания: они приходили за ~70 мс друг за другом, вторая фраза
        // обрывала первую (TextToSpeech QUEUE_FLUSH), а нативное окно
        // (singleTask) показывало вторую тревогу, а веб-оверлей — первую.
        // Из-за этого подтверждения не совпадали и оставались «мёртвые»
        // оповещения в приложении.
        push(0, 'ВНИМАНИЕ // ОПЕРАЦИЯ',
          ev.label + ' ЗАКОНЧИЛАСЬ. НУЖНО НАЧАТЬ: ' + App.Alerts.cleanLabel(next.label),
          'op_boundary', 'op');
      }
      return out;
    }

    // --- Начало перерыва ---
    if (ev.type === 'break_start') {
      // Если перед этим была частичная операция — уже оповещено
      const prevIsPartial = prev && prev.type === 'op' && String(prev.label || '').indexOf('(часть') !== -1;
      if (prevIsPartial) return out;
      push(0, 'ПЕРЕРЫВ // ПАУЗА', 'НАЧАЛСЯ ПЕРЕРЫВ. Поставить на ПАУЗУ', 'break_start_text', 'break');
      return out;
    }

    // --- Конец перерыва ---
    if (ev.type === 'break_end') {
      const frozenOp = (next && next.type === 'op') ? this.cleanLabel(next.label) : '';
      // Задержка оповещения «начать операцию после паузы»: перерыв закончился
      // — сообщаем сразу, а «снять с паузы» — с задержкой (настройка).
      const delaySec = Number(App.State.settings.resumeDelaySec) || 0;
      if (delaySec > 0 && frozenOp) {
        push(0, 'ПЕРЕРЫВ ОКОНЧЕН', 'ПЕРЕРЫВ ЗАКОНЧИЛСЯ', 'break_end_text', 'break');
        push(1, 'ВНИМАНИЕ // ОПЕРАЦИЯ', 'Снять с ПАУЗЫ: ' + frozenOp, 'op_start', 'op',
          delaySec * 1000);
      } else {
        push(0, 'ПЕРЕРЫВ ОКОНЧЕН', 'ПЕРЕРЫВ ЗАКОНЧИЛСЯ. Снять с ПАУЗЫ: ' + frozenOp, 'break_end_text', 'break');
      }
      return out;
    }

    return out;
  },

  // Убрать служебную приписку «(часть 2)» из названия операции
  cleanLabel: function (label) {
    return String(label || '').replace(/\s*\(часть\s*\d+\)\s*$/, '').trim();
  },

  // Полный список тревог смены — для планирования системных будильников.
  buildShiftAlerts: function (events, startMs) {
    const list = events || [];
    const out = [];

    // Старт смены
    let firstOp = null;
    for (let i = 0; i < list.length; i++) {
      if (list[i].type === 'op') { firstOp = list[i]; break; }
    }
    if (startMs && firstOp) {
      out.push({
        id: 1,
        // Старт смены — тоже с округлением и ранним стартом
        atMs: this.alarmTimeForSafe(startMs),
        // Старт «сейчас» (или пару минут назад) — оповещение нужно мгновенно,
        // поэтому допускаем небольшую «опоздалость».
        allowLateMs: 5 * 60 * 1000,
        title: 'СМЕНА // СТАРТ',
        text: 'СМЕНА НАЧАЛАСЬ. НУЖНО НАЧАТЬ: ' + this.cleanLabel(firstOp.label),
        voice: (App.State.settings.voiceMode === 'signal')
          ? ''
          : this.buildPhrase('СМЕНА НАЧАЛАСЬ. НУЖНО НАЧАТЬ: ' + this.cleanLabel(firstOp.label), 'op_start'),
        kind: 'op_start',
        mode: 'op',
        eventIdx: -1,
        chainIdx: firstOp.chainIdx,
        persistent: App.State.settings.alarmNotifMode !== 'dismissible',
        swipeAck: App.State.settings.alarmSwipeAction === 'ack'
      });
    }

    for (let i = 0; i < list.length; i++) {
      const a = this.buildAlerts(list[i], i, list);
      for (let k = 0; k < a.length; k++) out.push(a[k]);
    }
    return out;
  },

  // ---------- ОЧЕРЕДЬ СОБЫТИЙ ----------
  // ev — событие из scheduler, idx — его индекс в App.Shift.events
  fireAlarm: function (ev, idx) {
    const alerts = this.buildAlerts(ev, idx, App.Shift.events);
    for (let i = 0; i < alerts.length; i++) this.enqueue(alerts[i]);
  },

  // Резервный путь: системное уведомление могло не дойти (запрет уведомлений,
  // сбой плагина) — тогда показываем тревогу сами, но не раньше чем через 4 с,
  // чтобы успеть прийти уведомлению.
  //
  // Звук здесь НЕ запускается: будильник уже сработал, нативная часть уже
  // произнесла фразу и включила зуммер. Раньше в этом пути флаг spokenNatively
  // не стоял, и веб-часть поднимала СВОЙ писк поверх нативного — два звука
  // одновременно. А её цикл (каждые 3.5 с) гасился только через acknowledge(),
  // до которого при снятии нативного окна могло не дойти.
  armFallback: function (ev, idx, nowMs) {
    const self = this;
    const alerts = this.buildAlerts(ev, idx, App.Shift.events);
    if (!alerts.length) return;
    const t = setTimeout(function () {
      self._fallbackTimers = (self._fallbackTimers || []).filter(function (x) {
        return x.timer !== t;
      });
      for (let i = 0; i < alerts.length; i++) {
        const a = alerts[i];
        if (self.handled[a.id]) continue;
        self.handled[a.id] = true;
        a.spokenNatively = true;
        self.enqueue(a);
      }
    }, 4000);
    // Запоминаем таймер и какие тревоги он показывает: если тревогу сняли
    // до того, как он сработал, показывать её позже уже не надо.
    if (!this._fallbackTimers) this._fallbackTimers = [];
    this._fallbackTimers.push({
      timer: t,
      ids: alerts.map(function (a) { return a.id; })
    });
  },

  /**
   * Отменить отложенные резервные показы тревоги — по подтверждённой тревоге.
   * Остальные не трогаем: у них свои тревоги, они ещё не сняты.
   */
  cancelFallbacks: function (alertId) {
    if (!this._fallbackTimers || !this._fallbackTimers.length) return;
    const rest = [];
    for (let i = 0; i < this._fallbackTimers.length; i++) {
      const f = this._fallbackTimers[i];
      if (alertId !== undefined && alertId !== -1 && f.ids.indexOf(alertId) >= 0) {
        clearTimeout(f.timer);
      } else {
        rest.push(f);
      }
    }
    this._fallbackTimers = rest;
  },

  // Системное уведомление доставлено — это сигнал тревоги.
  // Приходит либо от LocalNotifications (payload.extra.alertId + body),
  // либо от нативного плагина (id + text).
  onNativeAlarm: function (data) {
    if (!data) return;
    const extra = data.extra || {};
    const id = (extra.alertId !== undefined && extra.alertId !== null) ? extra.alertId : data.id;
    if (id === undefined || id === null) return;
    if (this.handled[id]) return;              // уже показали или уже подтвердили
    this.handled[id] = true;
    const text = (data.body !== undefined && data.body !== null) ? data.body : (data.text || '');
    this.enqueue({
      id: id,
      title: data.title || 'ВНИМАНИЕ',
      text: text,
      kind: extra.kind || data.kind,
      mode: extra.mode || data.mode,
      eventIdx: (extra.eventIdx !== undefined ? extra.eventIdx : data.eventIdx),
      // Время срабатывания: по нему тревога опознаётся как конкретный
      // экземпляр (id повторяется от смены к смене). Нужно для подтверждения.
      atMs: (data.atMs !== undefined && data.atMs !== null) ? data.atMs
        : ((extra.atMs !== undefined && extra.atMs !== null) ? extra.atMs : -1),
      // Голос и зуммер в этом случае уже произвела нативная часть
      spokenNatively: true
    });
  },

  // Нажата кнопка «ПРИНЯТО / ДАЛЕЕ» на уведомлении (экран блокировки или шторка)
  // либо свайп в нативном окне тревоги.
  onNativeAction: function (data) {
    if (!data) return;
    const extra = data.extra || {};
    const id = (extra.alertId !== undefined && extra.alertId !== null) ? extra.alertId : data.id;
    if (id !== undefined && id !== null) this.handled[id] = true;

    // Тревогу сняли извне (шторка, Bluetooth-пульт) — отложенный резервный
    // показ этой тревоги отменяем.
    if (id !== undefined && id !== null) this.cancelFallbacks(id);

    // Нативная часть уже погасила зуммер и голос — значит, тревога
    // подтверждена, и веб-оверлей надо закрыть в любом случае.
    //
    // Раньше здесь сверялось currentAlert.id === id, и из-за этого тревога
    // «залипала»: нативное окно показывает ПОСЛЕДНЮЮ тревогу пары
    // (Activity singleTask, onNewIntent заменяет содержимое), а веб-оверлей —
    // ПЕРВУЮ (события alarmFired идут по порядку). Id не совпадали, и
    // acknowledge() не вызывался: оверлей висел, а его звуковой цикл
    // продолжал пищать каждые 3.5 с.
    this.acknowledge();
  },

  enqueue: function (alert) {
    this.queue.push(alert);
    if (!this.isShowing) this.showNext();
  },

  showNext: function () {
    if (!this.queue.length) {
      this.isShowing = false;
      this.currentAlert = null;
      return;
    }
    this.isShowing = true;
    const a = this.queue.shift();
    this.currentAlert = a;
    this.showOverlay(a);
  },

  showOverlay: function (a) {
    const ov = document.getElementById('alarmOverlay');
    if (!ov) return;
    const badge = document.getElementById('alarmBadge');
    const title = document.getElementById('alarmTitle');
    const sub   = document.getElementById('alarmSub');

    title.textContent = a.text;
    sub.textContent   = 'Нажмите ПРИНЯТО для продолжения';

    if (a.mode === 'break') {
      ov.classList.add('break-mode');
      badge.textContent = a.title || 'ПЕРЕРЫВ';
    } else {
      ov.classList.remove('break-mode');
      badge.textContent = a.title || 'ВНИМАНИЕ // ОПЕРАЦИЯ';
    }
    ov.style.display = 'flex';

    // Голос и зуммер: в нативном режиме их уже произвела нативная часть
    // (голос с USAGE_ALARM + зуммер после окончания фразы — по ТЗ п.5.3).
    // Здесь звук нужен только для резервного пути (LocalNotifications).
    if (!a.spokenNatively) {
      this.speak(this.buildPhrase(a.text, a.kind));
      this.playBeep();
      this.vibrate();
      if (this.alarmLoopTimer) clearInterval(this.alarmLoopTimer);
      this.alarmLoopTimer = setInterval(() => {
        this.playBeep();
        this.vibrate();
      }, 3500);
    }
  },

  /**
   * Подтверждение тревоги.
   *
   * Снимает ВСЁ, что уже сработало: подтверждённую тревогу и все остальные,
   * что накопились в очереди (пока приложение было убито или лежало в фоне).
   * Они уже неактуальны — прокликивать их по одной было мучением (10–15 раз).
   */
  acknowledge: function () {
    // Метка для замера: разница с нативной («Notifying listeners for event
    // alarmAction») покажет задержку от подтверждения до закрытия оверлея.
    const ackId = this.currentAlert ? this.currentAlert.id : -1;
    console.log('[Alerts] acknowledge id=' + ackId + ' at ' + Date.now());
    // Тревога снята — отложенный резервный показ отменяем, иначе оверлей
    // покажет её ещё раз через 4 с и покажется, что снятие «зависло».
    this.cancelFallbacks(ackId);
    if (this.alarmLoopTimer) {
      clearInterval(this.alarmLoopTimer);
      this.alarmLoopTimer = null;
    }
    const ov = document.getElementById('alarmOverlay');
    if (ov) ov.style.display = 'none';
    try {
      if (window.speechSynthesis) window.speechSynthesis.cancel();
      if (navigator.vibrate) navigator.vibrate(0);
    } catch (e) {}
    if (App.Native && (App.Native.available || App.Native.alarmAvailable)) {
      App.Native.stopSpeak();
      // Гасим нативный зуммер (USAGE_ALARM) и вибрацию.
      // Нативная часть заодно чистит свою очередь сработавших тревог —
      // иначе опрос (каждые 4 с) вернёт их обратно в оверлей.
      App.Native.ackAlarm(this.currentAlert ? this.currentAlert.id : -1,
        this.currentAlert ? this.currentAlert.atMs : -1);
      // Убираем подтверждённое уведомление из шторки
      if (App.Native.available && this.currentAlert && this.currentAlert.id !== undefined) {
        App.Native.cancelById(this.currentAlert.id);
      }
    }
    this.currentAlert = null;
    this.isShowing = false;
    // Всё, что уже сработало, снято разом (см. выше). Тревоги, которые
    // сработают ПОЗЖЕ, придут обычным путём (alarmFired → onNativeAlarm).
    this.queue = [];
  },

  /**
   * Новая смена — новые тревоги (id у них те же номера, но смена другая).
   * Без сброса памяти о показанных тревогах тревоги новой смены считались бы
   * «уже показанными» и не появились бы в оверлее.
   */
  resetQueue: function () {
    if (this.alarmLoopTimer) {
      clearInterval(this.alarmLoopTimer);
      this.alarmLoopTimer = null;
    }
    this.queue = [];
    this.currentAlert = null;
    this.isShowing = false;
    this.handled = {};
    const ov = document.getElementById('alarmOverlay');
    if (ov) ov.style.display = 'none';
  },

  // ---------- ОБРАБОТЧИКИ КЛИКОВ ----------
  handleClick: function (e) {
    const t = e.target;
    if (!t) return;

    if (t.id === 'btnAckAlarm') {
      this.acknowledge();
      return;
    }
    if (t.id === 'btnTestVoice') {
      this.initAudio();
      this.speak(this.buildPhrase('СААТ четыре, Операция один', 'op'));
      return;
    }
    if (t.id === 'btnTestAlarm') {
      this.initAudio();
      this.enqueue({
        title: 'ТЕСТ // ОПЕРАЦИЯ',
        text:  'ТЕСТ: Операция 1 ЗАКОНЧИЛАСЬ',
        kind:  'op_finish',
        mode:  'op'
      });
      return;
    }
  }
};