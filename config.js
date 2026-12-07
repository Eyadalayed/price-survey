// Paste your Google Apps Script Web app URL here (ends with /exec)
window.APP_CONFIG = {
  API_URL: 'https://script.google.com/macros/s/AKfycbx0evUPHEFHHfZ7_Pta0JuM6vT6fdwlPphetq2Ev3ISmdEpEjRABZFCRdi45Ygo9KI66g/exec'
};
// Layout auto-fill stays off until tag-anchored matching is ready (positions are still recorded).
window.APP_CONFIG.LAYOUT_AUTOFILL = false;
// Tag reader: 'paddle' = PaddleOCR (English + Arabic models, files in vendor/paddle), 'tesseract' = the earlier reader.
window.APP_CONFIG.READER = 'paddle';
