package com.asutp.timer;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.util.Log;

import androidx.core.app.NotificationCompat;

import com.getcapacitor.JSObject;

import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Foreground Service с «Live-Bar» смены.
 *
 * В шторке и на экране блокировки показывает текущую операцию, обратный
 * отсчёт и полосу прогресса. Отсчёт ведёт система (setChronometerWhen +
 * setChronometerCountDown), поэтому обновлять уведомление каждую секунду
 * не нужно.
 *
 * Заодно держит процесс приложения живым во время смены: MIUI не выгружает
 * приложения с работающей foreground-службой.
 *
 * Шкалу прогресса сервис пересчитывает САМ, по своему таймеру. Это важно:
 * пока приложение на экране, Live-Bar обновляет JS (тикер в shift.js), но
 * стоит свернуть приложение — MIUI замораживает процесс вместе с WebView,
 * JS-тикер встаёт, и Live-Bar перестаёт обновляться (проверено на устройстве
 * 29.12: после ухода в фон вызовы updateLiveBar прекратились). Нативный
 * таймер foreground-сервиса от заморозки не зависит.
 */
public class AsutpLiveService extends Service {

    private static final String TAG = "AsutpLive";

    public static final String ACTION_UPDATE = "com.asutp.timer.LIVE_UPDATE";
    public static final String ACTION_STOP = "com.asutp.timer.LIVE_STOP";
    public static final String EXTRA_TITLE = "title";
    public static final String EXTRA_BODY = "body";
    public static final String EXTRA_END = "endMs";
    public static final String EXTRA_START = "startMs";
    public static final String EXTRA_PROGRESS = "progress";
    public static final String EXTRA_TOTAL = "total";

    public static final int NOTIFICATION_ID = 4242;
    public static final String CHANNEL_ID = "asutp_service";

    /** Как часто пересчитываем шкалу, пока идёт операция. */
    private static final long TICK_MS = 5000L;

    // Состояние Live-Bar — чтобы перерисовывать уведомление без JS.
    private String barTitle = "";
    private String barBody = "";
    private long endMs = 0;
    private long startMs = 0;
    private int progress = 0;

    /**
     * Операции смены ({label, startMs, endMs}) — их присылает JS при
     * построении расписания. По ним сервис САМ выбирает текущую операцию и
     * двигает шкалу: когда приложение в фоне, MIUI замораживает процесс вместе
     * с WebView, JS-тикер встаёт, и Live-Bar без этого уезжал бы в минус
     * (счётчик от прошлой операции) и переставал бы обновляться.
     */
    private JSONArray ops = null;

    private final Handler handler = new Handler(Looper.getMainLooper());

    private final Runnable ticker = new Runnable() {
        @Override
        public void run() {
            updateProgress();
            handler.postDelayed(this, TICK_MS);
        }
    };

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        try {
            if (intent != null && ACTION_STOP.equals(intent.getAction())) {
                handler.removeCallbacks(ticker);
                stopForeground(true);
                stopSelf();
                return START_NOT_STICKY;
            }

            if (intent != null && ACTION_UPDATE.equals(intent.getAction())) {
                barTitle = intent.getStringExtra(EXTRA_TITLE);
                barBody = intent.getStringExtra(EXTRA_BODY);
                endMs = intent.getLongExtra(EXTRA_END, 0L);
                startMs = intent.getLongExtra(EXTRA_START, 0L);
                progress = intent.getIntExtra(EXTRA_PROGRESS, 0);
            } else if (intent == null) {
                // Сервис подняла система после START_STICKY — интента нет,
                // берём последнее сохранённое состояние, иначе в шторке
                // появилась бы пустая строка.
                restoreSavedState();
            }

            ensureChannel(this);
            loadOps();
            startForegroundCompat(build());

            handler.removeCallbacks(ticker);
            handler.postDelayed(ticker, TICK_MS);
        } catch (Exception e) {
            Log.e(TAG, "onStartCommand: " + e.getMessage());
        }
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        handler.removeCallbacks(ticker);
        super.onDestroy();
    }

    /** Пересчитать шкалу и перерисовать уведомление. */
    private void updateProgress() {
        long now = System.currentTimeMillis();
        // Список операций перечитываем каждый раз: расписание могли изменить.
        loadOps();

        // Если знаем операции смены — ведём Live-Bar по ним, а не по тому,
        // что последний раз прислал JS (он мог прислать данные прошлой
        // операции, а счётчик от неё ушёл бы в минус).
        JSONObject op = currentOp(now);
        if (op != null) {
            barBody = op.optString("label", barBody);
            long s = op.optLong("startMs", 0L);
            long e = op.optLong("endMs", 0L);
            if (e > s) {
                startMs = s;
                endMs = e;
                long p = (now - s) * 100L / (e - s);
                progress = (int) Math.max(0, Math.min(100, p));
            }
            barTitle = "СМЕНА АКТИВНА";
        } else if (ops != null && ops.length() > 0) {
            // Операций больше нет — смена закончилась.
            barTitle = "ЗАВЕРШЕНА";
            barBody = "Все операции выполнены";
            endMs = 0;
            progress = 100;
        } else if (startMs > 0 && endMs > startMs) {
            long p = (now - startMs) * 100L / (endMs - startMs);
            progress = (int) Math.max(0, Math.min(100, p));
        }

        try {
            startForegroundCompat(build());
        } catch (Exception e) {
            Log.e(TAG, "updateProgress: " + e.getMessage());
        }
    }

    /** Загрузить список операций смены (если JS его прислал). */
    private void loadOps() {
        try {
            ops = AsutpAlarmPlugin.savedLiveOps(this);
        } catch (Exception e) {
            ops = null;
        }
    }

    /**
     * Операция, которая идёт сейчас. Если такой нет — ближайшая следующая
     * (пока ждём её начала, отсчёт всё равно должен идти).
     */
    private JSONObject currentOp(long now) {
        if (ops == null) return null;
        JSONObject next = null;
        for (int i = 0; i < ops.length(); i++) {
            JSONObject o = ops.optJSONObject(i);
            if (o == null) continue;
            long s = o.optLong("startMs", 0L);
            long e = o.optLong("endMs", 0L);
            if (now >= s && now < e) return o;
            if (s > now && next == null) next = o;
        }
        return next;
    }

    /** Состояние Live-Bar, сохранённое при последнем обновлении из JS. */
    private void restoreSavedState() {
        try {
            JSObject live = AsutpAlarmPlugin.savedLive(this);
            if (live == null) return;
            barTitle = live.optString("title", "");
            barBody = live.optString("body", "");
            endMs = live.optLong("endMs", 0L);
            startMs = live.optLong("startMs", 0L);
            progress = live.optInt("progress", 0);
        } catch (Exception e) {
            Log.e(TAG, "restoreSavedState: " + e.getMessage());
        }
    }

    private void startForegroundCompat(Notification n) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
        } else {
            startForeground(NOTIFICATION_ID, n);
        }
    }

    private Notification build() {
        NotificationCompat.Builder b = new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_asutp)
                .setContentTitle(barTitle)
                .setContentText(barBody)
                .setOngoing(true)
                .setSilent(true)
                .setShowWhen(false)
                .setCategory(NotificationCompat.CATEGORY_PROGRESS)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setPriority(NotificationCompat.PRIORITY_LOW);

        // Тап по строке Live-Bar открывает приложение. Без contentIntent
        // уведомление «некликабельно» — тап ничего не делал.
        //
        // Только NEW_TASK | SINGLE_TOP, без CLEAR_TOP: у MainActivity
        // launchMode="singleTask", а CLEAR_TOP приводит к пересозданию
        // Activity — BridgeActivity заново грузит WebView, и страница
        // перезагружается вместе с набранным текстом.
        try {
            Intent open = new Intent(this, MainActivity.class);
            open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            PendingIntent pi = PendingIntent.getActivity(this, 0, open,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            b.setContentIntent(pi);
        } catch (Exception e) {
            Log.e(TAG, "contentIntent: " + e.getMessage());
        }

        // Отсчёт идёт анимированным (система считает до when сама), а полоса
        // прогресса — наш: её перерисовывает сервис, когда приложение в фоне.
        if (endMs > 0) {
            b.setWhen(endMs)
                    .setUsesChronometer(true)
                    .setChronometerCountDown(true);
        }
        b.setProgress(100, Math.max(0, Math.min(100, progress)), false);

        return b.build();
    }

    /** Канал Live-Bar: без звука, но виден в шторке и на блокировке. */
    public static void ensureChannel(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        try {
            NotificationManager nm =
                    (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            NotificationChannel ch = new NotificationChannel(
                    CHANNEL_ID, "Смена АСУТП", NotificationManager.IMPORTANCE_DEFAULT);
            ch.setDescription("Текущая операция, обратный отсчёт и прогресс");
            ch.setSound(null, null);
            ch.enableVibration(false);
            ch.setShowBadge(false);
            ch.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            nm.createNotificationChannel(ch);
        } catch (Exception e) {
            Log.e(TAG, "ensureChannel: " + e.getMessage());
        }
    }
}
