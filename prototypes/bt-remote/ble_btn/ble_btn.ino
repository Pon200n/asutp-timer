/*
 * Пульт тревоги ASUTP Timer — Arduino Nano + HM-10 (BLE).
 *
 * Протокол — строки с '\n' в конце:
 *   пульт → телефон : "ACK"   — нажата кнопка: снять тревогу
 *   телефон → пульт : "ALARM" — тревога загорелась: красный мигает + вибрация
 *   телефон → пульт : "OK"    — тревога снята: зелёный, вибрация прекращается
 *
 * Пины:
 *   D2  — кнопка (второй вывод на землю, INPUT_PULLUP)
 *   D13 — встроенный светодиод: короткая вспышка на любое событие,
 *         чтобы было видно подтверждение даже без дополнительных светодиодов
 *   D4  — красный светодиод (не обязателен)
 *   D5  — зелёный светодиод (не обязателен)
 *   D3  — вибромодуль (не обязателен)
 *
 * Схема подключения HM-10 (3.3 В!):
 *   HM-10 VCC → 5V (VIN Arduino)      HM-10 GND → GND Arduino
 *   HM-10 TXD → RX0 (D0) Arduino      Arduino TX1 (D1) → [1 кОм / 2 кОм] → HM-10 RXD
 *   Делитель обязателен: RX модуля 3.3 В, а TX Arduino — 5 В.
 *
 * Прошивка:
 *   arduino-cli compile --fqbn arduino:avr:1.8.8 --port COM5 ble_btn.ino
 *   arduino-cli upload  --fqbn arduino:avr:1.8.8 --port COM5 ble_btn.ino
 */
const uint8_t PIN_BTN = 2;
const uint8_t PIN_LED = 13;   // встроенный светодиод Nano
const uint8_t PIN_RED = 4;    // красный (не обязателен)
const uint8_t PIN_GRN = 5;    // зелёный (не обязателен)
const uint8_t PIN_VIB = 3;    // вибромодуль (не обязателен)

bool lastBtn = HIGH;
unsigned long lastBtnMs = 0;
unsigned long lastBlinkMs = 0;
unsigned long vibUntilMs = 0;
unsigned long greenUntilMs = 0;
bool blinkOn = false;
bool alarmOn = false;
String rxBuf;

void setup() {
  pinMode(PIN_BTN, INPUT_PULLUP);
  pinMode(PIN_LED, OUTPUT);
  pinMode(PIN_RED, OUTPUT);
  pinMode(PIN_GRN, OUTPUT);
  pinMode(PIN_VIB, OUTPUT);
  Serial.begin(9600);          // UART к HM-10
}

void loop() {
  // ---- Кнопка → телефон ----
  bool btn = digitalRead(PIN_BTN);
  if (btn == LOW && lastBtn == HIGH && (millis() - lastBtnMs > 200)) {
    lastBtnMs = millis();
    Serial.print("ACK\n");     // телефон снимет тревогу
    blinkBuiltIn();
  }
  lastBtn = btn;

  // ---- Телефон → пульт ----
  while (Serial.available()) {
    char c = (char)Serial.read();
    if (c == '\n' || c == '\r') {
      if (rxBuf == "ALARM") {
        alarmOn = true;
        digitalWrite(PIN_GRN, LOW);
        greenUntilMs = 0;
        vibUntilMs = millis() + 1500;   // короткая вибрация: «тревога»
        blinkBuiltIn();
      } else if (rxBuf == "OK") {
        alarmOn = false;
        digitalWrite(PIN_RED, LOW);
        digitalWrite(PIN_GRN, HIGH);
        greenUntilMs = millis() + 5000; // зелёный горит 5 с и гаснет
        vibUntilMs = 0;
        blinkBuiltIn();
      }
      rxBuf = "";
    } else if (rxBuf.length() < 16) {
      rxBuf += c;
    }
  }

  // ---- Красный мигает, пока тревога ----
  if (alarmOn && (millis() - lastBlinkMs > 500)) {
    lastBlinkMs = millis();
    blinkOn = !blinkOn;
    digitalWrite(PIN_RED, blinkOn ? HIGH : LOW);
  }

  // ---- Зелёный гаснет через 5 с ----
  if (greenUntilMs != 0 && (long)(millis() - greenUntilMs) >= 0) {
    greenUntilMs = 0;
    digitalWrite(PIN_GRN, LOW);
  }

  // ---- Вибрация (неблокирующая) ----
  if (vibUntilMs != 0) {
    if ((long)(millis() - vibUntilMs) >= 0) {
      vibUntilMs = 0;
      digitalWrite(PIN_VIB, LOW);
    } else {
      digitalWrite(PIN_VIB, HIGH);
    }
  }
}

// Короткая вспышка встроенного светодиода: команда принята.
void blinkBuiltIn() {
  digitalWrite(PIN_LED, HIGH);
  delay(60);
  digitalWrite(PIN_LED, LOW);
}
