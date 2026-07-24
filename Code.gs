/**
 * Citizenship Rating — Nomination & Manager Approval backend
 *
 * Deploy this script bound to the master Google Sheet:
 *   Sheet ID: 1w9CE3OfeDnXXcRutTdJYDgi6RTPG8EatvXO-2M9fLPA
 *
 * Tabs used (created automatically by ensureSheets() the first time this runs):
 *   - "Employees"   — master employee list. Import employees_import.csv into this
 *                      tab yourself (File > Import > Replace/Append) before using
 *                      the forms — this script only reads it, never writes it.
 *   - "Nominations" — one row per nomination submitted by a non-pod employee.
 *                      NOTE: NOMINATIONS_HEADER now includes two trailing columns,
 *                      RejectedNomineesJSON / RejectedNomineeNames, added for the
 *                      manager accept/reject matrix workflow. ensureSheets() only
 *                      writes this header to a brand-new sheet — if you already
 *                      have a "Nominations" tab from before, add those two columns
 *                      to the end of row 1 yourself (values are optional/blank
 *                      until then; the script guards for the columns being absent).
 *   - "ApprovedNominees" — one row per nominee, written once their nomination is
 *                      approved. This is a plain data record for the next stage
 *                      of the workflow (pod-rater assignment) — no email is sent
 *                      from here.
 *   - "Ratings"     — one row per (rater, ratee) pair, written when a rater
 *                      submits citizenship-scoring.html. Holds all 9 statement
 *                      scores/comments for that ratee as JSON, plus an
 *                      AverageScore column for quick reading. A rater can only
 *                      rate a given ratee ONCE — once a row exists, that ratee
 *                      is locked out of both the rater's ratee list
 *                      (getRaterAssignments) and future submissions
 *                      (handleSubmitRating) until you delete the row from
 *                      this sheet.
 *
 * Front-end pages that call this backend:
 *   - nomination-form.html  → GETs ?emp=<empNo> for a personalized, locked,
 *                              one-time nomination link, or ?id=<nominationId>
 *                              to resume a nomination sent back by a manager.
 *                              POSTs { action: 'submit_nomination', ... }.
 *   - manager-approval.html → GETs ?id=<nominationId> to load a nomination, then
 *                              POSTs { action: 'decide', ... } with a per-nominee
 *                              accept/reject matrix (see handleDecision below).
 *   - citizenship-scoring.html → GETs ?rater=<empNo-or-email> to load who a
 *                              person needs to rate, then POSTs
 *                              { action: 'submit_rating', ... } once they
 *                              finish rating everyone (see handleSubmitRating).
 *   - All three pages       → GET ?list=employees to read the live employee
 *                              roster instead of embedding one in the HTML.
 *
 * Query params on doGet(e):
 *   - ?id=<nominationId>   → { ok, nomination }. Loads a single nomination
 *                              (used by manager-approval.html, and by
 *                              nomination-form.html to resume a "Sent back" one).
 *   - ?emp=<empNo>         → Personalized nomination-link lookup. Trims/matches
 *                              the EmpNo case-insensitively.
 *                              - Employee not found: { ok:false, error }.
 *                              - Already submitted (any Status other than
 *                                "Sent back"): { ok:true, alreadySubmitted:true,
 *                                employee, nomination:{status, submittedAt,
 *                                nomineeNames} } — front-end shows a locked
 *                                message and renders no form.
 *                              - Sent back for edits: { ok:true, resume:true,
 *                                nominationId, employee } — front-end re-fetches
 *                                via the existing ?id= flow to resume editing.
 *                              - Never submitted: { ok:true, employee,
 *                                nomination:null } — front-end prefills and
 *                                locks the nominator's own fields.
 *   - ?list=employees      → { ok:true, employees:[...] }, read fresh from the
 *                              Employees sheet every call (no caching) so it's
 *                              always the single source of truth for the
 *                              nominee/roster pickers in all three HTML forms.
 *   - ?rater=<empNo|email> → unchanged, see getRaterAssignments().
 *
 * New workflow notes:
 *   - Nominations are now sent out as personalized, locked, one-time links via
 *     sendNominationInvites() (see below) instead of a generic shared link —
 *     an employee who already submitted (Status != "Sent back") sees a locked
 *     "already submitted" message and cannot resubmit.
 *   - Manager review is a matrix: the manager accepts/rejects each nominee
 *     individually (and may add nominees not originally submitted) instead of
 *     having to send the whole list back to the employee for any edit. See
 *     handleDecision() for the { decisions:[{empNo,name,email,dept,decision}] }
 *     payload shape.
 *   - Raters are NOT emailed automatically when accepted. Run "Send rater
 *     invites" from the Sheet menu (calls sendRaterInvites()) whenever you're
 *     ready to email that batch — it's safe to re-run, since each
 *     ApprovedNominees row is stamped with RaterInviteSentAt once emailed and
 *     skipped on later runs.
 *   - No employee data is hardcoded in any HTML file — all three pages fetch
 *     the roster live via ?list=employees.
 *
 * SETUP — do these once, in order:
 *   1. Open the Sheet → Extensions > Apps Script. Paste this whole file in as Code.gs.
 *   2. Import employees_import.csv into a new tab named exactly "Employees".
 *   3. Fill in NOMINATION_FORM_URL and MANAGER_APPROVAL_URL below once you know
 *      where those two HTML files are hosted (e.g. after deploying to Vercel).
 *   4. Deploy > New deployment > type "Web app" > Execute as "Me" > Who has
 *      access "Anyone" > Deploy. Copy the Web App URL.
 *   5. Paste that Web App URL into `this.webhookUrl = '...'` near the top of the
 *      <script> block in BOTH nomination-form.html and manager-approval.html.
 *   6. From the Sheet, use the new "Citizenship Rating" menu (added by onOpen()):
 *      - "Send nomination invites" emails every employee their personalized
 *        nomination link (skips anyone who already submitted). Safe to re-run.
 *      - "Send rater invites" emails every approved-but-not-yet-invited nominee
 *        their citizenship-scoring link, once you're ready for that batch.
 *        Also safe to re-run — only newly approved people get emailed.
 */

// ---- Configuration -------------------------------------------------------

const SHEET_ID = '1w9CE3OfeDnXXcRutTdJYDgi6RTPG8EatvXO-2M9fLPA';

// All three forms are hosted as static pages in a single Vercel project.
// NOTE: the project's actual domain is c-calculator-gamma.vercel.app, not
// c-calculator.vercel.app — Vercel appended "-gamma" because the plain name
// was already taken by someone else's project. Check Vercel dashboard >
// Deployments > (latest) > Domains if this project is ever recreated, since
// the suffix could differ.
const NOMINATION_FORM_URL = 'https://c-calculator-gamma.vercel.app/nomination-form.html';
const MANAGER_APPROVAL_URL = 'https://c-calculator-gamma.vercel.app/manager-approval.html';
const CITIZENSHIP_SCORING_URL = 'https://c-calculator-gamma.vercel.app/citizenship-scoring.html';

const EMPLOYEES_SHEET = 'Employees';
const NOMINATIONS_SHEET = 'Nominations';
const APPROVED_NOMINEES_SHEET = 'ApprovedNominees';
const RATINGS_SHEET = 'Ratings';

const NOMINATIONS_HEADER = [
  'NominationId', 'SubmittedAt', 'NominatorEmpNo', 'NominatorName', 'NominatorEmail',
  'NominatorDept', 'NominatorSubDept', 'NominatorCostCenter', 'ManagerName', 'ManagerEmail',
  'NomineesJSON', 'NomineeNames', 'Status', 'ManagerNote', 'DecidedAt', 'ReviewLink',
  // Added for the manager accept/reject matrix workflow. If you already have a
  // "Nominations" tab from before this change, add these two columns to the
  // end of row 1 by hand — see the header comment at the top of this file.
  'RejectedNomineesJSON', 'RejectedNomineeNames',
];

const APPROVED_NOMINEES_HEADER = [
  'NominationId', 'ApprovedAt', 'NominatorEmpNo', 'NominatorName',
  'NomineeEmpNo', 'NomineeName', 'NomineeEmail', 'NomineeDept',
  // Added so sendRaterInvites() can be re-run safely — see that function.
  // Only written to brand-new sheets by ensureSheets(); add it by hand to
  // the end of row 1 on an existing "ApprovedNominees" tab if needed.
  'RaterInviteSentAt',
];

// One row per (rater, ratee) pair — a rater who rates 5 colleagues produces
// 5 rows, each holding all 9 statement scores/comments for that one ratee.
const RATINGS_HEADER = [
  'RatingId', 'SubmittedAt', 'RaterEmpNo', 'RaterName', 'RaterEmail',
  'RateeEmpNo', 'RateeName', 'AverageScore', 'ScoresJSON', 'CommentsJSON',
];

// ---- Entry points ----------------------------------------------------------

function doGet(e) {
  try {
    const id = e.parameter && e.parameter.id;
    if (id) {
      const nomination = findNomination(id);
      if (!nomination) {
        return jsonResponse({ ok: false, error: 'Nomination not found.' });
      }
      return jsonResponse({ ok: true, nomination: nomination });
    }

    const emp = e.parameter && e.parameter.emp;
    if (emp) {
      return jsonResponse(handleEmpLookup(emp));
    }

    const list = e.parameter && e.parameter.list;
    if (list === 'employees') {
      return jsonResponse(handleListEmployees());
    }

    const rater = e.parameter && e.parameter.rater;
    if (rater) {
      return jsonResponse(getRaterAssignments(rater));
    }

    return jsonResponse({ ok: false, error: 'Missing "id", "emp", "list" or "rater" query parameter.' });
  } catch (err) {
    return jsonResponse({ ok: false, error: String(err) });
  }
}

/**
 * Backs nomination-form.html's personalized ?emp=<empNo> link. Looks up the
 * employee (trim/case-insensitive on EmpNo), then checks whether they already
 * have a Nominations row so the front-end can show a locked "already
 * submitted" message instead of a re-editable form. See the header comment
 * for the full response shape.
 */
function handleEmpLookup(empParam) {
  const employees = loadEmployees();
  const key = String(empParam).trim().toUpperCase();

  let record = null;
  for (const k in employees.byEmpNo) {
    if (String(k).trim().toUpperCase() === key) {
      record = employees.byEmpNo[k];
      break;
    }
  }
  if (!record) {
    return { ok: false, error: 'Employee not found.' };
  }

  const employeeShape = {
    empNo: record.empNo,
    name: record.name,
    email: record.email,
    dept: record.dept,
    subDept: record.subDept,
    costCenter: record.costCenter,
    manager: record.manager,
  };

  const existing = findNominationSummaryByNominatorEmpNo(record.empNo);
  if (existing && existing.status !== 'Sent back') {
    return {
      ok: true,
      alreadySubmitted: true,
      employee: employeeShape,
      nomination: {
        status: existing.status,
        submittedAt: existing.submittedAt,
        nomineeNames: existing.nomineeNames,
      },
    };
  }
  if (existing && existing.status === 'Sent back') {
    return { ok: true, resume: true, nominationId: existing.nominationId, employee: employeeShape };
  }

  return { ok: true, employee: employeeShape, nomination: null };
}

/** ?list=employees — always reads the Employees sheet fresh, no caching. */
function handleListEmployees() {
  const employees = loadEmployees();
  const arr = [];
  for (const k in employees.byEmpNo) {
    arr.push(employees.byEmpNo[k]);
  }
  return { ok: true, employees: arr };
}

/**
 * Looks up who a given rater (identified by empNo or email — either works)
 * needs to rate: everyone who nominated them and whose nomination was
 * approved, MINUS anyone they've already submitted a rating for (locked —
 * see getAlreadyRatedRateeEmpNos; delete their row from the Ratings sheet
 * to reopen that ratee). Backs the citizenship-scoring.html rating form,
 * which calls this via ?rater=<empNo-or-email> to auto-populate the ratee
 * list instead of the rater typing names in by hand.
 */
function getRaterAssignments(raterKey) {
  ensureSheets();
  const sheet = getSheet(APPROVED_NOMINEES_SHEET);
  const data = sheet.getDataRange().getValues();
  const header = data[0];
  const empNoCol = header.indexOf('NomineeEmpNo');
  const emailCol = header.indexOf('NomineeEmail');
  const nameCol = header.indexOf('NomineeName');
  const nominatorEmpNoCol = header.indexOf('NominatorEmpNo');
  const nominatorNameCol = header.indexOf('NominatorName');

  const key = String(raterKey).trim().toLowerCase();
  let raterName = '';
  let raterEmpNo = '';
  let raterEmail = '';
  const seenNominators = {};
  const ratees = [];

  for (let i = 1; i < data.length; i++) {
    const row = data[i];
    const rowEmpNo = String(row[empNoCol] || '').toLowerCase();
    const rowEmail = String(row[emailCol] || '').toLowerCase();
    if (rowEmpNo !== key && rowEmail !== key) continue;

    raterName = row[nameCol];
    raterEmpNo = row[empNoCol];
    raterEmail = row[emailCol];
    const nominatorEmpNo = row[nominatorEmpNoCol];
    if (seenNominators[nominatorEmpNo]) continue;
    seenNominators[nominatorEmpNo] = true;
    ratees.push({ empNo: nominatorEmpNo, name: row[nominatorNameCol] });
  }

  if (!raterEmpNo) {
    return { ok: true, rater: { empNo: '', name: raterName, email: raterEmail }, ratees: ratees, alreadyRatedCount: 0 };
  }

  const alreadyRated = getAlreadyRatedRateeEmpNos(raterEmpNo);
  const pending = ratees.filter(function (r) { return !alreadyRated[String(r.empNo).trim().toUpperCase()]; });

  return {
    ok: true,
    rater: { empNo: raterEmpNo, name: raterName, email: raterEmail },
    ratees: pending,
    alreadyRatedCount: ratees.length - pending.length,
  };
}

/**
 * Returns a map of uppercased RateeEmpNo -> true for every ratee this rater
 * has already submitted a rating for. Once rated, a ratee is locked out of
 * getRaterAssignments()'s list — deleting the corresponding row from the
 * Ratings sheet is what reopens them.
 */
function getAlreadyRatedRateeEmpNos(raterEmpNo) {
  const sheet = getSheet(RATINGS_SHEET);
  const data = sheet.getDataRange().getValues();
  const header = data[0];
  const raterEmpNoCol = header.indexOf('RaterEmpNo');
  const rateeEmpNoCol = header.indexOf('RateeEmpNo');
  const key = String(raterEmpNo).trim().toUpperCase();

  const seen = {};
  for (let i = 1; i < data.length; i++) {
    if (String(data[i][raterEmpNoCol] || '').trim().toUpperCase() === key) {
      seen[String(data[i][rateeEmpNoCol] || '').trim().toUpperCase()] = true;
    }
  }
  return seen;
}

function doPost(e) {
  try {
    const payload = JSON.parse(e.postData.contents);

    if (payload.action === 'submit_nomination') {
      return jsonResponse(handleSubmitNomination(payload));
    }
    if (payload.action === 'decide') {
      return jsonResponse(handleDecision(payload));
    }
    if (payload.action === 'submit_rating') {
      return jsonResponse(handleSubmitRating(payload));
    }
    return jsonResponse({ ok: false, error: 'Unknown action: ' + payload.action });
  } catch (err) {
    return jsonResponse({ ok: false, error: String(err) });
  }
}

// ---- Nomination submission --------------------------------------------------

function handleSubmitNomination(payload) {
  ensureSheets();

  const nominator = payload.nominator;
  const nominees = payload.nominees || [];

  if (!nominator || !nominator.empNo) {
    return { ok: false, error: 'Missing nominator details.' };
  }
  if (nominees.length < 5 || nominees.length > 7) {
    return { ok: false, error: 'Nominee list must have between 5 and 7 people.' };
  }

  const employees = loadEmployees();
  const managerRecord = employees.byName[nominator.manager] || null;
  const managerEmail = (managerRecord && managerRecord.email) || nominator.managerEmail || '';

  const sheet = getSheet(NOMINATIONS_SHEET);
  const now = new Date();

  // A resubmission (the employee reopened their link after a manager sent
  // it back) carries the original nominationId — update that row in place
  // instead of creating a duplicate, and put it back in front of the same
  // manager via the same review link.
  let rowNumber = -1;
  let nominationId = payload.nominationId;

  if (nominationId) {
    const data = sheet.getDataRange().getValues();
    const header = data[0];
    const idCol = header.indexOf('NominationId');
    for (let i = 1; i < data.length; i++) {
      if (data[i][idCol] === nominationId) {
        rowNumber = i + 1;
        break;
      }
    }
  }

  if (rowNumber === -1) {
    nominationId = 'NOM-' + Utilities.getUuid().split('-')[0].toUpperCase();
  }

  const reviewLink = MANAGER_APPROVAL_URL + '?id=' + encodeURIComponent(nominationId);

  if (rowNumber === -1) {
    sheet.appendRow([
      nominationId,
      now,
      nominator.empNo,
      nominator.name,
      nominator.email,
      nominator.dept,
      nominator.subDept,
      nominator.costCenter,
      nominator.manager,
      managerEmail,
      JSON.stringify(nominees),
      nominees.map(function (n) { return n.name; }).join(', '),
      'Pending',
      '',
      '',
      reviewLink,
    ]);
  } else {
    const header = NOMINATIONS_HEADER;
    sheet.getRange(rowNumber, header.indexOf('SubmittedAt') + 1).setValue(now);
    sheet.getRange(rowNumber, header.indexOf('NomineesJSON') + 1).setValue(JSON.stringify(nominees));
    sheet.getRange(rowNumber, header.indexOf('NomineeNames') + 1).setValue(nominees.map(function (n) { return n.name; }).join(', '));
    sheet.getRange(rowNumber, header.indexOf('Status') + 1).setValue('Pending');
    sheet.getRange(rowNumber, header.indexOf('ManagerNote') + 1).setValue('');
    sheet.getRange(rowNumber, header.indexOf('DecidedAt') + 1).setValue('');
    sheet.getRange(rowNumber, header.indexOf('ReviewLink') + 1).setValue(reviewLink);
  }

  if (managerEmail) {
    sendManagerReviewEmail(nominator, nominees, managerEmail, reviewLink);
  }

  return { ok: true, nominationId: nominationId };
}

function sendManagerReviewEmail(nominator, nominees, managerEmail, reviewLink) {
  const subject = 'Review needed: citizenship nomination from ' + nominator.name;
  const nomineeList = nominees.map(function (n) { return '- ' + n.name + ' (' + n.dept + ')'; }).join('\n');
  const body =
    nominator.name + ' has submitted their list of 5-7 close collaborators for this cycle\'s ' +
    'citizenship rating. As their reporting manager, please review and approve the list ' +
    '(or send it back for changes) before these nominees are asked to rate them.\n\n' +
    'Nominees submitted:\n' + nomineeList + '\n\n' +
    'Review and approve here:\n' + reviewLink + '\n\n' +
    '— ConveGenius HR';

  MailApp.sendEmail({ to: managerEmail, subject: subject, body: body });
}

// ---- Manager decision (approve / send back) ---------------------------------

function handleDecision(payload) {
  const nominationId = payload.nominationId;
  const managerNote = payload.managerNote || '';

  if (!nominationId) {
    return { ok: false, error: 'Missing nominationId.' };
  }

  const sheet = getSheet(NOMINATIONS_SHEET);
  const data = sheet.getDataRange().getValues();
  const header = data[0];
  const idCol = header.indexOf('NominationId');
  const statusCol = header.indexOf('Status');
  const noteCol = header.indexOf('ManagerNote');
  const decidedAtCol = header.indexOf('DecidedAt');
  const nomineesJsonCol = header.indexOf('NomineesJSON');
  const nomineeNamesCol = header.indexOf('NomineeNames');
  // These two columns only exist on Nominations sheets created/updated after
  // this change — guard every use with `> -1` so older sheets keep working.
  const rejectedJsonCol = header.indexOf('RejectedNomineesJSON');
  const rejectedNamesCol = header.indexOf('RejectedNomineeNames');

  let rowIndex = -1;
  for (let i = 1; i < data.length; i++) {
    if (data[i][idCol] === nominationId) {
      rowIndex = i;
      break;
    }
  }
  if (rowIndex === -1) {
    return { ok: false, error: 'Nomination not found.' };
  }

  const rowNumber = rowIndex + 1; // 1-indexed for Range
  const nominatorEmpNoCol = header.indexOf('NominatorEmpNo');
  const nominatorNameCol = header.indexOf('NominatorName');
  const nominatorEmailCol = header.indexOf('NominatorEmail');
  const nominatorRow = data[rowIndex];
  const now = new Date();

  // Primary path: the manager accept/reject matrix. Each nominee is either
  // 'accept' or 'reject' — no need to send the whole list back to the
  // employee just to add/remove someone.
  if (Array.isArray(payload.decisions)) {
    const decisions = payload.decisions;
    if (!decisions.length) {
      return { ok: false, error: 'No nominee decisions provided.' };
    }

    const accepted = decisions.filter(function (d) { return d.decision === 'accept'; });
    const rejected = decisions.filter(function (d) { return d.decision === 'reject'; });
    const status = accepted.length > 0 ? 'Approved' : 'Rejected';

    sheet.getRange(rowNumber, statusCol + 1).setValue(status);
    sheet.getRange(rowNumber, noteCol + 1).setValue(managerNote);
    sheet.getRange(rowNumber, decidedAtCol + 1).setValue(now);
    sheet.getRange(rowNumber, nomineesJsonCol + 1).setValue(JSON.stringify(accepted));
    sheet.getRange(rowNumber, nomineeNamesCol + 1).setValue(accepted.map(function (n) { return n.name; }).join(', '));
    if (rejectedJsonCol > -1) {
      sheet.getRange(rowNumber, rejectedJsonCol + 1).setValue(JSON.stringify(rejected));
    }
    if (rejectedNamesCol > -1) {
      sheet.getRange(rowNumber, rejectedNamesCol + 1).setValue(rejected.map(function (n) { return n.name; }).join(', '));
    }

    if (accepted.length > 0) {
      appendApprovedNominees(nominationId, now, nominatorRow[nominatorEmpNoCol], nominatorRow[nominatorNameCol], accepted);
    }

    return { ok: true, nominationId: nominationId, status: status, acceptedCount: accepted.length, rejectedCount: rejected.length };
  }

  // Secondary, lightweight path: send the whole nomination back to the
  // employee with a note (e.g. "please redo this from scratch"). No
  // list-changed restriction here — the manager is deliberately asking the
  // employee to resubmit.
  const status = payload.status;
  if (status !== 'sent_back') {
    return { ok: false, error: 'Unknown decision: provide either "decisions" or status "sent_back".' };
  }
  const nominees = payload.nominees || [];

  sheet.getRange(rowNumber, statusCol + 1).setValue('Sent back');
  sheet.getRange(rowNumber, noteCol + 1).setValue(managerNote);
  sheet.getRange(rowNumber, decidedAtCol + 1).setValue(now);
  sheet.getRange(rowNumber, nomineesJsonCol + 1).setValue(JSON.stringify(nominees));
  sheet.getRange(rowNumber, nomineeNamesCol + 1).setValue(nominees.map(function (n) { return n.name; }).join(', '));

  if (nominatorRow[nominatorEmailCol]) {
    const resubmitLink = NOMINATION_FORM_URL + '?id=' + encodeURIComponent(nominationId);
    sendSentBackEmail(nominatorRow[nominatorNameCol], nominatorRow[nominatorEmailCol], managerNote, resubmitLink);
  }

  return { ok: true, nominationId: nominationId, status: 'sent_back' };
}

function appendApprovedNominees(nominationId, approvedAt, nominatorEmpNo, nominatorName, nominees) {
  const sheet = getSheet(APPROVED_NOMINEES_SHEET);
  nominees.forEach(function (n) {
    sheet.appendRow([nominationId, approvedAt, nominatorEmpNo, nominatorName, n.empNo, n.name, n.email, n.dept]);
  });
}

/**
 * Emails every not-yet-invited rater in ApprovedNominees their personalized
 * citizenship-scoring link (CITIZENSHIP_SCORING_URL + '?rater=' + empNo).
 * NOT called automatically on approval — run this yourself from the
 * "Citizenship Rating" Sheet menu (or the Apps Script editor) whenever you're
 * ready to send that batch of invites. Safe to re-run: each ApprovedNominees
 * row is stamped with RaterInviteSentAt once emailed, so a later run only
 * picks up rows approved since the last run (and only sends one email per
 * rater even if they were approved for multiple nominators in the same run).
 */
function sendRaterInvites() {
  ensureSheets();

  const sheet = getSheet(APPROVED_NOMINEES_SHEET);
  const data = sheet.getDataRange().getValues();
  const header = data[0];
  const empNoCol = header.indexOf('NomineeEmpNo');
  const emailCol = header.indexOf('NomineeEmail');
  const nameCol = header.indexOf('NomineeName');
  const nominatorNameCol = header.indexOf('NominatorName');
  // Only present on ApprovedNominees sheets created/updated after this change —
  // guard with `> -1` so an older sheet without it doesn't error (it just
  // won't be able to dedupe across runs until the column is added).
  const sentCol = header.indexOf('RaterInviteSentAt');

  const now = new Date();
  const pendingByRater = {}; // uppercased EmpNo -> { empNo, name, email, nominatorNames, rowNumbers }

  for (let i = 1; i < data.length; i++) {
    const row = data[i];
    if (sentCol > -1 && row[sentCol]) continue; // already invited for this row

    const empNo = row[empNoCol];
    if (!empNo) continue;
    const key = String(empNo).trim().toUpperCase();
    if (!pendingByRater[key]) {
      pendingByRater[key] = { empNo: empNo, name: row[nameCol], email: row[emailCol], nominatorNames: [], rowNumbers: [] };
    }
    pendingByRater[key].nominatorNames.push(row[nominatorNameCol]);
    pendingByRater[key].rowNumbers.push(i + 1); // 1-indexed for Range
  }

  let sentCount = 0;
  for (const key in pendingByRater) {
    const rater = pendingByRater[key];
    if (!rater.email) continue;

    const link = CITIZENSHIP_SCORING_URL + '?rater=' + encodeURIComponent(rater.empNo);
    const multiple = rater.nominatorNames.length > 1;
    const subject = 'Action needed: citizenship rating request' + (multiple ? 's' : '');
    const body =
      'Hi ' + rater.name + ',\n\n' +
      rater.nominatorNames.join(', ') + ' nominated you as a close collaborator for this cycle\'s ' +
      'citizenship rating, and the nomination' + (multiple ? 's have' : ' has') + ' been approved.\n\n' +
      'Please submit your peer rating here:\n' + link + '\n\n' +
      'If you\'ve been nominated by more than one person, this same link shows everyone you need to rate.\n\n' +
      '— ConveGenius HR';

    MailApp.sendEmail({ to: rater.email, subject: subject, body: body });
    sentCount++;

    if (sentCol > -1) {
      rater.rowNumbers.forEach(function (rowNumber) {
        sheet.getRange(rowNumber, sentCol + 1).setValue(now);
      });
    }
  }

  Logger.log('Sent ' + sentCount + ' rater invite(s).');
  return sentCount;
}

function sendSentBackEmail(nominatorName, nominatorEmail, managerNote, resubmitLink) {
  const subject = 'Action needed: please revise your citizenship nomination list';
  const body =
    'Hi ' + nominatorName + ',\n\n' +
    'Your reporting manager has reviewed your citizenship nomination list and recommended changes.\n\n' +
    (managerNote ? 'Their note: ' + managerNote + '\n\n' : '') +
    'Click below to see your list with their recommended changes already applied — review, adjust if needed, and resubmit:\n' +
    resubmitLink + '\n\n' +
    '— ConveGenius HR';

  MailApp.sendEmail({ to: nominatorEmail, subject: subject, body: body });
}

// ---- Citizenship rating submission ------------------------------------------

/**
 * Backs citizenship-scoring.html's "Submit ratings" button. A rater submits
 * all their ratees in one call: { rater:{empNo,name,email}, ratings:[
 *   { rateeEmpNo, rateeName, scores:{C1:1-5,...}, comments:{C3:"...", ...} }
 * ] }. Writes one row per (rater, ratee) pair to the Ratings sheet. A rater
 * can only rate a given ratee ONCE — if a Ratings row already exists for
 * that (rater, ratee) pair, that entry is silently skipped rather than
 * overwritten; deleting the row from the Ratings sheet is what reopens it
 * (matching getRaterAssignments()'s locking behavior).
 */
function handleSubmitRating(payload) {
  ensureSheets();

  const rater = payload.rater;
  const ratings = payload.ratings || [];

  if (!rater || !rater.empNo) {
    return { ok: false, error: 'Missing rater details.' };
  }
  if (!ratings.length) {
    return { ok: false, error: 'No ratings provided.' };
  }

  const sheet = getSheet(RATINGS_SHEET);
  const alreadyRated = getAlreadyRatedRateeEmpNos(rater.empNo);

  const now = new Date();
  let savedCount = 0;
  const skipped = [];

  ratings.forEach(function (r) {
    const rateeKey = String(r.rateeEmpNo || '').trim().toUpperCase();
    if (alreadyRated[rateeKey]) {
      skipped.push(r.rateeEmpNo); // Locked — already rated, row not deleted.
      return;
    }

    const scores = r.scores || {};
    const scoreValues = Object.keys(scores).map(function (k) { return Number(scores[k]); }).filter(function (n) { return !isNaN(n); });
    const average = scoreValues.length
      ? Math.round((scoreValues.reduce(function (a, b) { return a + b; }, 0) / scoreValues.length) * 100) / 100
      : '';

    sheet.appendRow([
      'RATING-' + Utilities.getUuid().split('-')[0].toUpperCase(),
      now,
      rater.empNo,
      rater.name,
      rater.email,
      r.rateeEmpNo,
      r.rateeName,
      average,
      JSON.stringify(scores),
      JSON.stringify(r.comments || {}),
    ]);
    savedCount++;
  });

  return { ok: true, savedCount: savedCount, skippedCount: skipped.length, skipped: skipped };
}

// ---- Helpers ------------------------------------------------------------

function findNomination(nominationId) {
  const sheet = getSheet(NOMINATIONS_SHEET);
  const data = sheet.getDataRange().getValues();
  const header = data[0];

  for (let i = 1; i < data.length; i++) {
    const row = data[i];
    if (row[header.indexOf('NominationId')] !== nominationId) continue;

    return {
      nominationId: row[header.indexOf('NominationId')],
      status: row[header.indexOf('Status')],
      managerNote: row[header.indexOf('ManagerNote')],
      nominator: {
        empNo: row[header.indexOf('NominatorEmpNo')],
        name: row[header.indexOf('NominatorName')],
        email: row[header.indexOf('NominatorEmail')],
        dept: row[header.indexOf('NominatorDept')],
        subDept: row[header.indexOf('NominatorSubDept')],
        costCenter: row[header.indexOf('NominatorCostCenter')],
        manager: row[header.indexOf('ManagerName')],
        managerEmail: row[header.indexOf('ManagerEmail')],
      },
      nominees: JSON.parse(row[header.indexOf('NomineesJSON')] || '[]'),
    };
  }
  return null;
}

/**
 * Lightweight lookup used by handleEmpLookup — finds the most recent
 * Nominations row for a given nominator EmpNo (trim/case-insensitive) without
 * pulling in the full nominee list. Returns null if the employee has never
 * submitted (or their row was deleted from the sheet by HR).
 */
function findNominationSummaryByNominatorEmpNo(empNo) {
  const sheet = getSheet(NOMINATIONS_SHEET);
  const data = sheet.getDataRange().getValues();
  const header = data[0];
  const empCol = header.indexOf('NominatorEmpNo');
  const idCol = header.indexOf('NominationId');
  const statusCol = header.indexOf('Status');
  const submittedCol = header.indexOf('SubmittedAt');
  const namesCol = header.indexOf('NomineeNames');

  const key = String(empNo).trim().toUpperCase();
  for (let i = data.length - 1; i >= 1; i--) {
    const row = data[i];
    if (String(row[empCol] || '').trim().toUpperCase() === key) {
      return {
        nominationId: row[idCol],
        status: row[statusCol],
        submittedAt: row[submittedCol],
        nomineeNames: row[namesCol],
      };
    }
  }
  return null;
}

function loadEmployees() {
  const sheet = getSheet(EMPLOYEES_SHEET);
  const data = sheet.getDataRange().getValues();
  const header = data[0];
  const byName = {};
  const byEmpNo = {};

  for (let i = 1; i < data.length; i++) {
    const row = data[i];
    const record = {
      empNo: row[header.indexOf('EmpNo')],
      name: row[header.indexOf('Name')],
      email: row[header.indexOf('Email')],
      dept: row[header.indexOf('Department')],
      subDept: row[header.indexOf('SubDepartment')],
      costCenter: row[header.indexOf('CostCenter')],
      manager: row[header.indexOf('Manager')],
    };
    if (!record.name) continue;
    if (!byName[record.name]) byName[record.name] = record; // first match wins if names collide
    byEmpNo[record.empNo] = record;
  }

  return { byName: byName, byEmpNo: byEmpNo };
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
 * dropdown, click Run) to create the "Nominations" and "ApprovedNominees"
 * tabs with the right headers. It will NOT touch "Employees" — import
 * employees_import.csv into that tab yourself.
 */
function ensureSheets() {
  const ss = SpreadsheetApp.openById(SHEET_ID);

  let nominations = ss.getSheetByName(NOMINATIONS_SHEET);
  if (!nominations) {
    nominations = ss.insertSheet(NOMINATIONS_SHEET);
  }
  if (nominations.getLastRow() === 0) {
    nominations.appendRow(NOMINATIONS_HEADER);
    nominations.setFrozenRows(1);
  }

  let approved = ss.getSheetByName(APPROVED_NOMINEES_SHEET);
  if (!approved) {
    approved = ss.insertSheet(APPROVED_NOMINEES_SHEET);
  }
  if (approved.getLastRow() === 0) {
    approved.appendRow(APPROVED_NOMINEES_HEADER);
    approved.setFrozenRows(1);
  }

  let ratings = ss.getSheetByName(RATINGS_SHEET);
  if (!ratings) {
    ratings = ss.insertSheet(RATINGS_SHEET);
  }
  if (ratings.getLastRow() === 0) {
    ratings.appendRow(RATINGS_HEADER);
    ratings.setFrozenRows(1);
  }

  if (!ss.getSheetByName(EMPLOYEES_SHEET)) {
    Logger.log('Reminder: import employees_import.csv into a tab named "Employees" before using the forms.');
  }
}

/**
 * Adds a "Citizenship Rating" menu to the Sheet UI so HR can trigger
 * sendNominationInvites() without opening the script editor. Runs
 * automatically whenever the bound Sheet is opened.
 */
function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('Citizenship Rating')
    .addItem('Send nomination invites', 'sendNominationInvites')
    .addItem('Send rater invites', 'sendRaterInvites')
    .addToUi();
}

/**
 * Emails every employee in the Employees sheet their personalized, locked
 * nomination link (NOMINATION_FORM_URL + '?emp=' + empNo). Safe to re-run —
 * skips anyone who already has a Nominations row with a Status other than
 * "Sent back", so people who already submitted (or are mid-approval/approved/
 * rejected) won't be re-emailed. People whose nomination was sent back for
 * changes ARE re-emailed here, since their locked link should still resolve
 * to the same resumable nomination via the ?id= flow behind the scenes.
 */
function sendNominationInvites() {
  ensureSheets();

  const employees = loadEmployees();
  const sheet = getSheet(NOMINATIONS_SHEET);
  const data = sheet.getDataRange().getValues();
  const header = data[0];
  const empCol = header.indexOf('NominatorEmpNo');
  const statusCol = header.indexOf('Status');

  const alreadySubmitted = {}; // uppercased EmpNo -> true
  for (let i = 1; i < data.length; i++) {
    const empNo = String(data[i][empCol] || '').trim().toUpperCase();
    const status = data[i][statusCol];
    if (empNo && status !== 'Sent back') {
      alreadySubmitted[empNo] = true;
    }
  }

  let sentCount = 0;
  for (const empNoKey in employees.byEmpNo) {
    const record = employees.byEmpNo[empNoKey];
    if (!record.empNo || !record.email) continue;

    const key = String(record.empNo).trim().toUpperCase();
    if (alreadySubmitted[key]) continue;

    const link = NOMINATION_FORM_URL + '?emp=' + encodeURIComponent(record.empNo);
    const subject = 'Action needed: nominate your close collaborators for citizenship rating';
    const body =
      'Hi ' + record.name + ',\n\n' +
      'It\'s time to nominate 5-7 people you worked closely with this cycle for the ' +
      'citizenship rating process.\n\n' +
      'Click your personal link below to submit your nomination:\n' + link + '\n\n' +
      'This link is unique to you — please don\'t forward it to anyone else.\n\n' +
      '— ConveGenius HR';

    MailApp.sendEmail({ to: record.email, subject: subject, body: body });
    sentCount++;
  }

  Logger.log('Sent ' + sentCount + ' nomination invite(s).');
  return sentCount;
}
