package com.asutp.timer;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothGatt;
import android.bluetooth.BluetoothGattCallback;
import android.bluetooth.BluetoothGattCharacteristic;
import android.bluetooth.BluetoothGattDescriptor;
import android.bluetooth.BluetoothGattService;
import android.bluetooth.BluetoothProfile;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.util.Log;

import androidx.core.app.NotificationCompat;

import java.nio.charset.Charset;
import java.util.UUID;

/**
 * Foreground-сервис: связь с Bluetooth-пультом (Arduino + HM-10).
 *
 * Пульт — это кнопка «снять тревогу» на расстоянии. Он шлёт строку ACK по
 * notify-характеристике, телефон в ответ пишет OK (пульт зажигает зелёный).
 * На тревогу телефон пишет ALARM — пульт мигает красным и вибрирует.
 *
 * Живёт отдельным foreground-сервисом, а не внутри Live-Bar:
 *  - MIUI убивает процесс приложения в фоне, и только foreground-сервис
 *    держит его живым — а пульт должен работать, когда телефон лежит на столе;
 *  - Live-Bar сейчас обновляется через запуск сервиса и в фоне работает
 *    ненадёжно, а связь с пультом должна быть крепкой.
 *
 * Профиль — Nordic UART Service:
 *  - HM-10 (по умолчанию): сервис FFE0, характеристика FFE1 (Read/Write/Notify);
 *  - ESP32 (NimBLE):       сервис 6E400001, характеристики 6E400002 (write)
 *                          и 6E400003 (notify).
 * Поддержаны оба — чтобы при переезде на ESP32 менять в телефоне ничего не пришлось.
 */
public class AsutpBleService extends Service {

    private static final String TAG = "AsutpBle";

    public static final String ACTION_START = "com.asutp.timer.BLE_START";
    public static final String ACTION_STOP = "com.asutp.timer.BLE_STOP";
    public static final String EXTRA_MAC = "mac";

    public static final int NOTIFICATION_ID = 4244;
    public static final String CHANNEL_ID = "asutp_ble";

    /** Nordic UART Service — HM-10. */
    private static final String UUID_SVC_HM10 = "0000ffe0-0000-1000-8000-00805f9b34fb";
    private static final String UUID_CHR_HM10 = "0000ffe1-0000-1000-8000-00805f9b34fb";
    /** Nordic UART Service — ESP32 (NimBLE). */
    private static final String UUID_SVC_NORDIC = "00006e400001-b5a3-f393-e0a9-e50e24dcca9e";
    private static final String UUID_CHR_RX_NORDIC = "00006e400002-b5a3-f393-e0a9-e50e24dcca9e";
    private static final String UUID_CHR_TX_NORDIC = "00006e400003-b5a3-f393-e0a9-e50e24dcca9e";
    /** Client Characteristic Configuration Descriptor — включение notify. */
    private static final UUID UUID_CCCD =
            UUID.fromString("00002902-0000-1000-8000-00805f9b34fb");

    private static final Charset UTF8 = Charset.forName("UTF-8");

    /** Текущий экземпляр — чтобы писать в пульт из ресивера и плагина. */
    private static volatile AsutpBleService instance;

    /** Подключён ли пульт (для интерфейса). */
    public static volatile boolean connected = false;
    /** Последняя ошибка связи (для интерфейса). */
    public static volatile String lastError = "";

    private BluetoothGatt gatt;
    private BluetoothGattCharacteristic chrRx;   // телефон → пульт
    private BluetoothGattCharacteristic chrTx;   // пульт → телефон (notify)

    /**
     * Идёт ли сейчас запись в пульт.
     *
     * В BluetoothGatt нельзя начать вторую запись, пока не закончилась первая:
     * вторая молча возвращает false. Поэтому пока запись идёт, следующий текст
     * откладывается в pendingWrite и уходит по завершении.
     */
    private boolean writeInFlight = false;

    /** Что отправить в пульт, когда текущая запись доедет. */
    private String pendingWrite = null;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private String mac = "";
    private boolean stopping = false;
    private int retryDelayMs = 5000;

    private final Runnable retryRunnable = new Runnable() {
        @Override
        public void run() {
            connect();
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
    }

    @Override
    public void onDestroy() {
        stopping = true;
        handler.removeCallbacks(retryRunnable);
        closeGatt();
        connected = false;
        if (instance == this) instance = null;
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        try {
            if (intent != null && ACTION_STOP.equals(intent.getAction())) {
                stopping = true;
                handler.removeCallbacks(retryRunnable);
                closeGatt();
                connected = false;
                stopForeground(true);
                stopSelf();
                return START_NOT_STICKY;
            }

            // Адрес пульта: из интента, иначе из настроек.
            if (intent != null && intent.getStringExtra(EXTRA_MAC) != null) {
                mac = intent.getStringExtra(EXTRA_MAC).trim();
            } else {
                mac = AsutpBtPlugin.savedMac(this);
            }

            if (!hasBluetoothPermission(this)) {
                // Без разрешения BLUETOOTH_CONNECT foreground-сервис типа
                // connectedDevice не запустить (на Android 12+ — SecurityException).
                lastError = "нет разрешения на Bluetooth";
                Log.e(TAG, "нет разрешения BLUETOOTH_CONNECT — сервис не запускаем");
                stopSelf();
                return START_NOT_STICKY;
            }

            ensureChannel(this);
            startForegroundCompat(buildNotification(false));

            stopping = false;
            retryDelayMs = 5000;
            connect();
        } catch (Exception e) {
            Log.e(TAG, "onStartCommand: " + e.getMessage());
        }
        return START_STICKY;
    }

    // ---------- СОЕДИНЕНИЕ ----------

    private void connect() {
        if (stopping) return;
        // Адрес перечитываем каждый раз: пользователь мог сменить пульт в
        // настройках, а сервис работает уже давно.
        String saved = AsutpBtPlugin.savedMac(this);
        if (saved != null && !saved.isEmpty()) mac = saved;
        if (mac == null || mac.isEmpty()) {
            lastError = "не задан MAC-адрес";
            updateNotification();
            return;
        }
        BluetoothAdapter adapter = BluetoothAdapter.getDefaultAdapter();
        if (adapter == null || !adapter.isEnabled()) {
            lastError = "Bluetooth выключен";
            updateNotification();
            scheduleRetry();
            return;
        }
        try {
            BluetoothDevice device = adapter.getRemoteDevice(mac);
            closeGatt();
            // autoConnect=false: с true система НЕ зовёт onConnectionStateChange
            // при успешном подключении (только при обрыве), а нам нужно узнать,
            // что связь есть, — чтобы найти сервис, включить notify и писать OK.
            gatt = device.connectGatt(this, false, gattCallback, BluetoothDevice.TRANSPORT_LE);
            lastError = "";
        } catch (Exception e) {
            // SecurityException (нет разрешения), IllegalArgumentException
            // (кривой MAC) и прочее — не падаем, пробуем позже.
            lastError = "не удалось подключиться: " + e.getMessage();
            Log.e(TAG, "connect: " + e.getMessage());
            updateNotification();
            scheduleRetry();
        }
    }

    private final BluetoothGattCallback gattCallback = new BluetoothGattCallback() {

        @Override
        public void onConnectionStateChange(BluetoothGatt g, int status, int newState) {
            if (newState == BluetoothProfile.STATE_CONNECTED && status == BluetoothGatt.GATT_SUCCESS) {
                retryDelayMs = 5000;
                lastError = "";
                connected = true;
                updateNotification();
                try {
                    g.discoverServices();
                } catch (Exception e) {
                    Log.e(TAG, "discoverServices: " + e.getMessage());
                }
            } else {
                connected = false;
                chrRx = null;
                chrTx = null;
                // Связь оборвалась — запись могла не завершиться и колбэк
                // не придти. Сбрасываем флаг, иначе пульт больше не получит
                // ни ALARM, ни OK (кнопка при этом работает — это notify).
                writeInFlight = false;
                pendingWrite = null;
                lastError = (status == BluetoothGatt.GATT_SUCCESS)
                        ? "связь потеряна" : "ошибка связи: " + status;
                updateNotification();
                closeGatt();
                scheduleRetry();
            }
        }

        @Override
        public void onServicesDiscovered(BluetoothGatt g, int status) {
            if (status != BluetoothGatt.GATT_SUCCESS) {
                Log.e(TAG, "onServicesDiscovered: " + status);
                return;
            }
            for (BluetoothGattService svc : g.getServices()) {
                String su = svc.getUuid().toString().toLowerCase();
                BluetoothGattCharacteristic tx = null;
                BluetoothGattCharacteristic rx = null;
                if (UUID_SVC_HM10.equals(su)) {
                    for (BluetoothGattCharacteristic c : svc.getCharacteristics()) {
                        if (UUID_CHR_HM10.equals(c.getUuid().toString().toLowerCase())) {
                            // У HM-10 это одна и та же характеристика: и пишем
                            // в неё, и получаем notify.
                            tx = c;
                            rx = c;
                        }
                    }
                } else if (UUID_SVC_NORDIC.equals(su)) {
                    for (BluetoothGattCharacteristic c : svc.getCharacteristics()) {
                        String cu = c.getUuid().toString().toLowerCase();
                        if (UUID_CHR_RX_NORDIC.equals(cu)) rx = c;
                        else if (UUID_CHR_TX_NORDIC.equals(cu)) tx = c;
                    }
                }
                if (tx != null) {
                    chrTx = tx;
                    chrRx = rx;
                    enableNotify(g, tx);
                    return;
                }
            }
            lastError = "не найден сервис Nordic UART";
            Log.e(TAG, "не найден сервис Nordic UART (FFE0/6E400001)");
        }

        @Override
        public void onDescriptorWrite(BluetoothGatt g,
                                      BluetoothGattDescriptor descriptor,
                                      int status) {
            // Запись CCCD (включение notify) закончилась — только теперь можно
            // писать в характеристику: параллельные операции GATT не проходят.
            sendCurrentState();
        }

        // Без @Override намеренно: в SDK 33+ эти двухаргументные перегрузки
        // удалены из BluetoothGattCallback, но на Android 11/12 фреймворк
        // вызывает именно их (поиск метода идёт по сигнатуре). Без них на
        // старых версиях не сработает ни включение notify, ни очередь записи.
        public void onDescriptorWrite(BluetoothGatt g,
                                      BluetoothGattDescriptor descriptor) {
            sendCurrentState();
        }

        @Override
        public void onCharacteristicWrite(BluetoothGatt g,
                                          BluetoothGattCharacteristic characteristic,
                                          int status) {
            flushPending();
        }

        // Без @Override — см. комментарий у onDescriptorWrite: в SDK 33+
        // двухаргументной перегрузки нет, но Android 11/12 вызывает её.
        public void onCharacteristicWrite(BluetoothGatt g,
                                          BluetoothGattCharacteristic characteristic) {
            flushPending();
        }

        @Override
        public void onCharacteristicChanged(BluetoothGatt g,
                                            BluetoothGattCharacteristic characteristic,
                                            byte[] value) {
            handleIncoming(value);
        }

        @Override
        public void onCharacteristicChanged(BluetoothGatt g,
                                            BluetoothGattCharacteristic characteristic) {
            // Старый API (Android 12 и ниже) — значение лежит в самой характеристике.
            handleIncoming(characteristic.getValue());
        }
    };

    private void enableNotify(BluetoothGatt g, BluetoothGattCharacteristic ch) {
        try {
            g.setCharacteristicNotification(ch, true);
            BluetoothGattDescriptor cccd = ch.getDescriptor(UUID_CCCD);
            if (cccd == null) return;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                g.writeDescriptor(cccd, BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE);
            } else {
                cccd.setValue(BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE);
                g.writeDescriptor(cccd);
            }
        } catch (Exception e) {
            Log.e(TAG, "enableNotify: " + e.getMessage());
        }
    }

    /** Пришло от пульта. */
    private void handleIncoming(byte[] data) {
        if (data == null || data.length == 0) return;
        String s = new String(data, UTF8).trim();
        if (s.isEmpty()) return;
        Log.i(TAG, "от пульта: " + s);
        if (s.toUpperCase().startsWith("ACK")) {
            onRemoteButton();
        }
    }

    /** Нажата кнопка пульта: снять текущую тревогу. */
    private void onRemoteButton() {
        Context ctx = getApplicationContext();
        int id = AsutpAlarmPlugin.activeAlarmId(ctx);
        if (id > 0) {
            // Ровно тот же broadcast, что шлёт кнопка «ПРИНЯТО» на уведомлении:
            // дальше сработает уже готовый механизм (гашение звука, снятие
            // уведомления, закрытие веб-оверлея).
            Intent ack = new Intent(ctx, AsutpAlarmReceiver.class);
            ack.setAction(AsutpAlarmReceiver.ACTION_ACK);
            ack.putExtra(AsutpAlarmReceiver.EXTRA_ID, id);
            String payload = AsutpAlarmPlugin.activeAlarmPayload(ctx);
            if (payload != null) ack.putExtra(AsutpAlarmReceiver.EXTRA_PAYLOAD, payload);
            ctx.sendBroadcast(ack);
            // Ответ «OK» пришлёт ресивер в ветке ACTION_ACK.
        } else {
            // Тревоги нет — просто подтверждаем пульту, что команда принята.
            send("OK\n");
        }
    }

    /** Написать в пульт. */
    private void send(String text) {
        if (text == null || text.isEmpty()) return;
        BluetoothGatt g = gatt;
        BluetoothGattCharacteristic ch = chrRx;
        // Связи нет — отправим при подключении (см. sendCurrentState).
        if (g == null || ch == null) return;
        // Запись уже идёт — вторая параллельно не пройдёт, откладываем.
        if (writeInFlight) {
            pendingWrite = text;
            return;
        }
        try {
            byte[] data = text.getBytes(UTF8);
            boolean ok;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                int status = g.writeCharacteristic(ch, data,
                        BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT);
                ok = (status == android.bluetooth.BluetoothStatusCodes.SUCCESS);
            } else {
                ch.setValue(data);
                ok = g.writeCharacteristic(ch);
            }
            if (ok) {
                writeInFlight = true;
            } else {
                // GATT отказал — путь не должен остаться заблокированным.
                writeInFlight = false;
                Log.e(TAG, "запись в пульт отклонена");
            }
        } catch (Exception e) {
            writeInFlight = false;
            Log.e(TAG, "send: " + e.getMessage());
        }
    }

    /**
     * Состояние тревоги — по нему пульт понимает, мигать ему или нет.
     *
     * Берём из active_id (device-protected хранилище): он живёт и при перезапуске
     * процесса, в отличие от флага в оперативной памяти сервиса.
     */
    private void sendCurrentState() {
        int activeId = AsutpAlarmPlugin.activeAlarmId(this);
        // ALARM — тревога идёт, пульт мигает. OK — тревоги нет: пульт гасит своё
        // состояние (и даёт вспышку 400 мс — «связь поднялась, тревоги нет»).
        send(activeId > 0 ? "ALARM\n" : "OK\n");
    }

    /** Отправить отложенное, когда запись освободилась. */
    private void flushPending() {
        writeInFlight = false;
        if (pendingWrite == null) return;
        String next = pendingWrite;
        pendingWrite = null;
        send(next);
    }

    private void scheduleRetry() {
        if (stopping) return;
        handler.removeCallbacks(retryRunnable);
        handler.postDelayed(retryRunnable, retryDelayMs);
        // Пауза растёт: 5 с → 10 с → 15 с … и дальше не больше 15 с.
        //
        // Потолок в 15 с, а не в минуту: пока пульта нет, ждать минуту
        // неудобно — включили пульт, а он подхватился бы только через
        // минуту. Радио телефона всё равно не спит (сервис foreground),
        // так что экономить на попытках подключения нечего.
        retryDelayMs = Math.min(retryDelayMs * 2, 15000);
    }

    private void closeGatt() {
        try {
            if (gatt != null) {
                gatt.disconnect();
                gatt.close();
            }
        } catch (Exception e) {
            Log.e(TAG, "closeGatt: " + e.getMessage());
        }
        gatt = null;
    }

    // ---------- УВЕДОМЛЕНИЕ ----------

    private void updateNotification() {
        try {
            startForegroundCompat(buildNotification(connected));
        } catch (Exception e) {
            Log.e(TAG, "updateNotification: " + e.getMessage());
        }
    }

    private void startForegroundCompat(Notification n) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE);
        } else {
            startForeground(NOTIFICATION_ID, n);
        }
    }

    private Notification buildNotification(boolean isConnected) {
        String title = isConnected ? "Пульт подключён" : "Пульт не подключён";
        String body = mac.isEmpty() ? "MAC-адрес не задан" : mac;
        if (!lastError.isEmpty()) body = body + " · " + lastError;

        NotificationCompat.Builder b = new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_asutp)
                .setContentTitle(title)
                .setContentText(body)
                .setOngoing(true)
                .setSilent(true)
                .setShowWhen(false)
                .setCategory(NotificationCompat.CATEGORY_SERVICE)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setPriority(NotificationCompat.PRIORITY_LOW);

        // Тап по строке открывает приложение. Только NEW_TASK | SINGLE_TOP:
        // MainActivity с launchMode="singleTask" и CLEAR_TOP пересоздавалась бы —
        // WebView грузился заново, и страница перезагружалась вместе с
        // набранным текстом.
        try {
            Intent open = new Intent(this, MainActivity.class);
            open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            PendingIntent pi = PendingIntent.getActivity(this, 0, open,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            b.setContentIntent(pi);
        } catch (Exception e) {
            Log.e(TAG, "contentIntent: " + e.getMessage());
        }
        return b.build();
    }

    /** Канал уведомлений пульта: тихий, без звука. */
    public static void ensureChannel(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        try {
            NotificationManager nm =
                    (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            NotificationChannel ch = new NotificationChannel(
                    CHANNEL_ID, "Bluetooth-пульт", NotificationManager.IMPORTANCE_LOW);
            ch.setDescription("Состояние связи с пультом тревоги");
            ch.setSound(null, null);
            ch.enableVibration(false);
            ch.setShowBadge(false);
            ch.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            nm.createNotificationChannel(ch);
        } catch (Exception e) {
            Log.e(TAG, "ensureChannel: " + e.getMessage());
        }
    }

    /**
     * Выдано ли разрешение на Bluetooth.
     *
     * На Android 12+ это BLUETOOTH_CONNECT (выдаёт пользователь), на 11 и ниже —
     * BLUETOOTH, он даётся при установке.
     */
    static boolean hasBluetoothPermission(Context ctx) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                return ctx.checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT)
                        == PackageManager.PERMISSION_GRANTED;
            }
            return ctx.checkSelfPermission(Manifest.permission.BLUETOOTH)
                    == PackageManager.PERMISSION_GRANTED;
        } catch (Exception e) {
            return false;
        }
    }

    // ---------- СТАТИЧЕСКИЕ ВЫЗОВЫ ----------

    /** Сообщить пульту: загорелась тревога (красный мигающий + вибрация). */
    public static void notifyAlarm(Context ctx) {
        AsutpBleService s = instance;
        if (s == null) return;
        s.send("ALARM\n");
    }

    /** Сообщить пульту: тревога снята (зелёный, вибрация стоп). */
    public static void notifyOk(Context ctx) {
        AsutpBleService s = instance;
        if (s == null) return;
        s.send("OK\n");
    }

    /**
     * Проверка связи: пишем «OK» — пульт должен мигнуть зелёным.
     * @return дошло ли сообщение (то есть пульт подключён).
     */
    public static boolean test() {
        AsutpBleService s = instance;
        if (s == null || s.gatt == null || s.chrRx == null) return false;
        s.send("OK\n");
        return true;
    }
}
