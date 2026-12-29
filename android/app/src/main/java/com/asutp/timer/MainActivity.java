package com.asutp.timer;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Плагин системных будильников живёт внутри приложения —
        // регистрируем его до инициализации моста.
        registerPlugin(AsutpAlarmPlugin.class);
        // Плагин Bluetooth-пульта (настройки пульта, проверка связи).
        registerPlugin(AsutpBtPlugin.class);
        super.onCreate(savedInstanceState);

        // Ассеты лежат в самом APK, но WebView их кэширует по URL — после
        // обновления приложения мог остаться старый JS (так пропала новая
        // настройка уведомления тревоги). Для локальных файлов кэш не нужен:
        // чистим его и запрещаем кэширование.
        try {
            com.getcapacitor.Bridge bridge = getBridge();
            if (bridge != null && bridge.getWebView() != null) {
                bridge.getWebView().clearCache(true);
                bridge.getWebView().getSettings()
                        .setCacheMode(android.webkit.WebSettings.LOAD_NO_CACHE);
            }
        } catch (Exception e) {
            android.util.Log.w("AsutpMain", "кэш WebView: " + e.getMessage());
        }

        // ВАЖНО: здесь НЕТ setShowWhenLocked/setTurnScreenOn.
        //
        // Раньше MainActivity была и окном тревоги, и обычным приложением —
        // поэтому ей нужны были эти флаги, чтобы выйти над замком. Сейчас над
        // замком показывает отдельное нативное окно тревоги (AsutpAlarmActivity
        // со своими showWhenLocked/turnScreenOn), а MainActivity — это просто
        // приложение.
        //
        // С этими флагами она при ЛЮБОМ запуске разжигала экран и выходила
        // поверх замка, то есть приложение могло выскочить само. На
        // разблокированном телефоне полноэкранное намерение отдаёт решение
        // системе: приложение не выходит на передний план, а показывается
        // уведомление в шторке (как у настоящего будильника).
    }
}
