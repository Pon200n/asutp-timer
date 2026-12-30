package com.asutp.timer;

import android.Manifest;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.le.BluetoothLeScanner;
import android.bluetooth.le.ScanCallback;
import android.bluetooth.le.ScanResult;
import android.bluetooth.le.ScanSettings;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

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

    /** Текущий скан BLE — его надо остановить, если плагин уберут раньше времени. */
    private ScanCallback scanCallback = null;

    @Override
    public void load() {
        super.load();
        // Пульт подключается сам. Раньше сервис стартовал только из setConfig
        // — то есть после переустановки приложения или перезагрузки телефона
        // пульт оставался мёртвым, пока пользователь не зайдёт в настройки и
        // не дёрнет тумблер. Приложение открыли — пульт на связи.
        applyEnabled();
    }

    /**
     * Поднять сервис пульта, если он включён в настройках.
     * Зовут при старте приложения и после перезагрузки телефона.
     */
    static void startIfEnabled(Context ctx) {
        try {
            if (!isEnabled(ctx)) return;
            Intent i = new Intent(ctx, AsutpBleService.class);
            i.setAction(AsutpBleService.ACTION_START);
            i.putExtra(AsutpBleService.EXTRA_MAC, savedMac(ctx));
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                ctx.startForegroundService(i);
            } else {
                ctx.startService(i);
            }
        } catch (Exception e) {
            Log.e(TAG, "startIfEnabled: " + e.getMessage());
        }
    }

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
     * Найти Bluetooth-устройства рядом — чтобы выбрать пульт из списка, а не
     * вводить MAC руками. Сканируем 8 секунд и отдаём, что нашли.
     */
    @PluginMethod
    public void scan(PluginCall call) {
        try {
            Context ctx = getContext();
            if (!AsutpBleService.hasBluetoothPermission(ctx)) {
                call.reject("Нет доступа к Bluetooth");
                return;
            }
            BluetoothAdapter adapter = BluetoothAdapter.getDefaultAdapter();
            if (adapter == null || !adapter.isEnabled()) {
                call.reject("Bluetooth выключен");
                return;
            }
            BluetoothLeScanner scanner = adapter.getBluetoothLeScanner();
            if (scanner == null) {
                call.reject("Bluetooth не поддерживается или выключен");
                return;
            }
            final List<ScanResult> found = new ArrayList<ScanResult>();
            ScanCallback cb = new ScanCallback() {
                @Override
                public void onScanResult(int callbackType, ScanResult result) {
                    found.add(result);
                }

                @Override
                public void onBatchScanResults(List<ScanResult> batch) {
                    found.addAll(batch);
                }
            };
            ScanSettings settings = new ScanSettings.Builder()
                    .setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY)
                    .build();
            scanner.startScan(null, settings, cb);
            scanCallback = cb;

            new Handler(Looper.getMainLooper()).postDelayed(new Runnable() {
                @Override
                public void run() {
                    try {
                        scanner.stopScan(scanCallback);
                    } catch (Exception e) {
                        Log.w(TAG, "stopScan: " + e.getMessage());
                    }
                    scanCallback = null;
                    call.resolve(devicesJson(found));
                }
            }, 8000);
        } catch (Exception e) {
            Log.e(TAG, "scan: " + e.getMessage());
            call.reject("Ошибка сканирования: " + e.getMessage());
        }
    }

    /** Список найденных устройств: адрес, имя, уровень сигнала. */
    private JSObject devicesJson(List<ScanResult> found) {
        JSArray arr = new JSArray();
        Set<String> seen = new HashSet<String>();
        for (ScanResult r : found) {
            String addr = r.getDevice() == null ? null : r.getDevice().getAddress();
            if (addr == null || !seen.add(addr)) continue;
            JSObject o = new JSObject();
            o.put("address", addr);
            String name = null;
            try {
                name = r.getDevice().getName();
            } catch (Exception e) {
                // без BLUETOOTH_CONNECT имя не достать — не страшно
            }
            if (name == null && r.getScanRecord() != null) {
                name = r.getScanRecord().getDeviceName();
            }
            o.put("name", name == null ? "" : name);
            o.put("rssi", r.getRssi());
            arr.put(o);
        }
        JSObject res = new JSObject();
        res.put("devices", arr);
        return res;
    }

    @Override
    protected void handleOnDestroy() {
        try {
            if (scanCallback != null) {
                BluetoothAdapter adapter = BluetoothAdapter.getDefaultAdapter();
                BluetoothLeScanner scanner = adapter == null ? null : adapter.getBluetoothLeScanner();
                if (scanner != null) scanner.stopScan(scanCallback);
                scanCallback = null;
            }
        } catch (Exception e) {
            Log.w(TAG, "handleOnDestroy: " + e.getMessage());
        }
        super.handleOnDestroy();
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
