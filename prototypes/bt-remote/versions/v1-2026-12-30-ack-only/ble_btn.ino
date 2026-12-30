const uint8_t PIN_BTN = 2;
const uint8_t PIN_LED = 13;

bool lastBtn = HIGH;
unsigned long lastMs = 0;
String rxBuf;

void setup() {
  pinMode(PIN_BTN, INPUT_PULLUP);
  pinMode(PIN_LED, OUTPUT);
  Serial.begin(9600);
}

void loop() {
  bool btn = digitalRead(PIN_BTN);
  if (btn == LOW && lastBtn == HIGH && (millis() - lastMs > 200)) {
    lastMs = millis();
    Serial.print("ACK\n");
    digitalWrite(PIN_LED, HIGH);
    delay(60);
    digitalWrite(PIN_LED, LOW);
  }
  lastBtn = btn;

  while (Serial.available()) {
    char c = (char)Serial.read();
    if (c == '\n' || c == '\r') {
      if (rxBuf == "OK") {
        digitalWrite(PIN_LED, HIGH);
        delay(350);
        digitalWrite(PIN_LED, LOW);
      }
      rxBuf = "";
    } else if (rxBuf.length() < 16) {
      rxBuf += c;
    }
  }
}
