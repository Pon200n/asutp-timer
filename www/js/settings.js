window.App = window.App || {};

App.Settings = {

  _lastAddedId: null,
  // Последнее заданное значение раннего старта (секунды) — чтобы тумблер
  // не забывал его при выключении.
  _earlySec: 30,

  init: function () {
    this.loadBreaksFromSettings();
    this.render();
    this.bindGlobalClick();
    this.updateBreaksSummary();
  },

  loadBreaksFromSettings: function () {
    const saved = App.State.settings.breaks;
    if (Array.isArray(saved) && saved.length) {
      App.BREAKS = saved.map(b => ({
        id:    b.id || App.Utils.uid('brk'),
        start: Number(b.start) || 0,
        end:   Number(b.end)   || 0,
        name:  b.name || 'Перерыв'
      })).sort((a, b) => a.start - b.start);
    } else {
      App.BREAKS = (App.BREAKS || []).map(b => ({
        id:    b.id || App.Utils.uid('brk'),
        start: Number(b.start) || 0,
        end:   Number(b.end)   || 0,
        name:  b.name || 'Перерыв'
      })).sort((a, b) => a.start - b.start);
      this.saveBreaks();
    }
  },

  render: function () {
    const s = App.State.settings;
    this.setVal('setStartTimeDefault', s.startTimeDefault || '07:45');
    this.setVal('setVoiceMode',       s.voiceMode || 'full');
    this.setVal('setClickSound',      s.clickSoundMode || 'both');
    this.setVal('voiceStyle',         s.voiceStyle || 'edgerunners');
    this.setVal('setAlarmNotifMode',  s.alarmNotifMode || 'persistent');
    this.setVal('setAlarmSwipeAction', s.alarmSwipeAction || 'dismiss');
    this.setVal('setBlockDelay', s.blockDelaySec || 0);
    this.setVal('setResumeDelay', s.resumeDelaySec || 0);
    this.renderEarlyAlert();
    this.renderRounding();
    this.renderBuildInfo();
    this.renderBreaks();
    this.renderAlarmBackgrounds();
    this.renderBle();
  },

  // ---------- BLUETOOTH-ПУЛЬТ ----------

  /** Показывает состояние пульта: подключён, не подключён, какая ошибка. */
  renderBle: function () {
    const self = this;
    const mac = document.getElementById('btMac');
    const en = document.getElementById('btEnabled');
    const st = document.getElementById('btStatus');
    if (!App.Native || !App.Native.btAvailable) {
      if (st) st.textContent = 'не поддерживается';
      return;
    }
    App.Native.btConfig().then(function (cfg) {
      if (!cfg) { if (st) st.textContent = '—'; return; }
      // Поле не затираем, если в него вводили: сверяем с тем, что грузили
      // в прошлый раз. Иначе трёхсекундный опрос стирал бы введённый MAC.
      const loaded = self._btMacLoaded || '';
      if (mac && document.activeElement !== mac
          && mac.value.trim().toUpperCase() === loaded) {
        mac.value = cfg.mac || '';
        self._btMacLoaded = cfg.mac || '';
      }
      if (en) en.checked = !!cfg.enabled;
      if (!st) return;
      if (cfg.connected) {
        st.textContent = 'подключено';
        st.style.color = 'var(--green)';
      } else if (cfg.error) {
        st.textContent = cfg.error;
        st.style.color = 'var(--red)';
      } else {
        st.textContent = 'не подключено';
        st.style.color = 'var(--muted)';
      }
      self.renderBleTimer && clearTimeout(self.renderBleTimer);
      // Обновляем статус, пока карточка на экране. Когда её скрыли — опрос
      // прекращается, чтобы не крутить его зря.
      const card = document.getElementById('btCard');
      if (card && card.offsetParent !== null) {
        self.renderBleTimer = setTimeout(function () { self.renderBle(); }, 3000);
      }
    });
  },

  /** Сохранить настройки пульта и применить: включён → сервис запущен. */
  saveBle: function () {
    const self = this;
    if (!App.Native || !App.Native.btAvailable) return;
    const macEl = document.getElementById('btMac');
    const enEl = document.getElementById('btEnabled');
    const mac = macEl ? macEl.value.trim().toUpperCase() : '';
    const enabled = !!(enEl && enEl.checked);
    if (macEl) macEl.value = mac;
    self._btMacLoaded = mac;

    // Сначала СОХРАНЯЕМ настройки — независимо от разрешения на Bluetooth.
    // Раньше сохранение шло только после успешного запроса разрешения, и
    // при любом сбое MAC терялся — приходилось вводить его заново.
    App.Native.btSetConfig(mac, enabled).then(function () {
      self.renderBle();
      if (!enabled) {
        if (App.Toast) App.Toast.show('Пульт выключен');
        return;
      }
      // На Android 12+ Bluetooth — разрешение пользователя, без него сервис
      // типа connectedDevice не запустится. Когда выдадут — плагин сам
      // поднимет сервис.
      App.Native.btRequestPermission().then(function (res) {
        if (res && res.granted) {
          if (App.Toast) App.Toast.show('Пульт включён');
        } else {
          if (App.Toast) App.Toast.show('Нужен доступ к Bluetooth');
        }
        self.renderBle();
      });
    });
  },

  /** Найти Bluetooth-устройства рядом и показать списком. */
  scanBle: function () {
    const self = this;
    if (!App.Native || !App.Native.btAvailable) return;
    const list = document.getElementById('btDeviceList');
    if (list) list.innerHTML = '<div style="font-size:11px;color:var(--muted);">Ищем…</div>';
    App.Native.btScan().then(function (res) {
      const devices = (res && res.devices) || [];
      self.renderBtDevices(devices);
    });
  },

  /** Список найденных устройств: нажатие — выбрать пульт. */
  renderBtDevices: function (devices) {
    const self = this;
    const list = document.getElementById('btDeviceList');
    if (!list) return;
    if (!devices || !devices.length) {
      list.innerHTML = '<div style="font-size:11px;color:var(--muted);margin:4px 0 8px;">'
        + 'Никого не нашли. Проверьте, что пульт включён и не занят '
        + 'Serial Bluetooth Terminal.</div>';
      return;
    }
    const rows = [];
    for (let i = 0; i < devices.length; i++) {
      const d = devices[i];
      const name = d.name || 'Без имени';
      rows.push('<div class="setting-row" data-bt-mac="' + d.address + '" '
        + 'style="cursor:pointer;">'
        + '<label>' + name + '<br><span style="font-size:11px;color:var(--muted);">'
        + d.address + '</span></label>'
        + '<div class="set-ctl"><span style="font-size:11px;color:var(--muted);">'
        + d.rssi + ' дБм</span></div></div>');
    }
    list.innerHTML = rows.join('');
    // Нажатие на строку — подставляем MAC в поле и сохраняем.
    const rows2 = list.querySelectorAll('[data-bt-mac]');
    for (let i = 0; i < rows2.length; i++) {
      rows2[i].addEventListener('click', function () {
        const macEl = document.getElementById('btMac');
        const addr = this.getAttribute('data-bt-mac');
        if (macEl) macEl.value = addr;
        self.saveBle();
        if (App.Toast) App.Toast.show('Выбрано: ' + addr);
      });
    }
  },

  /** Проверка связи: пульт должен мигнуть зелёным. */
  testBle: function () {
    const self = this;
    if (!App.Native || !App.Native.btAvailable) return;
    App.Native.btTest().then(function (res) {
      if (res && res.sent) {
        if (App.Toast) App.Toast.show('Пульт должен мигнуть зелёным');
      } else {
        if (App.Toast) App.Toast.show('Пульт не подключён');
      }
      self.renderBle();
    });
  },

  // ---------- СВЕДЕНИЯ О СБОРКЕ ----------

  /** Показывает, какая сборка стоит на телефоне: «Сборка #48 · 4ea07eb ·
   *  версия 1.0.48 · собрано 23.11 21:44». */
  renderBuildInfo: function () {
    const el = document.getElementById('buildInfo');
    if (!el) return;
    if (!App.Native || !App.Native.available) { el.textContent = ''; return; }
    App.Native.buildInfo().then(function (bi) {
      if (!bi) { el.textContent = ''; return; }
      const parts = [];
      const num = parseInt(bi.buildNumber, 10);
      if (num > 0) parts.push('сборка #' + num);
      if (bi.sha && bi.sha !== 'local') parts.push(bi.sha);
      parts.push('версия ' + bi.versionName);
      if (bi.buildTime) {
        // 2026-11-23T18:44:00Z → 23.11 18:44
        const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(bi.buildTime);
        if (m) parts.push('собрано ' + m[3] + '.' + m[2] + ' ' + m[4] + ':' + m[5]);
      }
      el.textContent = parts.join(' · ');
    });
  },

  // ---------- РАННИЙ СТАРТ ----------

  renderEarlyAlert: function () {
    const sec = parseInt(App.State.settings.earlyAlertSec, 10) || 0;
    const on = sec > 0;
    if (on) this._earlySec = sec;
    const tog = document.getElementById('setEarlyAlertToggle');
    const rng = document.getElementById('setEarlyAlertRange');
    const num = document.getElementById('setEarlyAlertSec');
    if (tog) tog.checked = on;
    if (rng) {
      rng.value = String(Math.min(300, Math.max(5, this._earlySec || 30)));
      rng.disabled = !on;
    }
    if (num) {
      num.value = String(sec);
      num.disabled = !on;
    }
  },

  // ---------- ОКРУГЛЕНИЕ ----------

  renderRounding: function () {
    const mode = App.State.settings.roundingMode || 'off';
    const tog = document.getElementById('setRoundingToggle');
    const dir = document.getElementById('setRoundingDir');
    if (tog) tog.checked = (mode === 'down' || mode === 'up');
    if (dir) {
      dir.value = (mode === 'up') ? 'up' : 'down';
      dir.disabled = !tog || !tog.checked;
    }
  },

  /** После изменения времени тревог нужен переплан будильников. */
  replanAlerts: function () {
    if (App.Shift) App.Shift.rescheduleAlerts();
  },

  setVal: function (id, val) {
    const el = document.getElementById(id);
    if (el) el.value = val;
  },

  renderBreaks: function () {
    const el = document.getElementById('breaksEditor');
    if (!el) return;
    const breaks = App.BREAKS || [];
    if (!breaks.length) {
      el.innerHTML = '<div style="color:var(--muted); font-size:13px; margin-bottom:8px;">Перерывов нет</div>';
      return;
    }
    el.innerHTML = breaks.map(b => {
      const newCls = (this._lastAddedId === b.id) ? ' new-break' : '';
      return '<div class="break-row' + newCls + '" data-break-id="' + b.id + '">' +
        '<input type="time" value="' + this.secToHHMM(b.start) + '" data-role="break-start">' +
        '<span>—</span>' +
        '<input type="time" value="' + this.secToHHMM(b.end) + '" data-role="break-end">' +
        '<button class="btn-red btn-small" data-role="break-del">✕</button>' +
        '</div>';
    }).join('');

    if (this._lastAddedId) {
      const id = this._lastAddedId;
      this._lastAddedId = null;
      setTimeout(() => {
        const row = el.querySelector('.break-row[data-break-id="' + id + '"]');
        if (row) row.classList.remove('new-break');
      }, 2000);
    }
  },

  updateBreaksSummary: function () {
    const el = document.getElementById('breaksSummary');
    if (!el) return;
    const breaks = (App.BREAKS || []).slice().sort((a, b) => a.start - b.start);
    if (!breaks.length) {
      el.textContent = 'Перерывов нет';
      return;
    }
    el.textContent = 'Перерывы: ' + breaks.map(b =>
      this.secToHHMM(b.start) + '–' + this.secToHHMM(b.end)
    ).join(', ');
  },

  secToHHMM: function (sec) {
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
  },

  hhmmToSec: function (str) {
    const [h, m] = str.split(':').map(Number);
    return h * 3600 + m * 60;
  },

  // Сохранение БЕЗ перерисовки списка — чтобы не сбивать ввод
  saveBreaks: function () {
    App.BREAKS.sort((a, b) => a.start - b.start);
    App.State.setSetting('breaks', JSON.parse(JSON.stringify(App.BREAKS)));
    this.updateBreaksSummary();
    if (App.Shift) App.Shift.rebuild();
  },

  handleClick: function (e) {
    const t = e.target;
    if (!t) return;

    if (t.id === 'btnAddBreak') {
      this.addBreak();
      return;
    }
    if (t.dataset && t.dataset.role === 'break-del') {
      const row = t.closest('.break-row');
      if (row) this.deleteBreak(row.dataset.breakId);
      return;
    }
    if (t.id === 'btnExactAlarms') {
      this.checkExactAlarms();
      return;
    }
    if (t.id === 'btnOverlayPerm') {
      this.checkOverlayPermission();
      return;
    }
    if (t.id === 'btnNotifSettings') {
      this.openNotificationSettings();
      return;
    }
    // Bluetooth-пульт
    if (t.id === 'btnBtTest') {
      this.testBle();
      return;
    }
    if (t.id === 'btnBtScan') {
      this.scanBle();
      return;
    }
    if (t.id === 'btnBtSave') {
      this.saveBle();
      return;
    }
    // Кнопки тестовых уведомлений (проверка доставки на браслет/часы)
    if (t.dataset && t.dataset.testNotif) {
      const v = parseInt(t.dataset.testNotif, 10);
      if (App.Native) {
        App.Native.testNotification(v).then(function (res) {
          if (res && res.title && App.Toast) App.Toast.show('Отправлено: ' + res.title);
        });
      }
      return;
    }
    if (t.id === 'btnShowAlarmWindow') {
      if (App.Native) App.Native.showTestAlarmWindow();
      return;
    }
    if (t.id === 'btnPickBg') {
      this.pickAlarmBackground();
      return;
    }
    if (t.id === 'btnDlBg') {
      this.downloadAlarmBackground();
      return;
    }
    if (t.id === 'btnClearBg') {
      this.clearAlarmBackground();
      return;
    }
    if (t.dataset && t.dataset.bgUse) {
      this.setAlarmBackground(t.dataset.bgUse);
      return;
    }
    if (t.dataset && t.dataset.bgDel) {
      this.deleteAlarmBackground(t.dataset.bgDel);
      return;
    }
    if (t.id === 'btnClearTestNotif' || t.id === 'btnClearTestNotifAlways') {
      if (App.Native) App.Native.clearTestNotifications();
      if (App.Toast) App.Toast.show('Тестовые уведомления убраны');
      return;
    }
  },

  // ---------- ФОН ЭКРАНА ТРЕВОГИ ----------

  /**
   * Выбрать картинку фона из памяти телефона.
   * Картинка копируется внутрь приложения (в репозиторий и в сборку она
   * не попадает — авторские права на кадры из игр).
   */
  pickAlarmBackground: function () {
    if (!App.Native || !App.Native.alarmAvailable) {
      App.Toast.show('Доступно только в нативном приложении');
      return;
    }
    App.Native.pickAlarmBackground().then(function (res) {
      if (!res || res.ok !== true) return;      // пользователь отменил выбор
      App.Toast.show('Фон сохранён');
      App.Settings.renderAlarmBackgrounds();
      App.Native.showTestAlarmWindow();
    });
  },

  /** Скачать картинку фона по ссылке — если на телефоне её нет. */
  downloadAlarmBackground: function () {
    if (!App.Native || !App.Native.alarmAvailable) {
      App.Toast.show('Доступно только в нативном приложении');
      return;
    }
    const el = document.getElementById('bgUrlInput');
    const url = el ? String(el.value || '').trim() : '';
    if (!url) {
      App.Toast.show('Вставьте ссылку на картинку');
      return;
    }
    if (App.Toast) App.Toast.show('Качаю картинку…');
    App.Native.addAlarmBackgroundUrl(url).then(function (res) {
      if (!res || res.ok !== true) {
        if (App.Toast) App.Toast.show('Не удалось скачать картинку');
        return;
      }
      if (el) el.value = '';
      App.Toast.show('Фон сохранён');
      App.Settings.renderAlarmBackgrounds();
      App.Native.showTestAlarmWindow();
    });
  },

  /** Список сохранённых фонов + отметка активного. */
  renderAlarmBackgrounds: function () {
    const box = document.getElementById('bgList');
    if (!box) return;
    if (!App.Native || !App.Native.alarmAvailable) {
      box.innerHTML = '<div style="font-size:11px;color:var(--muted);">Доступно только в нативном приложении</div>';
      return;
    }
    App.Native.listAlarmBackgrounds().then(function (items) {
      if (!items || !items.length) {
        box.innerHTML = '<div style="font-size:11px;color:var(--muted);">Фонов пока нет. Выберите файл или скачайте по ссылке.</div>';
        return;
      }
      let html = '';
      items.forEach(function (it) {
        const id = String(it.id || '').replace(/"/g, '');
        const nm = String(it.name || it.id || '').replace(/[<>&"]/g, '');
        html += '<div class="bg-item' + (it.active ? ' active' : '') + '">'
          + '<span class="bg-item-name" title="' + nm + '">' + nm + '</span>'
          + '<span class="bg-item-btns">'
          + (it.active ? '<span class="bg-item-mark">АКТИВЕН</span>'
                        : '<button class="btn-small" data-bg-use="' + id + '">Включить</button>')
          + '<button class="btn-small btn-red" data-bg-del="' + id + '">Удалить</button>'
          + '</span></div>';
      });
      box.innerHTML = html;
    });
  },

  /** Сделать выбранный фон активным. */
  setAlarmBackground: function (id) {
    if (!App.Native || !App.Native.alarmAvailable) return;
    App.Native.setAlarmBackground(id).then(function () {
      App.Toast.show('Фон включён');
      App.Settings.renderAlarmBackgrounds();
    });
  },

  /** Удалить фон из списка. */
  deleteAlarmBackground: function (id) {
    if (!App.Native || !App.Native.alarmAvailable) return;
    App.Native.deleteAlarmBackground(id).then(function () {
      App.Toast.show('Фон удалён');
      App.Settings.renderAlarmBackgrounds();
    });
  },

  /** Убрать активный фон — окно тревоги снова будет тёмным. */
  clearAlarmBackground: function () {
    if (!App.Native || !App.Native.alarmAvailable) {
      App.Toast.show('Доступно только в нативном приложении');
      return;
    }
    App.Native.listAlarmBackgrounds().then(function (items) {
      const active = (items || []).filter(function (it) { return it.active; })[0];
      if (!active) {
        App.Toast.show('Фон и так не выбран');
        return;
      }
      App.Native.deleteAlarmBackground(active.id).then(function () {
        App.Toast.show('Фон убран');
        App.Settings.renderAlarmBackgrounds();
      });
    });
  },

  /**
   * Настройки уведомлений приложения — там важность. Если она понижена,
   * окно тревоги не поднимется поверх замка (будет только звук).
   */
  openNotificationSettings: function () {
    if (!App.Native || !App.Native.alarmAvailable) {
      App.Toast.show('Доступно только в нативном приложении');
      return;
    }
    App.Native.openNotificationSettings();
  },

  /**
   * Проверка: покажет окно тревоги поверх замка или нет.
   * Полноэкранное намерение работает только при важности уведомлений HIGH.
   */
  checkAlarmLockScreen: function () {
    if (!App.Native || !App.Native.alarmAvailable) {
      App.Toast.show('Доступно только в нативном приложении');
      return;
    }
    App.Native.alarmLockScreenState().then(function (st) {
      if (!st) return;
      if (st.high && st.allowed) {
        App.Toast.show('Тревога выйдет поверх блокировки ✓');
      } else if (!st.allowed) {
        App.Toast.show('Разрешите полноэкранные уведомления в настройках Android');
      } else {
        App.Toast.show('Важность уведомлений понижена — поднимите её в настройках');
      }
    });
  },

  // MIUI требует «Отображение поверх других приложений», иначе тревога
  // не выводит приложение поверх экрана блокировки.
  checkOverlayPermission: function () {    if (!App.Native || !App.Native.available) {
      App.Toast.show('Доступно только в нативном приложении');
      return;
    }
    App.Native.canShowOverLockScreen().then(function (granted) {
      if (granted === true) {
        App.Toast.show('Показ поверх блокировки разрешён');
      } else if (granted === false) {
        App.Toast.show('Включите «Отображение поверх других приложений»');
        App.Native.requestOverlayPermission();
      } else {
        App.Toast.show('Не удалось проверить разрешение');
      }
    });
  },

  // Точные будильники — на Android 12+ это отдельное разрешение.
  // Без него система будит телефон «когда-нибудь», а не в нужную секунду.
  checkExactAlarms: function () {
    if (!App.Native || !App.Native.available) {
      App.Toast.show('Доступно только в нативном приложении');
      return;
    }
    App.Native.checkExactAlarms().then(function (state) {
      if (state === 'granted') {
        App.Toast.show('Точные будильники разрешены');
      } else {
        App.Toast.show('Открываю настройки точных будильников');
        App.Native.openExactAlarmSettings();
      }
    });
  },

  handleChange: function (e) {
    const t = e.target;
    if (!t) return;

    if (t.id === 'voiceStyle') {
      App.State.setSetting('voiceStyle', t.value);
      return;
    }
    if (t.id === 'setStartTimeDefault') {
      App.State.setSetting('startTimeDefault', t.value);
      if (App.Shift && !App.State.isRunning) {
        const timeEl = document.getElementById('startTime');
        if (timeEl) timeEl.value = t.value;
        App.Shift.rebuild();
      }
      return;
    }
    if (t.id === 'setEarlyAlertToggle') {
      // Вкл/выкл ранний старт, значение интервала запоминаем
      const v = t.checked ? (this._earlySec || 30) : 0;
      App.State.setSetting('earlyAlertSec', v);
      this.renderEarlyAlert();
      this.replanAlerts();
      return;
    }
    if (t.id === 'setEarlyAlertRange' || t.id === 'setEarlyAlertSec') {
      let v = parseInt(t.value, 10) || 0;
      if (v < 0) v = 0;
      if (v > 600) v = 600;
      this._earlySec = v;
      App.State.setSetting('earlyAlertSec', v);
      // Синхронизируем второе поле, но не перерисовываем то, что правится сейчас
      if (t.id === 'setEarlyAlertRange') {
        const num = document.getElementById('setEarlyAlertSec');
        if (num) num.value = String(v);
      } else {
        const rng = document.getElementById('setEarlyAlertRange');
        if (rng) rng.value = String(Math.min(300, Math.max(5, v)));
      }
      this.replanAlerts();
      return;
    }
    if (t.id === 'btEnabled') {
      // Тумблер сразу применяется: включили пульт — сервис должен подняться.
      this.saveBle();
      return;
    }
    if (t.id === 'btMac') {
      // Адрес сохраняем, как только из поля ушли — даже если кнопку
      // «Сохранить» не нажали.
      this.saveBle();
      return;
    }
    if (t.id === 'setBlockDelay' || t.id === 'setResumeDelay') {
      let v = parseInt(t.value, 10) || 0;
      if (v < 0) v = 0;
      if (v > 120) v = 120;
      t.value = String(v);
      App.State.setSetting(t.id === 'setBlockDelay' ? 'blockDelaySec' : 'resumeDelaySec', v);
      this.replanAlerts();
      return;
    }
    if (t.id === 'setRoundingToggle') {
      const cur = App.State.settings.roundingMode || 'off';
      const mode = t.checked ? ((cur === 'up') ? 'up' : 'down') : 'off';
      App.State.setSetting('roundingMode', mode);
      this.renderRounding();
      this.replanAlerts();
      return;
    }
    if (t.id === 'setRoundingDir') {
      App.State.setSetting('roundingMode', t.value);
      this.renderRounding();
      this.replanAlerts();
      return;
    }
    if (t.id === 'setAlarmNotifMode' || t.id === 'setAlarmSwipeAction') {
      App.State.setSetting(t.id === 'setAlarmNotifMode' ? 'alarmNotifMode' : 'alarmSwipeAction', t.value);
      // Перепланируем, чтобы режим применился и к уже поставленным тревогам:
      // времена не меняются, поэтому будильники пересоздавать не придётся —
      // нативка только обновит содержимое уведомления.
      this.replanAlerts();
      return;
    }
    if (t.id === 'setVoiceMode') {
      App.State.setSetting('voiceMode', t.value);
      // Если выключили голос прямо во время тревоги — прерываем текущую фразу
      if (t.value === 'signal' && App.Native && App.Native.alarmAvailable) {
        App.Native.stopSpeak();
      }
      // Перепланируем: payload тревог содержит фразу озвучки, и без
      // перепланирования следующие тревоги будут говорить старым текстом
      if (App.Shift) App.Shift.rescheduleAlerts();
      return;
    }
    if (t.id === 'setClickSound') {
      App.State.setSetting('clickSoundMode', t.value);
      return;
    }

    // Поля перерыва — обновляем данные по id, но НЕ перерисовываем DOM.
    // Иначе пока пользователь вводит "09", каждая цифра пересоздаёт список
    // и фокус теряется — ввод «улетает» в чужое поле.
    const breakRow = t.closest && t.closest('.break-row');
    if (breakRow && t.dataset && t.dataset.role) {
      const id = breakRow.dataset.breakId;
      const brk = App.BREAKS.find(b => b.id === id);
      if (!brk) return;
      if (t.dataset.role === 'break-start') {
        brk.start = this.hhmmToSec(t.value);
      } else if (t.dataset.role === 'break-end') {
        brk.end = this.hhmmToSec(t.value);
      }
      brk.name = 'Перерыв ' + this.secToHHMM(brk.start) + '–' + this.secToHHMM(brk.end);
      this.saveBreaks();
      // renderBreaks() НЕ вызываем — порядок обновится при addBreak/deleteBreak/F5.
    }
  },

  addBreak: function () {
    const id = App.Utils.uid('brk');
    App.BREAKS.push({
      id: id,
      start: 12 * 3600,
      end:   12 * 3600 + 15 * 60,
      name:  'Перерыв 12:00–12:15'
    });
    this._lastAddedId = id;
    this.saveBreaks();
    this.renderBreaks();
  },

  deleteBreak: function (id) {
    const brk = App.BREAKS.find(b => b.id === id);
    if (!brk) return;
    if (!confirm('Удалить перерыв «' + brk.name + '»?')) return;
    App.BREAKS = App.BREAKS.filter(b => b.id !== id);
    this.saveBreaks();
    this.renderBreaks();
  },

  bindGlobalClick: function () {
    const self = this;
    document.addEventListener('click', function (e) {
      const t = e.target;
      if (!t) return;
      if (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA') return;
      const isButton = t.closest && (t.closest('button') || t.closest('summary'));
      if (!isButton) return;
      self.playClickSound();
    });
  },

  playClickSound: function () {
    const mode = App.State.settings.clickSoundMode || 'both';
    if (mode === 'off') return;

    if ((mode === 'sound' || mode === 'both') && App.Alerts && App.Alerts.audioCtx) {
      try {
        const ctx = App.Alerts.audioCtx;
        const now = ctx.currentTime;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'square';
        osc.frequency.setValueAtTime(1500, now);
        gain.gain.setValueAtTime(0.05, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.03);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now);
        osc.stop(now + 0.03);
      } catch (err) {}
    }

    if (mode === 'vibrate' || mode === 'both') {
      try { if (navigator.vibrate) navigator.vibrate(10); } catch (err) {}
    }
  }
};