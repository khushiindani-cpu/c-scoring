/**
 * Citizenship Rating — backend (Apps Script, bound to the master Google Sheet)
 *
 * Sheet ID: 1w9CE3OfeDnXXcRutTdJYDgi6RTPG8EatvXO-2M9fLPA
 *
 * WORKFLOW
 *   HR maintains one "Employees" tab with, per employee:
 *     EmpNo, Name, Email, Department, SubDepartment, CostCenter, Manager  (as before)
 *     "EmpCode of Ratees"  — comma-separated EmpNo list, HR's pre-assigned ratees
 *     "Send Notification"  — Yes/No, whether a manual invite run should email this row
 *     "Status"             — Link Not Sent / Link Sent / Response Received (auto-maintained
 *                             by this script — HR shouldn't need to edit it by hand)
 *
 *   Each employee gets one personalized link: FORM_URL?token=<random 6-digit code>,
 *   assigned per row (not derived from EmpNo, so it can't be guessed/edited). Opening it:
 *     - Pre-fills their ratee list from "EmpCode of Ratees" (they can add/remove freely,
 *       no min/max).
 *     - Then walks them through rating each finalized ratee 1-5 on all 9 statements,
 *       exactly as before.
 *     - One submission writes everything at once (finalized ratee list + all ratings).
 *
 *   The link accepts exactly one response. Once a rater has any row in "Ratings", the
 *   link shows a locked message instead of the form:
 *     "You have already submitted a response. Please get in touch with HR if you think
 *      this is a mistake."
 *   Deleting that rater's row(s) from "Ratings" is what reopens the link — "Status" is
 *   re-derived from "Ratings" on every load, so it self-heals both ways (no manual sheet
 *   editing needed).
 *
 * Tabs used (created automatically by ensureSheets() the first time this runs):
 *   - "Employees" — master roster. HR maintains this by hand (import/edit); this script
 *                    only reads EmpNo/Name/Email/etc and the three new columns above, and
 *                    writes back to the "Status" cell only.
 *   - "Ratings"   — one row per (rater, ratee) pair, written when a rater submits the
 *                    form. Holds that ratee's score for each of the 9 statements in its
 *                    own column (C1..C9), plus an AverageScore column. Deleting a rater's
 *                    rows here is the only way to reopen their link.
 *
 * Front-end page that calls this backend:
 *   - citizenship-scoring.html → GETs ?token=<6-digit code> for a personalized, locked,
 *                                  one-time link. POSTs { action: 'submit_response', ... }
 *                                  once the rater finishes rating everyone.
 *                                → GETs ?list=employees to read the live roster for the
 *                                  add/remove ratee picker.
 *
 * Query params on doGet(e):
 *   - ?token=<code>   → Personalized link lookup, matched against each row's Link Code.
 *                        - Employee not found: { ok:false, error }.
 *                        - Already responded: { ok:true, alreadySubmitted:true, employee,
 *                          message }. Front-end shows the locked message, no form.
 *                        - Otherwise: { ok:true, employee, prefilledRatees:[...] } — the
 *                          front-end pre-fills the ratee list (minus the rater themselves,
 *                          even if their own EmpCode is in "EmpCode of Ratees"), editable
 *                          from there.
 *   - ?list=employees → { ok:true, employees:[...] }, read fresh from the Employees sheet
 *                        every call — always the source of truth for the ratee picker.
 *
 * SETUP — do these once, in order:
 *   1. Open the Sheet → Extensions > Apps Script. Paste this whole file in as Code.gs.
 *   2. Make sure the "Employees" tab has these columns (any order): EmpNo, Name, Email,
 *      "EmpCode of Ratees", "Send Notification", "Status", "Link Code", "Personalized Link".
 *      The last three are written by this script — leave them blank for new rows, they
 *      fill themselves in when "Send form invites" runs.
 *   3. Fill in FORM_URL below once you know where citizenship-scoring.html is hosted.
 *   4. Deploy > New deployment > type "Web app" > Execute as "Me" > Who has access
 *      "Anyone" > Deploy. Copy the Web App URL into `WEBHOOK_URL` in
 *      citizenship-scoring.html.
 *   5. From the Sheet, use the "Citizenship Rating" menu (added by onOpen()):
 *      "Send form invites" — emails everyone with Send Notification = Yes and
 *      Status = Link Not Sent (or blank) their personalized link. Safe to re-run — it
 *      only ever emails a given row once; set that row's Status back to blank/"Link Not
 *      Sent" yourself if you want to force a resend.
 */

// ---- Configuration -------------------------------------------------------

const SHEET_ID = '1w9CE3OfeDnXXcRutTdJYDgi6RTPG8EatvXO-2M9fLPA';

// Hosted as a static page in the c-scoring Vercel project, deployed from
// github.com/khushiindani-cpu/c-scoring. The page lives at index.html so it
// serves at the domain root, no filename in the URL.
const FORM_URL = 'https://c-scoring.vercel.app/';

const EMPLOYEES_SHEET = 'Employees';
const RATINGS_SHEET = 'Ratings';

const EMP_RATEES_COL = 'EmpCode of Ratees';
const EMP_SEND_NOTIFICATION_COL = 'Send Notification';
const EMP_STATUS_COL = 'Status';
const EMP_LINK_CODE_COL = 'Link Code';
const EMP_LINK_COL = 'Personalized Link';

const STATUS_NOT_SENT = 'Link Not Sent';
const STATUS_SENT = 'Link Sent';
const STATUS_RECEIVED = 'Response Received';

const ALREADY_SUBMITTED_MESSAGE =
  'You have already submitted a response. Please get in touch with HR if you think this is a mistake.';

// The 9 operating-principle statement ids, in order — each gets its own
// column in the Ratings sheet (kept in sync with STATEMENTS in
// citizenship-scoring.html).
const SCORE_COLUMN_IDS = ['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7', 'C8', 'C9'];

// One row per (rater, ratee) pair — a rater who rates 5 colleagues produces
// 5 rows, each holding that ratee's score for all 9 statements in its own
// column (plus the average across all 9).
const RATINGS_HEADER = [
  'RatingId', 'SubmittedAt', 'RaterEmpNo', 'RaterName', 'RaterEmail',
  'RateeEmpNo', 'RateeName', 'AverageScore',
].concat(SCORE_COLUMN_IDS);

// ---- Entry points ----------------------------------------------------------

function doGet(e) {
  try {
    const token = e.parameter && e.parameter.token;
    if (token) {
      return jsonResponse(handleTokenLookup(token));
    }

    const list = e.parameter && e.parameter.list;
    if (list === 'employees') {
      return jsonResponse(handleListEmployees());
    }

    return jsonResponse({ ok: false, error: 'Missing "token" or "list" query parameter.' });
  } catch (err) {
    return jsonResponse({ ok: false, error: String(err) });
  }
}

function doPost(e) {
  try {
    const payload = JSON.parse(e.postData.contents);

    if (payload.action === 'submit_response') {
      return jsonResponse(handleSubmitResponse(payload));
    }
    return jsonResponse({ ok: false, error: 'Unknown action: ' + payload.action });
  } catch (err) {
    return jsonResponse({ ok: false, error: String(err) });
  }
}

/**
 * Backs citizenship-scoring.html's personalized ?token=<6-digit code> link.
 * Looks up the employee by their randomised Link Code (not EmpNo — EmpNo is
 * easy to guess/edit, the link code isn't), re-derives their Status cell from
 * the Ratings sheet (source of truth — see updateEmployeeStatus), and either
 * locks the form (already responded) or returns their pre-assigned ratee
 * list for the front-end to prefill and let them adjust.
 */
function handleTokenLookup(tokenParam) {
  ensureSheets();
  const employees = loadEmployees();
  const key = String(tokenParam).trim();

  let record = null;
  for (const k in employees.byEmpNo) {
    const candidate = employees.byEmpNo[k];
    if (String(candidate.linkCode || '').trim() === key) {
      record = candidate;
      break;
    }
  }
  if (!record) {
    return { ok: false, error: 'Employee not found.' };
  }

  // Opening this link at all means it's in play — self-heals "Response
  // Received" back down to "Link Sent" once the rater's Ratings rows are
  // deleted (hasResponded false again), which is what reopens the link.
  const hasResponded = hasSubmittedResponse(record.empNo);
  updateEmployeeStatus(record.empNo, hasResponded ? STATUS_RECEIVED : STATUS_SENT);

  const employeeShape = {
    empNo: record.empNo,
    name: record.name,
    email: record.email,
    dept: record.dept,
  };

  if (hasResponded) {
    return { ok: true, alreadySubmitted: true, employee: employeeShape, message: ALREADY_SUBMITTED_MESSAGE };
  }

  const raterKey = String(record.empNo).trim().toUpperCase();
  const prefilledRatees = (record.rateesEmpNo || '')
    .split(',')
    .map(function (s) { return s.trim(); })
    .filter(Boolean)
    .filter(function (empNo) { return empNo.toUpperCase() !== raterKey; }) // never let a rater's own EmpCode end up in their own ratee list
    .map(function (empNo) {
      let match = null;
      for (const k in employees.byEmpNo) {
        if (String(k).trim().toUpperCase() === empNo.toUpperCase()) { match = employees.byEmpNo[k]; break; }
      }
      return match
        ? { empNo: match.empNo, name: match.name, email: match.email, dept: match.dept }
        : { empNo: empNo, name: empNo, email: '', dept: '' };
    });

  return { ok: true, employee: employeeShape, prefilledRatees: prefilledRatees };
}

/** ?list=employees — always reads the Employees sheet fresh, no caching. */
function handleListEmployees() {
  const employees = loadEmployees();
  const arr = [];
  for (const k in employees.byEmpNo) {
    const e = employees.byEmpNo[k];
    arr.push({ empNo: e.empNo, name: e.name, email: e.email, dept: e.dept });
  }
  return { ok: true, employees: arr };
}

/**
 * Backs citizenship-scoring.html's "Submit ratings" button. A rater submits
 * everything in one call: { rater:{empNo,name,email}, ratees:[{empNo,name,
 * email}], ratings:[{ rateeEmpNo, rateeName, scores:{C1:1-5,...} }] }.
 * Writes one row per (rater, ratee) pair to the Ratings sheet, with each
 * score in its own C1..C9 column, then flips that rater's Status cell to
 * "Response Received". The whole link is single-use: if the rater already
 * has any Ratings row, this rejects instead of writing a duplicate —
 * deleting their row(s) from Ratings is what reopens the link (see
 * hasSubmittedResponse).
 */
function handleSubmitResponse(payload) {
  ensureSheets();

  const rater = payload.rater;
  const ratings = payload.ratings || [];

  if (!rater || !rater.empNo) {
    return { ok: false, error: 'Missing rater details.' };
  }
  if (!ratings.length) {
    return { ok: false, error: 'No ratings provided.' };
  }
  if (hasSubmittedResponse(rater.empNo)) {
    return { ok: false, error: ALREADY_SUBMITTED_MESSAGE };
  }

  const sheet = getSheet(RATINGS_SHEET);
  const now = new Date();

  ratings.forEach(function (r) {
    const scores = r.scores || {};
    const scoreValues = SCORE_COLUMN_IDS.map(function (id) { return Number(scores[id]); }).filter(function (n) { return !isNaN(n); });
    const average = scoreValues.length
      ? Math.round((scoreValues.reduce(function (a, b) { return a + b; }, 0) / scoreValues.length) * 100) / 100
      : '';

    const row = [
      'RATING-' + Utilities.getUuid().split('-')[0].toUpperCase(),
      now,
      rater.empNo,
      rater.name,
      rater.email,
      r.rateeEmpNo,
      r.rateeName,
      average,
    ].concat(SCORE_COLUMN_IDS.map(function (id) { return scores[id] !== undefined && scores[id] !== null ? scores[id] : ''; }));

    sheet.appendRow(row);
  });

  updateEmployeeStatus(rater.empNo, STATUS_RECEIVED);

  return { ok: true, savedCount: ratings.length };
}

// ---- Helpers ------------------------------------------------------------

/** True once ANY Ratings row exists for this rater — deleting those rows is what reopens their link. */
function hasSubmittedResponse(raterEmpNo) {
  const sheet = getSheet(RATINGS_SHEET);
  const data = sheet.getDataRange().getValues();
  const header = data[0];
  const raterEmpNoCol = header.indexOf('RaterEmpNo');
  const key = String(raterEmpNo).trim().toUpperCase();

  for (let i = 1; i < data.length; i++) {
    if (String(data[i][raterEmpNoCol] || '').trim().toUpperCase() === key) return true;
  }
  return false;
}

/**
 * Writes `status` into that employee's Status cell, but only if it's
 * actually different — keeps this cheap and avoids touching rows that
 * already match. Called from handleTokenLookup (self-heals a stale "Response
 * Received" back down to "Link Sent" once the rater's Ratings rows are
 * deleted) and from handleSubmitResponse / sendFormInvites (advance it
 * forward).
 */
function updateEmployeeStatus(empNo, status) {
  const sheet = getSheet(EMPLOYEES_SHEET);
  const data = sheet.getDataRange().getValues();
  const header = data[0];
  const empCol = header.indexOf('EmpNo');
  const statusCol = header.indexOf(EMP_STATUS_COL);
  if (statusCol === -1) return; // sheet not yet updated with the new column — nothing to write

  const key = String(empNo).trim().toUpperCase();
  for (let i = 1; i < data.length; i++) {
    if (String(data[i][empCol] || '').trim().toUpperCase() !== key) continue;
    if (data[i][statusCol] !== status) {
      sheet.getRange(i + 1, statusCol + 1).setValue(status);
    }
    return;
  }
}

function loadEmployees() {
  const sheet = getSheet(EMPLOYEES_SHEET);
  const data = sheet.getDataRange().getValues();
  const header = data[0];
  const byEmpNo = {};

  const empCol = header.indexOf('EmpNo');
  const nameCol = header.indexOf('Name');
  const emailCol = header.indexOf('Email');
  const deptCol = header.indexOf('Department');
  const rateesCol = header.indexOf(EMP_RATEES_COL);
  const sendNotificationCol = header.indexOf(EMP_SEND_NOTIFICATION_COL);
  const statusCol = header.indexOf(EMP_STATUS_COL);
  const linkCodeCol = header.indexOf(EMP_LINK_CODE_COL);

  for (let i = 1; i < data.length; i++) {
    const row = data[i];
    const record = {
      empNo: row[empCol],
      name: row[nameCol],
      email: row[emailCol],
      dept: deptCol > -1 ? row[deptCol] : '',
      rateesEmpNo: rateesCol > -1 ? row[rateesCol] : '',
      sendNotification: sendNotificationCol > -1 ? row[sendNotificationCol] : '',
      status: statusCol > -1 ? row[statusCol] : '',
      linkCode: linkCodeCol > -1 ? row[linkCodeCol] : '',
      rowNumber: i + 1,
    };
    if (!record.name || !record.empNo) continue;
    byEmpNo[record.empNo] = record;
  }

  return { byEmpNo: byEmpNo };
}

function getSheet(name) {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const sheet = ss.getSheetByName(name);
  if (!sheet) {
    throw new Error('Sheet tab "' + name + '" does not exist. Run ensureSheets() from the Apps Script editor first.');
  }
  return sheet;
}

function jsonResponse(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/**
 * Run this once from the Apps Script editor (select it in the function
 * dropdown, click Run) to create the "Ratings" tab with the right header.
 * It will NOT touch "Employees" — that's HR's sheet to maintain; this just
 * warns in the log if the three new columns aren't there yet.
 */
function ensureSheets() {
  const ss = SpreadsheetApp.openById(SHEET_ID);

  let ratings = ss.getSheetByName(RATINGS_SHEET);
  if (!ratings) {
    ratings = ss.insertSheet(RATINGS_SHEET);
  }
  if (ratings.getLastRow() === 0) {
    ratings.appendRow(RATINGS_HEADER);
    ratings.setFrozenRows(1);
  }

  const employees = ss.getSheetByName(EMPLOYEES_SHEET);
  if (!employees) {
    Logger.log('Reminder: create an "Employees" tab with columns EmpNo, Name, Email, "' +
      EMP_RATEES_COL + '", "' + EMP_SEND_NOTIFICATION_COL + '", "' + EMP_STATUS_COL + '", "' +
      EMP_LINK_CODE_COL + '", "' + EMP_LINK_COL + '".');
  } else {
    const header = employees.getDataRange().getValues()[0] || [];
    [EMP_RATEES_COL, EMP_SEND_NOTIFICATION_COL, EMP_STATUS_COL, EMP_LINK_CODE_COL, EMP_LINK_COL].forEach(function (col) {
      if (header.indexOf(col) === -1) {
        Logger.log('Reminder: add a "' + col + '" column to the Employees sheet.');
      }
    });
  }
}

/**
 * Returns a 6-digit numeric string (100000-999999) not already present in
 * `usedCodes`, and adds it to that set. Random rather than derived from
 * EmpNo — the whole point is that the link can't be guessed/edited from an
 * employee's own EmpCode.
 */
function generateUniqueLinkCode(usedCodes) {
  let code;
  do {
    code = String(Math.floor(100000 + Math.random() * 900000));
  } while (usedCodes.has(code));
  usedCodes.add(code);
  return code;
}

/**
 * Adds a "Citizenship Rating" menu to the Sheet UI so HR can trigger
 * sendFormInvites() without opening the script editor. Runs automatically
 * whenever the bound Sheet is opened.
 */
function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('Citizenship Rating')
    .addItem('Send form invites', 'sendFormInvites')
    .addToUi();
}

/**
 * Emails every employee whose "Send Notification" column is Yes and whose
 * "Status" is blank or "Link Not Sent" their personalized link
 * (FORM_URL + '?token=' + their randomised 6-digit Link Code, generating one
 * if this row doesn't have one yet), then flips their Status to "Link Sent".
 * Safe to re-run — anyone already at "Link Sent" or "Response Received" is
 * skipped, so running it again only picks up newly-marked "Yes" rows (or
 * rows HR manually reset back to blank/"Link Not Sent" to force a resend).
 */
function sendFormInvites() {
  ensureSheets();

  const sheet = getSheet(EMPLOYEES_SHEET);
  const data = sheet.getDataRange().getValues();
  const header = data[0];
  const empCol = header.indexOf('EmpNo');
  const nameCol = header.indexOf('Name');
  const emailCol = header.indexOf('Email');
  const sendNotificationCol = header.indexOf(EMP_SEND_NOTIFICATION_COL);
  const statusCol = header.indexOf(EMP_STATUS_COL);
  const linkCodeCol = header.indexOf(EMP_LINK_CODE_COL);
  const linkCol = header.indexOf(EMP_LINK_COL);

  if (sendNotificationCol === -1 || statusCol === -1 || linkCodeCol === -1 || linkCol === -1) {
    throw new Error('Employees sheet is missing "' + EMP_SEND_NOTIFICATION_COL + '", "' + EMP_STATUS_COL +
      '", "' + EMP_LINK_CODE_COL + '", or "' + EMP_LINK_COL + '" — add them before sending invites.');
  }

  // Seed the used-codes set from every existing code in the sheet so newly
  // generated codes can't collide with ones already assigned.
  const usedCodes = new Set();
  for (let i = 1; i < data.length; i++) {
    const existing = String(data[i][linkCodeCol] || '').trim();
    if (existing) usedCodes.add(existing);
  }

  let sentCount = 0;
  for (let i = 1; i < data.length; i++) {
    const row = data[i];
    const empNo = row[empCol];
    const email = row[emailCol];
    if (!empNo || !email) continue;

    const wantsNotification = String(row[sendNotificationCol] || '').trim().toLowerCase() === 'yes';
    if (!wantsNotification) continue;

    const status = String(row[statusCol] || '').trim();
    if (status && status !== STATUS_NOT_SENT) continue; // already sent, or already responded

    let code = String(row[linkCodeCol] || '').trim();
    if (!code) {
      code = generateUniqueLinkCode(usedCodes);
      sheet.getRange(i + 1, linkCodeCol + 1).setValue(code);
    }

    const link = FORM_URL + '?token=' + encodeURIComponent(code);
    sheet.getRange(i + 1, linkCol + 1).setValue(link);
    const subject = 'Action needed: citizenship peer rating';

    // Plain-text fallback (for clients that don't render HTML) and an
    // explicit HTML body (for everyone else) — the HTML version is what
    // actually renders in Gmail/Outlook, avoiding the odd extra line breaks
    // that plain-text emails get when clients reflow long lines themselves.
    const body =
      'Hi ' + row[nameCol] + ',\n\n' +
      'Please submit your citizenship peer rating for this cycle. Your suggested list of ' +
      'colleagues to rate is pre-filled — you can add or remove anyone before rating them.\n\n' +
      'Click below to get started:\n' + link + '\n\n' +
      'This link is unique to you and accepts one response — please don\'t forward it to anyone else.\n\n' +
      '— ConveGenius HR';

    const htmlBody =
      '<p>Hi ' + row[nameCol] + ',</p>' +
      '<p>Please submit your citizenship peer rating for this cycle. Your suggested list of ' +
      'colleagues to rate is pre-filled — you can add or remove anyone before rating them.</p>' +
      '<p>Click below to get started:<br><a href="' + link + '">' + link + '</a></p>' +
      '<p>This link is unique to you and accepts one response — please don\'t forward it to anyone else.</p>' +
      '<p>— ConveGenius HR</p>';

    MailApp.sendEmail({ to: email, subject: subject, body: body, htmlBody: htmlBody });
    sheet.getRange(i + 1, statusCol + 1).setValue(STATUS_SENT);
    sentCount++;
  }

  Logger.log('Sent ' + sentCount + ' form invite(s).');
  return sentCount;
}
