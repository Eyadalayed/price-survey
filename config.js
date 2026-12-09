// Paste your Google Apps Script Web app URL here (ends with /exec)
window.APP_CONFIG = {
  API_URL: 'https://script.google.com/macros/s/AKfycbx0evUPHEFHHfZ7_Pta0JuM6vT6fdwlPphetq2Ev3ISmdEpEjRABZFCRdi45Ygo9KI66g/exec'
};
// Layout auto-fill stays off until tag-anchored matching is ready (positions are still recorded).
window.APP_CONFIG.LAYOUT_AUTOFILL = false;
// Tag reader: 'paddle' = PaddleOCR (English + Arabic models, files in vendor/paddle), 'tesseract' = the earlier reader.
window.APP_CONFIG.READER = 'paddle';
// Quick mode (the collector only takes photos; the app reads them in the background and saves them as read, no questions).
// The mode a phone starts in until the collector picks one with the switch: true = quick, false = checked.
window.APP_CONFIG.QUICK_MODE_DEFAULT = true;
// Longest App read text the server keeps (apps-script/Code.gs cuts the cell here); quick mode drops its text lines first.
window.APP_CONFIG.APP_READ_MAX = 45000;
// Quick mode: after a failed pass (the reader did not start, or the phone could not store the entry) the photos stay
// stored and the reading is tried again after QUICK_RETRY_MS, up to QUICK_RETRY_MAX failed passes in a row; after that
// it is tried again when the app is opened or shown again.
window.APP_CONFIG.QUICK_RETRY_MS = 30000;
window.APP_CONFIG.QUICK_RETRY_MAX = 5;
// Our tag-parts model: its settings file (names the model file; sw.js stores both for offline use).
window.APP_CONFIG.MODEL = 'vendor/model/model.json';
// Camera: back from the phone's camera app with no photo after this many ms = the photo did not arrive; the collector
// is told to take it again and the miss goes in the next entry's App read (camMiss).
window.APP_CONFIG.CAMERA_WAIT_MS = 5000;
