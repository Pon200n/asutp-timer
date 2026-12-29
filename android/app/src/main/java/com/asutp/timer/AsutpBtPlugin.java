package com.asutp.timer;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.util.Log;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/**
 * Мост в JS для Bluetooth-пульта.
 *
 * Пульт (Arduino + HM-10) — кнопка «снять тревогу». Связь держит
 * foreground-сервис AsutpBleService; плагин управляет его запуском и хранит
 * настройки: включён ли пульт и его MAC-адрес.
 *
 * MAC хранится в device-protected хранилище, а не в localStorage: адрес нужен
 * сервису, который работает без открытого приложения, и при переезде на ESP32
 * (у него другой адрес) его просто меняют в настройках.
 */
@CapacitorPlugin(
        name = "AsutpBt",
        permissions = {
                @Permission(alias = "bluetooth", strings = {
                        Manifest.permission.BLUETOOTH_CONNECT,
                        Manifest.permission.BLUETOOTH_SCAN
                })
        }
)
public class AsutpBtPlugin extends Plugin {

    private static final String TAG = "AsutpBt";

    static final String KEY_MAC = "ble_mac";
    static final String KEY_ENABLED = "ble_enabled";

    /** MAC-адрес пульта из настроек (пустая строка — не задан). */
    static String savedMac(Context ctx) {
        try {
            return AsutpAlarmPlugin.prefs(ctx).getString(KEY_MAC, "");
        } catch (Exception e) {
            return "";
        }
    }

    /** Включён ли пульт в настройках. */
    static boolean isEnabled(Context ctx) {
        try {
            return AsutpAlarmPlugin.prefs(ctx).getBoolean(KEY_ENABLED, false);
        } catch (Exception e) {
            return false;
        }
    }

    /**
     * Текущие настройки и состояние связи.
     * mac, enabled, connected, error.
     */
    @PluginMethod
    public void config(PluginCall call) {
        call.resolve(configJson());
    }

    /** То же, что config, — отдельное имя для опроса состояния. */
    @PluginMethod
    public void status(PluginCall call) {
        call.resolve(configJson());
    }

    /**
     * Сохранить настройки и применить: пульт включён → сервис запущен,
     * выключен → остановлен.
     */
    @PluginMethod
    public void setConfig(PluginCall call) {
        try {
            Context ctx = getContext();
            String mac = call.getString("mac", "");
            if (mac == null) mac = "";
            mac = mac.trim().toUpperCase();
            boolean enabled = Boolean.TRUE.equals(call.getBoolean("enabled", false));

            AsutpAlarmPlugin.prefs(ctx).edit()
                    .putString(KEY_MAC, mac)
                    .putBoolean(KEY_ENABLED, enabled)
                    .apply();

            applyEnabled();
            call.resolve(configJson());
        } catch (Exception e) {
            Log.e(TAG, "setConfig: " + e.getMessage());
            call.reject("Ошибка сохранения: " + e.getMessage());
        }
    }

    /**
     * Разрешение на Bluetooth. На Android 11 и ниже BLUETOOTH и
     * BLUETOOTH_ADMIN выдаются при установке — запрашивать нечего.
     */
    @PluginMethod
    public void requestPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            JSObject res = new JSObject();
            res.put("granted", true);
            call.resolve(res);
            return;
        }
        requestPermissionForAlias("bluetooth", call, "permissionCallback");
    }

    /**
     * Результат запроса разрешения. В Capacitor 8 колбэк получает сам вызов,
     * а не отдельное состояние — поэтому разрешение проверяем сами.
     */
    @PermissionCallback
    private void permissionCallback(PluginCall call) {
        boolean granted = AsutpBleService.hasBluetoothPermission(getContext());
        JSObject res = new JSObject();
        res.put("granted", granted);
        if (granted) {
            applyEnabled();
        }
        call.resolve(res);
    }

    /**
     * Проверка связи: пишем пульту «OK» — он должен мигнуть зелёным.
     * Отвечает, дошло ли сообщение (пульт подключён).
     */
    @PluginMethod
    public void test(PluginCall call) {
        boolean sent = AsutpBleService.test();
        JSObject res = new JSObject();
        res.put("sent", sent);
        res.put("connected", AsutpBleService.connected);
        if (!sent) {
            res.put("error", AsutpBleService.lastError);
        }
        call.resolve(res);
    }

    /** Запустить или остановить сервис — по текущим настройкам. */
    private void applyEnabled() {
        try {
            Context ctx = getContext();
            Intent i = new Intent(ctx, AsutpBleService.class);
            if (isEnabled(ctx)) {
                i.setAction(AsutpBleService.ACTION_START);
                i.putExtra(AsutpBleService.EXTRA_MAC, savedMac(ctx));
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    ctx.startForegroundService(i);
                } else {
                    ctx.startService(i);
                }
            } else {
                i.setAction(AsutpBleService.ACTION_STOP);
                ctx.startService(i);
            }
        } catch (Exception e) {
            Log.e(TAG, "applyEnabled: " + e.getMessage());
        }
    }

    private JSObject configJson() {
        Context ctx = getContext();
        JSObject res = new JSObject();
        res.put("mac", savedMac(ctx));
        res.put("enabled", isEnabled(ctx));
        res.put("connected", AsutpBleService.connected);
        res.put("error", AsutpBleService.lastError == null ? "" : AsutpBleService.lastError);
        return res;
    }
}
