package com.asutp.timer;

import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioManager;
import android.media.MediaPlayer;
import android.os.Build;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.util.Log;

/**
 * Нативный звук тревоги.
 *
 * MediaPlayer с USAGE_ALARM — звучит в обход беззвучного режима телефона
 * (в отличие от звука уведомления, который играет по STREAM_NOTIFICATION).
 * Вибрация системная, от громкости звонка не зависит.
 */
public class AlarmSound {

    private static final String TAG = "AsutpAlarm";

    private static MediaPlayer player;
    private static Vibrator vibrator;

    /**
     * Тревога подтверждена — зуммер запускаться не должен.
     * Нужно, потому что зуммер стартует по окончании голоса: если подтвердить
     * тревогу, пока голос ещё идёт, зуммер включился бы уже после подтверждения.
     */
    private static boolean suppressed = false;

    /**
     * id тревоги, для которой установлен запрет.
     *
     * Запрет раньше был просто флагом, и это давало дефект: приходит ПАРА
     * тревог («конец операции» + «начало следующей»), и если подтверждение
     * приходило между ними, вторая тревога сбрасывала запрет своим reset() —
     * и зуммер снова включался (через голос или через 7-секундную страховку),
     * то есть звук возвращался уже после подтверждения.
     *
     * Теперь запрет помнит id: сбросить его может только тревога с ДРУГИМ id.
     */
    private static int suppressedId = -1;

    /** Запретить запуск зуммера (тревога подтверждена). */
    public static synchronized void suppress() {
        suppress(-1);
    }

    /** Запретить запуск зуммера для конкретной тревоги. */
    public static synchronized void suppress(int alertId) {
        suppressed = true;
        suppressedId = alertId;
    }

    /**
     * Сбросить запрет — пришла новая тревога.
     *
     * @param alertId id пришедшей тревоги: запрет снимается, только если это
     *               ДРУГАЯ тревога, а не та, что уже подтверждена.
     */
    public static synchronized void reset(int alertId) {
        if (suppressed && suppressedId >= 0 && suppressedId == alertId) {
            // Это та же тревога, которую уже подтвердили — запрет остаётся.
            return;
        }
        suppressed = false;
        suppressedId = -1;
    }

    /** Сбросить запрет без id (прежнее поведение). */
    public static synchronized void reset() {
        reset(-1);
    }

    /**
     * id тревоги, которой принадлежит зуммер.
     *
     * Пока зуммер играет, он «принадлежит» той тревоге, что его запустила.
     * Если придёт более новая тревога, она перехватит зуммер — и отложенный
     * «пуск зуммера через N секунд» от СТАРОЙ тревоги не должен включить его
     * поверх новой (это был дефект «две одновременно звучат»).
     */
    private static int ownerId = -1;

    /**
     * Запустить бесконечный цикл зуммера и вибрации (до подтверждения).
     *
     * @param alertId id тревоги, которой принадлежит зуммер: если зуммер уже
     *               перехватила более новая тревога, не запускаем.
     */
    public static synchronized void start(Context ctx, int alertId) {
        if (player != null) return;   // уже играет — не перезапускаем
        if (suppressed) return;        // тревога уже подтверждена — не включаем
        if (ownerId >= 0 && ownerId != alertId) {
            // Зуммер принадлежит более новой тревоге — эту не перебиваем.
            return;
        }
        ownerId = alertId;
        stop(ctx);
        try {
            AudioAttributes attrs = new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_ALARM)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build();
            player = MediaPlayer.create(ctx, R.raw.asutp_alarm_loop, attrs,
                    AudioManager.AUDIO_SESSION_ID_GENERATE);
            if (player != null) {
                player.setLooping(true);
                player.start();
            }
        } catch (Exception e) {
            Log.e(TAG, "не удалось запустить звук: " + e.getMessage());
        }

        try {
            vibrator = (Vibrator) ctx.getSystemService(Context.VIBRATOR_SERVICE);
            if (vibrator != null && vibrator.hasVibrator()) {
                long[] pattern = {0, 600, 250, 600, 250, 900};
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    vibrator.vibrate(VibrationEffect.createWaveform(pattern, 0));
                } else {
                    vibrator.vibrate(pattern, 0);
                }
            }
        } catch (Exception e) {
            Log.e(TAG, "не удалось запустить вибрацию: " + e.getMessage());
        }
    }

    /** Остановить звук и вибрацию. */
    public static synchronized void stop(Context ctx) {
        try {
            if (player != null) {
                if (player.isPlaying()) player.stop();
                player.release();
                player = null;
            }
        } catch (Exception e) {
            Log.e(TAG, "ошибка остановки звука: " + e.getMessage());
        }
        try {
            if (vibrator != null) {
                vibrator.cancel();
                vibrator = null;
            }
        } catch (Exception e) {
            Log.e(TAG, "ошибка остановки вибрации: " + e.getMessage());
        }
    }

    public static synchronized boolean isPlaying() {
        return player != null;
    }
}
