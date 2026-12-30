/*
 * Пульт тревоги ASUTP Timer — Arduino Uno/Nano + HM-10 (BLE).
 *
 * Протокол (UTF-8, разделитель '\n', 9600 бод):
 *   пульт -> телефон : "ACK\n"   — нажата кнопка снятия тревоги
 *   телефон -> пульт : "ALARM\n" — активна тревога (мигание D13 350/350 мс)
 *   телефон -> пульт : "OK\n"    — тревога снята (вспышка D13 400 мс, затем стоп)
 *
 * Пины:
 *   D2  — кнопка на GND (INPUT_PULLUP)
 *   D13 — встроенный светодиод: отклик нажатия (60 мс), тревога (350/350 мс),
 *         подтверждение OK (400 мс).
 *
 * Прошивка (Uno на COM6, на время upload сдёрнуть провод с RX0/D0):
 *   arduino-cli compile --fqbn arduino:avr:uno C:\tools\arduino\ble_btn
 *   arduino-cli upload -p COM6 --fqbn arduino:avr:uno C:\tools\arduino\ble_btn
 */
const uint8_t PIN_BTN = 2;
const uint8_t PIN_LED = 13;

const unsigned long BLINK_MS = 350;
const unsigned long BTN_FLASH_MS = 60;
const unsigned long OK_FLASH_MS = 400;

bool lastBtn = HIGH;
unsigned long lastBtnMs = 0;
unsigned long lastBlinkMs = 0;
unsigned long pulseUntilMs = 0;
bool blinkOn = false;
bool pulsing = false;
bool alarmOn = false;
String rxBuf;

void setup() {
  pinMode(PIN_BTN, INPUT_PULLUP);
  pinMode(PIN_LED, OUTPUT);
  digitalWrite(PIN_LED, LOW);
  Serial.begin(9600);
}

void loop() {
  unsigned long now = millis();

  bool btn = digitalRead(PIN_BTN);
  if (btn == LOW && lastBtn == HIGH && (now - lastBtnMs > 200)) {
    lastBtnMs = now;
    Serial.print("ACK\n");
    pulsing = true;
    pulseUntilMs = now + BTN_FLASH_MS;
  }
  lastBtn = btn;

  while (Serial.available()) {
    char c = (char)Serial.read();
    if (c == '\n' || c == '\r') {
      if (rxBuf == "ALARM") {
        alarmOn = true;
        blinkOn = true;
        lastBlinkMs = now;
      } else if (rxBuf == "OK") {
        alarmOn = false;
        blinkOn = false;
        pulsing = true;
        pulseUntilMs = now + OK_FLASH_MS;
      }
      rxBuf = "";
    } else if (rxBuf.length() < 16) {
      rxBuf += c;
    }
  }

  if (pulsing && (long)(now - pulseUntilMs) >= 0) {
    pulsing = false;
  }

  if (pulsing) {
    digitalWrite(PIN_LED, HIGH);
  } else if (alarmOn) {
    if (now - lastBlinkMs >= BLINK_MS) {
      lastBlinkMs = now;
      blinkOn = !blinkOn;
    }
    digitalWrite(PIN_LED, blinkOn ? HIGH : LOW);
  } else {
    digitalWrite(PIN_LED, LOW);
  }
}
