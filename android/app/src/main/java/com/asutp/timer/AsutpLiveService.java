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
import android.os.IBinder;
import android.util.Log;

import androidx.core.app.NotificationCompat;

/**
 * Foreground Service с «Live-Bar» смены.
 *
 * В шторке и на экране блокировки показывает текущую операцию, обратный
 * отсчёт и полосу прогресса. Отсчёт ведёт система (setChronometerWhen +
 * setChronometerCountDown), поэтому обновлять уведомление каждую секунду
 * не нужно — только при смене операции.
 *
 * Заодно держит процесс приложения живым во время смены: MIUI не выгружает
 * приложения с работающей foreground-службой.
 */
public class AsutpLiveService extends Service {

    private static final String TAG = "AsutpLive";

    public static final String ACTION_UPDATE = "com.asutp.timer.LIVE_UPDATE";
    public static final String ACTION_STOP = "com.asutp.timer.LIVE_STOP";
    public static final String EXTRA_TITLE = "title";
    public static final String EXTRA_BODY = "body";
    public static final String EXTRA_END = "endMs";
    public static final String EXTRA_PROGRESS = "progress";
    public static final String EXTRA_TOTAL = "total";

    public static final int NOTIFICATION_ID = 4242;
    public static final String CHANNEL_ID = "asutp_service";

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        try {
            if (intent != null && ACTION_STOP.equals(intent.getAction())) {
                stopForeground(true);
                stopSelf();
                return START_NOT_STICKY;
            }

            ensureChannel(this);
            Notification n = build(intent);

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIFICATION_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
            } else {
                startForeground(NOTIFICATION_ID, n);
            }
        } catch (Exception e) {
            Log.e(TAG, "onStartCommand: " + e.getMessage());
        }
        return START_STICKY;
    }

    private Notification build(Intent intent) {
        String title = (intent == null) ? "" : intent.getStringExtra(EXTRA_TITLE);
        String body = (intent == null) ? "" : intent.getStringExtra(EXTRA_BODY);
        long endMs = (intent == null) ? 0L : intent.getLongExtra(EXTRA_END, 0L);
        int progress = (intent == null) ? 0 : intent.getIntExtra(EXTRA_PROGRESS, 0);
        int total = (intent == null) ? 100 : intent.getIntExtra(EXTRA_TOTAL, 100);

        NotificationCompat.Builder b = new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_asutp)
                .setContentTitle(title)
                .setContentText(body)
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

        // Отсчёт ведёт система: NotificationCompat показывает поле when
        // как секундомер, если включить setUsesChronometer.
        if (endMs > 0) {
            b.setWhen(endMs)
                    .setUsesChronometer(true)
                    .setChronometerCountDown(true);
        }

        // progress приходит в процентах (0..100) — шкала полосы тоже в процентах,
        // иначе полоса всегда пустая
        if (total > 0) {
            b.setProgress(100, Math.max(0, Math.min(100, progress)), false);
        }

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
