/**
 * CPL Loyalty CRM — Google Sheet ⇄ Supabase two-way sync
 * ---------------------------------------------------------------------------
 * วิธีติดตั้ง (ทำครั้งเดียว):
 *   1. เปิด Google Sheet นี้ → เมนู Extensions > Apps Script
 *   2. ลบโค้ดเดิมในไฟล์ Code.gs (ถ้ามี) แล้ววางโค้ดทั้งหมดนี้แทน แล้วกด Save (รูปแผ่นดิสก์)
 *   3. ที่แถบ dropdown ด้านบน (ข้างปุ่ม Run) เลือกฟังก์ชัน "setup" แล้วกด Run
 *      - ครั้งแรกจะมีหน้าต่างขอ authorize สิทธิ์ → กด Review permissions > เลือกบัญชี Google
 *        ของคุณ > กด Advanced > Go to ... (unsafe) > Allow
 *   4. เปลี่ยน dropdown เป็นฟังก์ชัน "createTriggers" แล้วกด Run อีกครั้ง
 *      (จะสร้างตัวจับเหตุการณ์แก้ไขชีตให้อัตโนมัติ)
 *   5. กดปุ่ม Deploy (มุมขวาบน) > New deployment
 *      - Select type (ไอคอนเฟือง) > Web app
 *      - Execute as: Me
 *      - Who has access: Anyone
 *      - กด Deploy แล้วกด Authorize access อีกครั้งถ้ามีถาม
 *   6. คัดลอก "Web app URL" ที่ได้ แล้วส่งกลับมาให้ Claude ในแชท
 *      (จะขึ้นต้นด้วย https://script.google.com/macros/s/.../exec)
 *
 * เมื่อให้ URL แล้ว ระบบจะเชื่อม 2 ทางสมบูรณ์:
 *   - แก้/เพิ่ม/ลบ ในชีต  → ขึ้นในระบบเว็บอัตโนมัติ
 *   - แก้/เพิ่ม/ลบ ในระบบเว็บ → ขึ้นในชีตอัตโนมัติ
 */

// ====================== ONE-TIME SETUP ======================

function setup() {
  var props = PropertiesService.getScriptProperties();
  props.setProperties({
    SUPABASE_URL: 'https://kcfdakdhswvcjunnqvts.supabase.co',
    SUPABASE_ANON_KEY: 'sb_publishable_ser6peEp7WnGLxD2rgvztg_oafJsYYn',
    SYNC_BOT_EMAIL: 'syncbot@cpl-inter.com',
    SYNC_BOT_PASSWORD: 'iNn1EdngDozRmckMkhQO5QMT',
    SHARED_SECRET: 'b6822bebfcb49835989a9f9761008f155e58880a0dd416a9'
  });
  Logger.log('Setup complete.');
}

function createTriggers() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  ScriptApp.getProjectTriggers().forEach(function (t) {
    var fn = t.getHandlerFunction();
    if (fn === 'onEditInstallable' || fn === 'onChangeInstallable') {
      ScriptApp.deleteTrigger(t);
    }
  });
  ScriptApp.newTrigger('onEditInstallable').forSpreadsheet(ss).onEdit().create();
  ScriptApp.newTrigger('onChangeInstallable').forSpreadsheet(ss).onChange().create();
  Logger.log('Triggers installed.');
}

// ====================== CONFIG ======================

var BRANCH_SHEETS = ['CPL Inter', 'CPLEx JJ', 'CPLEx DEU'];
var FIRST_DATA_ROW = 3; // row 1 = title, row 2 = header, data starts row 3
var COL = { DATE: 1, ONLINE_NAME: 2, USER_ID: 3, FULL_NAME: 4, POINTS: 5, TYPE: 6, RESPONSIBLE: 7, RECORD_ID: 8 };

function cfg(key) {
  return PropertiesService.getScriptProperties().getProperty(key);
}

// ====================== SUPABASE HELPERS ======================

function getAccessToken() {
  var cache = CacheService.getScriptCache();
  var cached = cache.get('sb_token');
  if (cached) return cached;

  var url = cfg('SUPABASE_URL') + '/auth/v1/token?grant_type=password';
  var res = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    headers: { apikey: cfg('SUPABASE_ANON_KEY') },
    payload: JSON.stringify({ email: cfg('SYNC_BOT_EMAIL'), password: cfg('SYNC_BOT_PASSWORD') }),
    muteHttpExceptions: true
  });
  var body = JSON.parse(res.getContentText());
  if (!body.access_token) throw new Error('Supabase auth failed: ' + res.getContentText());
  cache.put('sb_token', body.access_token, 1500);
  return body.access_token;
}

function sbRequest(method, path, payload) {
  var headers = {
    apikey: cfg('SUPABASE_ANON_KEY'),
    Authorization: 'Bearer ' + getAccessToken(),
    'Content-Type': 'application/json',
    Prefer: 'return=representation'
  };
  var opt = { method: method, headers: headers, muteHttpExceptions: true };
  if (payload !== undefined) opt.payload = JSON.stringify(payload);
  var res = UrlFetchApp.fetch(cfg('SUPABASE_URL') + '/rest/v1/' + path, opt);
  var code = res.getResponseCode();
  if (code >= 400) throw new Error('Supabase ' + method + ' ' + path + ' failed (' + code + '): ' + res.getContentText());
  var txt = res.getContentText();
  return txt ? JSON.parse(txt) : null;
}

function sheetDateToISO(d) {
  if (d instanceof Date) {
    return Utilities.formatDate(d, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  }
  var s = String(d || '').trim();
  var m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) return s;
  var dd = ('0' + m[1]).slice(-2), mm = ('0' + m[2]).slice(-2), yyyy = m[3];
  return yyyy + '-' + mm + '-' + dd;
}

function isoToSheetDate(iso) {
  if (!iso) return '';
  var m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return iso;
  return m[3] + '/' + m[2] + '/' + m[1];
}

// ====================== SHEET -> SUPABASE ======================

function onEditInstallable(e) {
  try {
    var suppressUntil = Number(cfg('SUPPRESS_UNTIL') || 0);
    if (Date.now() < suppressUntil) return;

    var sheet = e.range.getSheet();
    var sheetName = sheet.getName();
    if (BRANCH_SHEETS.indexOf(sheetName) === -1) return;

    var startRow = e.range.getRow();
    var numRows = e.range.getNumRows();

    var lock = LockService.getScriptLock();
    lock.waitLock(10000);
    try {
      for (var r = startRow; r < startRow + numRows; r++) {
        if (r < FIRST_DATA_ROW) continue;
        syncRowToSupabase(sheet, sheetName, r);
      }
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    Logger.log('onEditInstallable error: ' + err);
  }
}

function syncRowToSupabase(sheet, branch, row) {
  var rng = sheet.getRange(row, 1, 1, 8).getValues()[0];
  var date = rng[0], onlineName = rng[1], userId = rng[2], fullName = rng[3],
    points = rng[4], type = rng[5], responsible = rng[6], recordId = rng[7];

  var rowIsEmpty = !date && !onlineName && !userId && !fullName && !points && !type;

  if (rowIsEmpty) {
    if (recordId) {
      sbRequest('DELETE', 'loyalty_transactions?id=eq.' + encodeURIComponent(recordId));
    }
    return;
  }

  var record = {
    customer_name: onlineName || '',
    user_id: userId || '',
    full_name: fullName || '',
    points: Number(points) || 0,
    type: type || '',
    tx_date: sheetDateToISO(date),
    branch: branch,
    responsible_person: responsible || ''
  };

  if (recordId) {
    sbRequest('PATCH', 'loyalty_transactions?id=eq.' + encodeURIComponent(recordId), record);
  } else {
    var inserted = sbRequest('POST', 'loyalty_transactions', record);
    if (inserted && inserted[0] && inserted[0].id) {
      sheet.getRange(row, COL.RECORD_ID).setValue(inserted[0].id);
    }
  }
}

// Handles whole-row delete/insert (which onEdit can't reliably detect row-by-row)
function onChangeInstallable(e) {
  try {
    if (e.changeType !== 'REMOVE_ROW' && e.changeType !== 'REMOVE_GRID' && e.changeType !== 'INSERT_ROW') return;
    var suppressUntil = Number(cfg('SUPPRESS_UNTIL') || 0);
    if (Date.now() < suppressUntil) return;

    var lock = LockService.getScriptLock();
    lock.waitLock(10000);
    try {
      reconcileDeletes();
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    Logger.log('onChangeInstallable error: ' + err);
  }
}

// Deletes any Supabase row whose record-id no longer appears in its branch's sheet
function reconcileDeletes() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  BRANCH_SHEETS.forEach(function (branch) {
    var sheet = ss.getSheetByName(branch);
    if (!sheet) return;
    var lastRow = sheet.getLastRow();
    var ids = [];
    if (lastRow >= FIRST_DATA_ROW) {
      var vals = sheet.getRange(FIRST_DATA_ROW, COL.RECORD_ID, lastRow - FIRST_DATA_ROW + 1, 1).getValues();
      vals.forEach(function (r) { if (r[0]) ids.push(String(r[0])); });
    }
    var remote = sbRequest('GET', 'loyalty_transactions?branch=eq.' + encodeURIComponent(branch) + '&select=id');
    (remote || []).forEach(function (r) {
      if (ids.indexOf(String(r.id)) === -1) {
        sbRequest('DELETE', 'loyalty_transactions?id=eq.' + encodeURIComponent(r.id));
      }
    });
  });
}

// ====================== SUPABASE -> SHEET (Web App) ======================

function doPost(e) {
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var body = JSON.parse(e.postData.contents);
    if (body.secret !== cfg('SHARED_SECRET')) {
      return ContentService.createTextOutput('forbidden').setMimeType(ContentService.MimeType.TEXT);
    }
    // suppress our own onEdit/onChange triggers for a few seconds while we write
    PropertiesService.getScriptProperties().setProperty('SUPPRESS_UNTIL', String(Date.now() + 8000));

    var op = body.op, rec = body.record;
    var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(rec.branch);
    if (!sheet) return ContentService.createTextOutput('unknown branch').setMimeType(ContentService.MimeType.TEXT);

    var lastRow = sheet.getLastRow();
    var foundRow = -1;
    if (lastRow >= FIRST_DATA_ROW) {
      var ids = sheet.getRange(FIRST_DATA_ROW, COL.RECORD_ID, lastRow - FIRST_DATA_ROW + 1, 1).getValues();
      for (var i = 0; i < ids.length; i++) {
        if (String(ids[i][0]) === String(rec.id)) { foundRow = FIRST_DATA_ROW + i; break; }
      }
    }

    if (op === 'DELETE') {
      if (foundRow > -1) sheet.deleteRow(foundRow);
    } else {
      var rowValues = [
        isoToSheetDate(rec.tx_date), rec.customer_name || '', rec.user_id || '',
        rec.full_name || '', rec.points, rec.type || '', rec.responsible_person || '', rec.id
      ];
      if (foundRow > -1) {
        sheet.getRange(foundRow, 1, 1, 8).setValues([rowValues]);
      } else {
        var targetRow = Math.max(sheet.getLastRow() + 1, FIRST_DATA_ROW);
        sheet.getRange(targetRow, 1, 1, 8).setValues([rowValues]);
      }
    }
    return ContentService.createTextOutput('ok').setMimeType(ContentService.MimeType.TEXT);
  } catch (err) {
    Logger.log('doPost error: ' + err);
    return ContentService.createTextOutput('error: ' + err).setMimeType(ContentService.MimeType.TEXT);
  } finally {
    lock.releaseLock();
  }
}
