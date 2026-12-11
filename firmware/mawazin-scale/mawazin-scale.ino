// Mawazin Bluetooth scale for ESP32 + HX711 load cell amplifier.
//
// Protocol (must match dist/scale.js):
//   Service  6d617a69-6e00-4000-8000-5ca1e0000000
//   Reading  ...0001  notify, 5 bytes: int32 little-endian net grams, uint8 flags
//                     flags bit0 = overload, bit1 = sensor fault
//   Control  ...0002  write, 1 byte: 0x01 = tare
//
// Libraries (Arduino Library Manager): "HX711" by Bogdan Necula, "NimBLE-Arduino" 2.x by h2zero.
// Serial monitor at 115200 baud: t = tare, c <grams> = calibrate with a known weight, r = raw reading.

#include <Arduino.h>
#include <HX711.h>
#include <NimBLEDevice.h>
#include <Preferences.h>

// ---- Wiring and limits: adjust to your build ----
constexpr int HX711_DOUT_PIN = 16;
constexpr int HX711_SCK_PIN = 4;
constexpr long CAPACITY_GRAMS = 20000;      // Rated load of the cell, and the app's 20 kg limit.
constexpr uint32_t NOTIFY_INTERVAL_MS = 100;
constexpr uint32_t SENSOR_TIMEOUT_MS = 1000;
constexpr int SAMPLE_WINDOW = 5;            // Median of the last readings removes single spikes.

static const char *SERVICE_UUID = "6d617a69-6e00-4000-8000-5ca1e0000000";
static const char *READING_UUID = "6d617a69-6e00-4000-8000-5ca1e0000001";
static const char *CONTROL_UUID = "6d617a69-6e00-4000-8000-5ca1e0000002";
constexpr uint8_t COMMAND_TARE = 0x01;
constexpr uint8_t FLAG_OVERLOAD = 0x01;
constexpr uint8_t FLAG_SENSOR_FAULT = 0x02;

HX711 loadCell;
Preferences prefs;
NimBLECharacteristic *readingChar = nullptr;

long tareOffset = 0;               // Raw value with an empty platform.
float countsPerGram = 420.0f;      // Placeholder until calibrated with a known weight.
long samples[SAMPLE_WINDOW];
int sampleCount = 0, sampleNext = 0;
uint32_t lastSampleAt = 0, lastNotifyAt = 0;
volatile bool tareRequested = false;

long medianRaw() {
  long sorted[SAMPLE_WINDOW];
  memcpy(sorted, samples, sizeof(long) * sampleCount);
  for (int i = 1; i < sampleCount; i++)
    for (int j = i; j > 0 && sorted[j - 1] > sorted[j]; j--) { long t = sorted[j]; sorted[j] = sorted[j - 1]; sorted[j - 1] = t; }
  return sorted[sampleCount / 2];
}

long netGrams() {
  if (sampleCount == 0) return 0;
  return lroundf((medianRaw() - tareOffset) / countsPerGram);
}

void saveCalibration() {
  prefs.putLong("offset", tareOffset);
  prefs.putFloat("cpg", countsPerGram);
}

void tare() {
  if (sampleCount == 0) return;
  tareOffset = medianRaw();
  saveCalibration();
  Serial.println("Tared.");
}

void calibrate(float knownGrams) {
  if (sampleCount == 0 || knownGrams <= 0) { Serial.println("Calibration needs readings and a positive weight."); return; }
  float counts = (float)(medianRaw() - tareOffset);
  if (fabsf(counts) < 1000) { Serial.println("Load too small to calibrate. Put the known weight on the platform."); return; }
  countsPerGram = counts / knownGrams;
  saveCalibration();
  Serial.printf("Calibrated: %.3f counts per gram.\n", countsPerGram);
}

class ControlCallbacks : public NimBLECharacteristicCallbacks {
  void onWrite(NimBLECharacteristic *characteristic, NimBLEConnInfo &connInfo) override {
    NimBLEAttValue value = characteristic->getValue();
    if (value.size() >= 1 && value[0] == COMMAND_TARE) tareRequested = true;  // Handled in loop(), off the BLE task.
  }
};

void setupBle() {
  uint8_t mac[6];
  esp_read_mac(mac, ESP_MAC_BT);
  char name[20];
  snprintf(name, sizeof(name), "Mawazin-%02X%02X", mac[4], mac[5]);

  NimBLEDevice::init(name);
  NimBLEServer *server = NimBLEDevice::createServer();
  server->advertiseOnDisconnect(true);
  NimBLEService *service = server->createService(SERVICE_UUID);
  readingChar = service->createCharacteristic(READING_UUID, NIMBLE_PROPERTY::READ | NIMBLE_PROPERTY::NOTIFY);
  NimBLECharacteristic *control = service->createCharacteristic(CONTROL_UUID, NIMBLE_PROPERTY::WRITE);
  control->setCallbacks(new ControlCallbacks());
  service->start();

  NimBLEAdvertising *advertising = NimBLEDevice::getAdvertising();
  advertising->addServiceUUID(SERVICE_UUID);
  advertising->setName(name);
  advertising->enableScanResponse(true);
  advertising->start();
  Serial.printf("Advertising as %s\n", name);
}

void setup() {
  Serial.begin(115200);
  prefs.begin("mawazin", false);
  tareOffset = prefs.getLong("offset", 0);
  countsPerGram = prefs.getFloat("cpg", countsPerGram);
  loadCell.begin(HX711_DOUT_PIN, HX711_SCK_PIN);
  setupBle();
}

void handleSerial() {
  if (!Serial.available()) return;
  String line = Serial.readStringUntil('\n');
  line.trim();
  if (line == "t") tare();
  else if (line.startsWith("c ")) calibrate(line.substring(2).toFloat());
  else if (line == "r") Serial.printf("raw=%ld offset=%ld cpg=%.3f net=%ld g\n", sampleCount ? medianRaw() : 0L, tareOffset, countsPerGram, netGrams());
}

void loop() {
  uint32_t now = millis();
  if (loadCell.is_ready()) {
    samples[sampleNext] = loadCell.read();
    sampleNext = (sampleNext + 1) % SAMPLE_WINDOW;
    if (sampleCount < SAMPLE_WINDOW) sampleCount++;
    lastSampleAt = now;
  }
  if (tareRequested) { tareRequested = false; tare(); }
  handleSerial();

  if (now - lastNotifyAt >= NOTIFY_INTERVAL_MS) {
    lastNotifyAt = now;
    long grams = netGrams();
    uint8_t flags = 0;
    if (sampleCount == 0 || now - lastSampleAt > SENSOR_TIMEOUT_MS) flags |= FLAG_SENSOR_FAULT;
    if (grams > CAPACITY_GRAMS) flags |= FLAG_OVERLOAD;
    uint8_t packet[5];
    int32_t value = (int32_t)grams;
    memcpy(packet, &value, 4);  // ESP32 is little-endian, as the protocol requires.
    packet[4] = flags;
    readingChar->setValue(packet, sizeof(packet));
    readingChar->notify();
  }
  delay(5);
}
