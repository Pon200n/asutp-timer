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
     * Ключ тревоги, для которой установлен запрет.
     *
     * Ключ — это id + время срабатывания (см. key()). Одного id мало: id
     * тревоги — номер события внутри смены (11, 31, 41…), и он ПОВТОРЯЕТСЯ от
     * смены к смене. Две разные тревоги с одинаковым id (конец первой смены и
     * конец второй) — разные экземпляры, и запрет от первой не должен глушить
     * вторую: из-за этого вся вторая смена подряд проходила в тишине.
     *
     * Теперь запрет помнит конкретный экземпляр: снять его может только
     * ДРУГАЯ тревога. Тот же экземпляр, доставленный повторно (будильник
     * сработал после перезагрузки телефона), запрет НЕ снимает.
     */
    private static String suppressedKey = null;

    /**
     * Ключ тревоги, которой принадлежит зуммер.
     *
     * Пока зуммер играет, он «принадлежит» той тревоге, что его запустила.
     * Если придёт более новая тревога, она перехватит зуммер — и отложенный
     * «пуск зуммера через N секунд» от СТАРОЙ тревоги не должен включить его
     * поверх новой (это был дефект «две одновременно звучат»).
     */
    private static String ownerKey = null;

    /**
     * Ключ тревоги: id + время срабатывания.
     *
     * @param alertId id тревоги (номер события в смене)
     * @param atMs    время срабатывания в миллисекундах epoch
     */
    public static String key(int alertId, long atMs) {
        return alertId + "@" + atMs;
    }

    /** Запретить запуск зуммера (тревога подтверждена). */
    public static synchronized void suppress(String key) {
        suppressed = true;
        suppressedKey = key;
    }

    /**
     * Новая тревога: запрет от неё снят, зуммер принадлежит ей.
     *
     * @param key ключ пришедшей тревоги: запрет снимается, только если это
     *            ДРУГАЯ тревога, а не тот же экземпляр, что уже подтвердили.
     */
    public static synchronized void reset(String key) {
        if (suppressed && key != null && key.equals(suppressedKey)) {
            // Это тот же экземпляр тревоги, его уже подтвердили — запрет остаётся.
            return;
        }
        suppressed = false;
        suppressedKey = null;
        // Зуммер переходит к новой тревоге. Без этой строки ownerKey навсегда
        // остался бы на первой тревоге, и start() не дал бы включить зуммер
        // больше ни разу (дефект «зуммер звучит только у первой тревоги»).
        ownerKey = key;
    }

    /**
     * Запустить бесконечный цикл зуммера и вибрации (до подтверждения).
     *
     * @param key ключ тревоги, которой принадлежит зуммер: если зуммер уже
     *            перехватила более новая тревога, не запускаем.
     */
    public static synchronized void start(Context ctx, String key) {
        if (player != null) return;   // уже играет — не перезапускаем
        if (suppressed) return;        // тревога уже подтверждена — не включаем
        if (ownerKey != null && !ownerKey.equals(key)) {
            // Зуммер принадлежит более новой тревоге — эту не перебиваем.
            return;
        }
        ownerKey = key;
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
