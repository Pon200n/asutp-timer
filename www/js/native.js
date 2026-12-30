window.App = window.App || {};

/**
 * Нативный слой Capacitor: системные будильники, голос, фоновая служба.
 *
 * Здесь живёт всё, что обязано работать при погашенном экране и при убитом
 * процессе. Логика расписания остаётся в JS (scheduler.js), но «звонок»
 * делает операционная система: AlarmManager будит телефон в нужную секунду.
 *
 * Три источника пробуждения (по убыванию надёжности):
 *   1. AsutpAlarm — свой плагин внутри приложения: точные будильники
 *      AlarmManager, полноэкранное уведомление (приложение открывается поверх
 *      блокировки), нативный зуммер USAGE_ALARM в обход тишины;
 *   2. LocalNotifications — резервный путь: обычное уведомление с кнопкой
 *      «ПРИНЯТО / ДАЛЕЕ»;
 *   3. ForegroundService — держит процесс живым во время смены и показывает
 *      Live-Bar в шторке.
 *
 * В браузере всё деградирует в no-op: веб-прототип работает как раньше.
 */
App.Native = {

  available: false,        // есть LocalNotifications
  alarmAvailable: false,   // есть нативный плагин будильников
  cap: null,
  ln: null,                // @capacitor/local-notifications
  tts: null,               // @capacitor-community/text-to-speech
  alarm: null,             // AsutpAlarm (внутри приложения)
  bt: null,                // AsutpBt — Bluetooth-пульт (внутри приложения)
  btAvailable: false,
  fgs: null,               // @capawesome-team/capacitor-android-foreground-service
  permission: null,
  exactAlarm: null,
  _pollTimer: null,

  // Идентификатор канала: v1 — потому что звук канала после создания
  // сменить нельзя, при смене звука нужен новый id (v2, v3, ...).
  CHANNEL_ID: 'asutp_alarms_v1',
  ACTION_ID: 'ack',
  ACTION_TITLE: 'ПРИНЯТО / ДАЛЕЕ',
  SMALL_ICON: 'ic_stat_asutp',
  SOUND: 'asutp_alarm',

  FGS_ID: 4242,
  FGS_CHANNEL: 'asutp_service',

  init: function () {
    // Каждый шаг изолирован: сбой плагина не должен ронять интерфейс.
    const step = function (name, fn) {
      try { fn(); } catch (e) { console.error('[Native] ' + name + ' failed:', e); }
    };

    this.cap = window.Capacitor || null;
    if (!this.cap || !this.cap.isNativePlatform || !this.cap.isNativePlatform()) return;

    const P = this.cap.Plugins || {};
    this.ln = P.LocalNotifications || null;
    this.tts = P.TextToSpeech || null;

    // Плагины, зарегистрированные нативно (список приходит из моста)
    const headers = this.cap.PluginHeaders || [];
    const has = function (name) {
      return headers.some(function (h) { return h && h.name === name; });
    };

    if (this.ln) {
      this.available = true;
      step('createChannel', function () { App.Native.createAlarmChannel(); });
      step('registerActionType', function () { App.Native.registerActionType(); });
      step('listen', function () { App.Native.listen(); });
      step('requestPermission', function () { App.Native.requestPermission(); });
      step('checkExactAlarms', function () { App.Native.checkExactAlarms(); });
    } else {
      console.warn('[Native] LocalNotifications недоступен');
    }

    step('asutpAlarm', function () {
      if (this.cap.registerPlugin && has('AsutpAlarm')) {
        this.alarm = this.cap.registerPlugin('AsutpAlarm');
        this.alarmAvailable = true;
        this.listenNativeAlarm();
        // Тревога могла сработать, пока приложение было убито: забираем её сразу,
        // не дожидаясь очередного опроса
        this.pollPendingAlarm();
        this.startPendingPoll();
      }
    }.bind(this));

    // Bluetooth-пульт (Arduino + HM-10): кнопка «снять тревогу».
    step('asutpBt', function () {
      if (this.cap.registerPlugin && has('AsutpBt')) {
        this.bt = this.cap.registerPlugin('AsutpBt');
        this.btAvailable = true;
      }
    }.bind(this));

    // Сведения о сборке: настройки инициализируются ДО native.init(),
    // поэтому строку с номером сборки заполняем здесь, когда плагин готов.
    step('buildInfo', function () {
      if (App.Settings && App.Settings.renderBuildInfo) App.Settings.renderBuildInfo();
    });

    // Список фонов экрана тревоги — тоже только после готовности плагина.
    step('alarmBackgrounds', function () {
      if (App.Settings && App.Settings.renderAlarmBackgrounds) {
        App.Settings.renderAlarmBackgrounds();
      }
    });

    step('foregroundService', function () {
      // Плагины из www/vendor уже зарегистрированы их скриптами — второй раз
      // registerPlugin ругается в консоль. Берём готовый прокси.
      if (this.cap.Plugins.ForegroundService) {
        this.fgs = this.cap.Plugins.ForegroundService;
      } else if (this.cap.registerPlugin && has('ForegroundService')) {
        this.fgs = this.cap.registerPlugin('ForegroundService');
      }
    }.bind(this));
  },

  // ---------- КАНАЛ УВЕДОМЛЕНИЙ (резервный путь) ----------

  createAlarmChannel: function () {
    return this.ln.createChannel({
      id: this.CHANNEL_ID,
      name: 'Тревоги АСУТП',
      description: 'Оповещения о начале и окончании операций смены',
      importance: 5,     // IMPORTANCE_MAX — всплывает поверх экрана блокировки
      visibility: 1,     // PUBLIC — текст виден на экране блокировки
      lights: false,
      vibration: true,
      sound: this.SOUND  // res/raw/asutp_alarm.wav — тот же звук, что в браузере
    }).catch(function (e) { console.warn('[Native] createChannel:', e); });
  },

  registerActionType: function () {
    return this.ln.registerActionTypes({
      types: [{
        id: this.ACTION_ID,
        actions: [{ id: this.ACTION_ID, title: this.ACTION_TITLE }]
      }]
    }).catch(function (e) { console.warn('[Native] registerActionTypes:', e); });
  },

  listen: function () {
    // Уведомление доставлено ОС — это и есть сигнал тревоги.
    this.ln.addListener('localNotificationReceived', function (notification) {
      if (App.Alerts) App.Alerts.onNativeAlarm(notification);
    });
    // Нажата кнопка действия на уведомлении (экран блокировки / шторка).
    this.ln.addListener('localNotificationActionPerformed', function (action) {
      const notification = (action && action.notification) || {};
      if (App.Alerts) App.Alerts.onNativeAction(notification);
    });
  },

  requestPermission: function () {
    return this.ln.requestPermissions().then(function (res) {
      App.Native.permission = (res && res.display) || 'unknown';
      if (App.Native.permission !== 'granted') {
        console.warn('[Native] уведомления запрещены — системных будильников не будет');
        if (App.UI) App.UI.setHudStatus('НЕТ РАЗРЕШЕНИЯ НА УВЕДОМЛЕНИЯ', 'var(--red)');
        if (App.Toast) App.Toast.show('Нет разрешения на уведомления — будильники не сработают');
      } else if (App.Shift) {
        App.Shift.rescheduleAlerts();
      }
      return res;
    }).catch(function () {});
  },

  // ---------- ТОЧНЫЕ БУДИЛЬНИКИ (Android 12+) ----------

  // Сведения о сборке: номер прогона CI, короткий sha, время сборки и
  // версия из манифеста. Показываются в настройках.
  buildInfo: function () {
    if (!this.alarmAvailable) return Promise.resolve(null);
    return this.alarm.getBuildInfo().catch(function () { return null; });
  },

  // ---------- ТЕСТОВЫЕ УВЕДОМЛЕНИЯ (проверка доставки на браслет/часы) ----------

  /** Показать тестовое уведомление: 1..5, у каждого свой заголовок и свой id. */
  testNotification: function (variant) {
    if (!this.alarmAvailable) return Promise.resolve(null);
    return this.alarm.postTestNotification({ variant: variant })
      .catch(function () { return null; });
  },

  /** Убрать тестовые уведомления. */
  clearTestNotifications: function () {
    if (!this.alarmAvailable) return Promise.resolve(null);
    return this.alarm.clearTestNotifications().catch(function () { return null; });
  },

  /** Открыть нативный экран тревоги (для правки его вида). */
  showTestAlarmWindow: function () {
    if (!this.alarmAvailable) return Promise.resolve(null);
    return this.alarm.showTestAlarmWindow().catch(function () { return null; });
  },

  // ---------- ФОН ЭКРАНА ТРЕВОГИ ----------

  /**
   * Выбрать картинку фона из памяти телефона (галерея, «Загрузки»).
   * Картинка копируется внутрь приложения — в репозиторий и в сборку
   * она не попадает.
   */
  pickAlarmBackground: function () {
    if (!this.alarmAvailable) return Promise.resolve(null);
    return this.alarm.pickAlarmBackground()
      .then(function (res) { return res || { ok: false }; })
      .catch(function () { return { ok: false }; });
  },

  /** Скачать картинку фона по ссылке (если на телефоне её нет). */
  addAlarmBackgroundUrl: function (url, name) {
    if (!this.alarmAvailable) return Promise.resolve(null);
    return this.alarm.addAlarmBackgroundUrl({ url: url, name: name || '' })
      .then(function (res) { return res || { ok: false }; })
      .catch(function () { return { ok: false }; });
  },

  /** Список сохранённых фонов: [{id, name, active}]. */
  listAlarmBackgrounds: function () {
    if (!this.alarmAvailable) return Promise.resolve([]);
    return this.alarm.listAlarmBackgrounds()
      .then(function (res) { return (res && res.items) || []; })
      .catch(function () { return []; });
  },

  /** Сделать фон активным. */
  setAlarmBackground: function (id) {
    if (!this.alarmAvailable) return Promise.resolve(null);
    return this.alarm.setAlarmBackground({ id: id }).catch(function () { return null; });
  },

  /** Удалить фон из списка. */
  deleteAlarmBackground: function (id) {
    if (!this.alarmAvailable) return Promise.resolve(null);
    return this.alarm.deleteAlarmBackground({ id: id }).catch(function () { return null; });
  },

  /**
   * Состояние показа тревоги поверх блокировки.
   * high=false — важность уведомлений понижена, окно не поднимется над замком.
   */
  alarmLockScreenState: function () {
    if (!this.alarmAvailable) return Promise.resolve(null);
    return this.alarm.alarmLockScreenState().catch(function () { return null; });
  },

  /** Открыть настройки уведомлений приложения (важность, звук, баннеры). */
  openNotificationSettings: function () {
    if (!this.alarmAvailable) return Promise.resolve(null);
    return this.alarm.openNotificationSettings().catch(function () { return null; });
  },

  checkExactAlarms: function () {
    if (!this.ln || !this.ln.checkExactNotificationSetting) return Promise.resolve(null);
    return this.ln.checkExactNotificationSetting().then(function (res) {
      const state = (res && res.exact_alarm) || 'unknown';
      App.Native.exactAlarm = state;
      if (state !== 'granted') {
        console.warn('[Native] точные будильники не разрешены (' + state + ')');
        if (App.Toast) App.Toast.show('Разрешите точные будильники в настройках Android');
      }
      return state;
    }).catch(function () {});
  },

  openExactAlarmSettings: function () {
    if (!this.ln || !this.ln.changeExactNotificationSetting) return Promise.resolve();
    return this.ln.changeExactNotificationSetting().catch(function () {});
  },

  // ---------- ПЛАНИРОВАНИЕ БУДИЛЬНИКОВ ----------

  /**
   * Планирует системные будильники по списку тревог.
   * alert = { id, atMs, title, text, kind, mode, eventIdx, chainIdx }
   */
  scheduleAlerts: function (alerts) {
    if (!alerts || !alerts.length) return Promise.resolve(0);

    // Основной путь — нативный плагин: полноэкранное уведомление + USAGE_ALARM
    if (this.alarmAvailable) {
      const list = [];
      for (let i = 0; i < alerts.length; i++) {
        const a = alerts[i];
        list.push({
          id: a.id,
          atMs: a.atMs,
          title: a.title,
          text: a.text,
          kind: a.kind,
          mode: a.mode,
          voice: a.voice,
          eventIdx: (a.eventIdx === undefined ? -1 : a.eventIdx),
          chainIdx: a.chainIdx,
          // Режим уведомления тревоги: постоянное (не смахивается) или
          // обычное (нужно браслету/часам). И гасит ли смахивание тревогу.
          // Без этих полей нативная часть ставит setOngoing(true) по умолчанию.
          persistent: (a.persistent === undefined ? true : a.persistent),
          swipeAck: (a.swipeAck === undefined ? false : a.swipeAck)
        });
      }
      return this.alarm.scheduleAlerts({ alerts: list })
        .then(function (res) { return (res && res.scheduled) || 0; })
        .catch(function (e) { console.warn('[Native] scheduleAlerts:', e); return 0; });
    }

    return this.scheduleNotifications(alerts);
  },

  // Резервный путь: обычные уведомления через LocalNotifications
  scheduleNotifications: function (alerts) {
    if (!this.ln || !alerts || !alerts.length) return Promise.resolve(0);
    const now = Date.now();
    const list = [];

    for (let i = 0; i < alerts.length; i++) {
      const a = alerts[i];
      if (!a || !a.atMs) continue;
      // Прошедшие события не планируем — иначе утром прилетит завал.
      // allowLateMs — исключение (старт смены «сейчас»: сработает мгновенно).
      if (a.atMs < now - (a.allowLateMs || 0)) continue;
      list.push({
        id: 900000 + a.id,
        title: a.title,
        body: a.text,
        channelId: this.CHANNEL_ID,
        schedule: { at: new Date(a.atMs), allowWhileIdle: true },
        actionTypeId: this.ACTION_ID,
        smallIcon: this.SMALL_ICON,
        extra: {
          alertId: a.id,
          kind: a.kind,
          mode: a.mode,
          eventIdx: (a.eventIdx === undefined ? -1 : a.eventIdx),
          chainIdx: (a.chainIdx === undefined ? -1 : a.chainIdx),
          persistent: (a.persistent === undefined ? true : a.persistent),
          swipeAck: (a.swipeAck === undefined ? false : a.swipeAck)
        }
      });
    }

    if (!list.length) return Promise.resolve(0);
    return this.ln.schedule({ notifications: list })
      .then(function () { return list.length; })
      .catch(function (e) { console.warn('[Native] schedule:', e); return 0; });
  },

  cancelAlerts: function () {
    const jobs = [];
    if (this.alarmAvailable) jobs.push(this.alarm.cancelAlerts().catch(function () {}));
    if (this.ln) jobs.push(this.ln.cancelAll().catch(function () {}));
    return Promise.all(jobs);
  },

  cancelById: function (alertId) {
    if (!this.ln) return Promise.resolve();
    return this.ln.cancel({ notifications: [{ id: 900000 + alertId }] })
      .catch(function () {});
  },

  // ---------- НАПЛЯВНЫЕ СОБЫТИЯ ОТ НАВИВНОГО ПЛАГИНА ----------

  listenNativeAlarm: function () {
    // Порядок подписки ВАЖЕН: подтверждение подписываем ПЕРВЫМ.
    // События, пришедшие, пока JS ещё не подписан, Capacitor сохраняет и
    // отдаёт при подписке — в порядке подписки. Если первым придёт
    // «alarmFired», уже подтверждённая тревога успеет показаться в оверлее
    // (и тут же исчезнет).
    this.alarm.addListener('alarmAction', function (data) {
      if (App.Alerts) App.Alerts.onNativeAction(data);
    });
    this.alarm.addListener('alarmFired', function (data) {
      if (App.Alerts) App.Alerts.onNativeAlarm(data);
    });
  },

  // Событие могло сработать, пока приложение было убито — подхватываем его
  startPendingPoll: function () {
    if (!this.alarmAvailable || this._pollTimer) return;
    const self = this;
    this._pollTimer = setInterval(function () { self.pollPendingAlarm(); }, 4000);
  },

  pollPendingAlarm: function () {
    if (!this.alarmAvailable) return;
    this.alarm.getPendingAlarm().then(function (res) {
      const list = (res && res.alerts) || [];
      // Очередь оповещений: показываем строго по порядку
      for (let i = 0; i < list.length; i++) {
        if (App.Alerts) App.Alerts.onNativeAlarm(list[i]);
      }
    }).catch(function () {});
  },

  // Подтверждение: гасим нативный зуммер и вибрацию.
  // alertId — id подтверждённой тревоги: нативная часть чистит свою очередь
  // сработавших тревог (KEY_PENDING), иначе опрос вернёт их в оверлей.
  // atMs — время срабатывания: id повторяется от смены к смене, а пара
  // (id + atMs) однозначно определяет экземпляр тревоги.
  ackAlarm: function (alertId, atMs) {
    if (!this.alarmAvailable) return Promise.resolve();
    const id = (alertId === undefined || alertId === null) ? -1 : Number(alertId);
    const t = (atMs === undefined || atMs === null) ? -1 : Number(atMs);
    return this.alarm.ackAlarm({
      id: isNaN(id) ? -1 : id,
      atMs: isNaN(t) ? -1 : t
    }).catch(function () {});
  },

  /**
   * Операции смены для Live-Bar: [{label, startMs, endMs}].
   * Нативная часть по ним сама выбирает текущую операцию и двигает шкалу,
   * когда приложение в фоне (там JS-тикер заморожен MIUI).
   */
  setLiveBarOps: function (ops) {
    if (!this.alarmAvailable) return Promise.resolve(null);
    return this.alarm.setLiveBarOps({ ops: ops || [] })
      .catch(function (e) { console.warn('[Native] setLiveBarOps:', e); return null; });
  },

  // ---------- BLUETOOTH-ПУЛЬТ ----------
  // Пульт (Arduino + HM-10) — кнопка «снять тревогу». Связь держит
  // нативный foreground-сервис, настройки (MAC, включён ли) — в нём же.

  /** Настройки и состояние связи: { mac, enabled, connected, error }. */
  btConfig: function () {
    if (!this.btAvailable) return Promise.resolve(null);
    return this.bt.config().catch(function () { return null; });
  },

  /** Сохранить настройки пульта: MAC-адрес и «включён ли». */
  btSetConfig: function (mac, enabled) {
    if (!this.btAvailable) return Promise.resolve(null);
    return this.bt.setConfig({ mac: mac || '', enabled: !!enabled })
      .catch(function () { return null; });
  },

  /** Разрешение на Bluetooth. На Android 12+ спрашивает пользователя. */
  btRequestPermission: function () {
    if (!this.btAvailable) return Promise.resolve({ granted: false });
    return this.bt.requestPermission().catch(function () { return { granted: false }; });
  },

  /** Проверка связи: пульт должен мигнуть зелёным. */
  btTest: function () {
    if (!this.btAvailable) return Promise.resolve({ sent: false });
    return this.bt.test().catch(function () { return { sent: false }; });
  },

  /**
   * Найти Bluetooth-устройства рядом — чтобы выбрать пульт из списка.
   * Сканирование идёт ~8 с, потом приходит список {address, name, rssi}.
   */
  btScan: function () {
    if (!this.btAvailable) return Promise.resolve({ devices: [] });
    return this.bt.scan().catch(function (e) {
      console.warn('[Native] btScan:', e);
      return { devices: [] };
    });
  },

  // ---------- LIVE-BAR (своя foreground-служба) ----------
  // Отсчёт ведёт система (setChronometerWhen + setChronometerCountDown),
  // поэтому обновляем не чаще раза в 5 секунд — и только при смене операции
  // обновление не нужно вовсе.

  updateLiveBar: function (title, body, endMs, progress, total, startMs) {
    if (this.alarmAvailable) {
      return this.alarm.updateLiveBar({
        title: title,
        body: body,
        endMs: endMs || 0,
        progress: progress || 0,
        total: total || 100,
        // Начало операции: нативная часть сама пересчитывает по нему шкалу,
        // когда приложение в фоне и JS заморожен (MIUI).
        startMs: startMs || 0
      }).catch(function (e) { console.warn('[Native] updateLiveBar:', e); });
    }
    // запасной путь: обычный плагин ForegroundService
    return this.updateForegroundService(title, body);
  },

  stopLiveBar: function () {
    if (this.alarmAvailable) {
      return this.alarm.stopLiveBar().catch(function () {});
    }
    return this.stopForegroundService();
  },

  // ---------- FOREGROUND SERVICE (запасной путь, плагин capawesome) ----------

  startForegroundService: function (title, body) {
    if (!this.fgs) return Promise.resolve();
    const self = this;
    return this.fgs.createNotificationChannel({
      id: this.FGS_CHANNEL,
      name: 'Смена АСУТП',
      description: 'Текущая операция и обратный отсчёт',
      importance: 4
    }).catch(function () {}).then(function () {
      return self.fgs.startForegroundService({
        id: App.Native.FGS_ID,
        title: title,
        body: body,
        smallIcon: App.Native.SMALL_ICON,
        notificationChannelId: App.Native.FGS_CHANNEL,
        ongoing: true,
        silent: true
      });
    }).catch(function (e) { console.warn('[Native] startForegroundService:', e); });
  },

  updateForegroundService: function (title, body) {
    if (!this.fgs) return Promise.resolve();
    return this.fgs.updateForegroundService({
      id: this.FGS_ID,
      title: title,
      body: body,
      smallIcon: this.SMALL_ICON,
      notificationChannelId: this.FGS_CHANNEL,
      ongoing: true,
      silent: true
    }).catch(function () {});
  },

  stopForegroundService: function () {
    if (!this.fgs) return Promise.resolve();
    return this.fgs.stopForegroundService().catch(function () {});
  },

  // ---------- ПОКАЗ ПОВЕРХ БЛОКИРОВКИ ----------
  // MIUI не даёт activity открыться поверх экрана блокировки без разрешения
  // «Отображение поверх других приложений» (SYSTEM_ALERT_WINDOW).
  // Пользователь выдаёт его один раз в настройках приложения.
  canShowOverLockScreen: function () {
    if (!this.fgs || !this.fgs.checkManageOverlayPermission) return Promise.resolve(null);
    return this.fgs.checkManageOverlayPermission()
      .then(function (res) { return !!(res && res.granted); })
      .catch(function () { return null; });
  },

  requestOverlayPermission: function () {
    if (!this.fgs || !this.fgs.requestManageOverlayPermission) return Promise.resolve();
    return this.fgs.requestManageOverlayPermission().catch(function () {});
  },

  // ---------- ГОЛОС ----------

  speak: function (text) {
    if (!text) return Promise.resolve();
    const s = (App.State && App.State.settings) || {};
    const pitch = s.voicePitch || 1.35;
    const rate = s.voiceRate || 1.03;

    // Наш нативный голос: USAGE_ALARM — слышен в беззвучном режиме.
    // Обычный TTS играет по медиапотоку и в тишине полностью глушится.
    if (this.alarmAvailable) {
      return this.alarm.speak({ text: text, pitch: pitch, rate: rate })
        .catch(function () {
          return App.Native.speakFallback(text, pitch, rate);
        });
    }
    return this.speakFallback(text, pitch, rate);
  },

  speakFallback: function (text, pitch, rate) {
    if (!this.tts) return Promise.resolve();
    return this.tts.speak({
      text: text,
      lang: 'ru-RU',
      pitch: pitch,
      rate: rate,
      queueStrategy: 0   // Flush — новая фраза прерывает предыдущую
    }).catch(function () {});
  },

  stopSpeak: function () {
    const jobs = [];
    if (this.alarmAvailable) jobs.push(this.alarm.stopSpeak().catch(function () {}));
    if (this.tts) jobs.push(this.tts.stop().catch(function () {}));
    return Promise.all(jobs);
  }
};
