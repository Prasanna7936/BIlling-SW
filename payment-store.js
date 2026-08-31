/*
 * PaymentStore — localStorage-backed data layer for the Finance/Payments module.
 * Mirrors the SafeStorage CRM's LeadStore/QuotationVersionStore pattern so the
 * two apps can later share an origin/localStorage without a rewrite.
 *
 * Storage shape: { [customerId]: { customer, invoices, payments,
 *   creditNotes, paymentLinks, comments, activity, income } }
 */
(function (global) {
  var STORAGE_KEY = "safestorage_payments_v1";

  // One-time purge of the demo customer bundles earlier builds seeded into
  // this browser. Guarded by a flag rather than run on every load — an
  // unconditional wipe would clear the store on each page view and make it
  // impossible for the app to persist anything at all.
  var RESET_FLAG_KEY = "safestorage_payments_reset_v1";
  try {
    if (!localStorage.getItem(RESET_FLAG_KEY)) {
      localStorage.removeItem(STORAGE_KEY);
      localStorage.setItem(RESET_FLAG_KEY, "1");
    }
  } catch (e) {}

  function readAll() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (e) {
      return {};
    }
  }

  function writeAll(all) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
  }

  var TODAY_STR = "16/07/2026";

  // No login system exists in this app — comments/activity attribution uses
  // this fixed name, same convention as the "Finance Team" default used for
  // payment records.
  var CURRENT_USER = "Admin";

  var MONTH_ABBR = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  // "DD-Mon-YYYY hh:mm AM/PM" — combines the app's fixed demo "today" (so it
  // stays consistent with every other TODAY_STR-based timestamp) with the
  // real wall-clock time of day.
  function formatCommentTimestamp() {
    var p = TODAY_STR.split("/");
    var day = p[0], month = MONTH_ABBR[Number(p[1]) - 1] || "", year = p[2];
    var now = new Date();
    var hours = now.getHours();
    var ampm = hours >= 12 ? "PM" : "AM";
    var h12 = hours % 12 || 12;
    var mins = String(now.getMinutes()).padStart(2, "0");
    return day + "-" + month + "-" + year + " " + h12 + ":" + mins + " " + ampm;
  }

  function formatINR(amount) {
    var n = Number(amount) || 0;
    var sign = n < 0 ? "-" : "";
    return sign + "₹" + Math.abs(n).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function parseDMY(str) {
    var p = str.split("/");
    return new Date(Number(p[2]), Number(p[1]) - 1, Number(p[0]));
  }

  function formatDMY(d) {
    var dd = String(d.getDate()).padStart(2, "0");
    var mm = String(d.getMonth() + 1).padStart(2, "0");
    var yyyy = d.getFullYear();
    return dd + "/" + mm + "/" + yyyy;
  }

  function daysInMonth(year, monthIndex0) {
    return new Date(year, monthIndex0 + 1, 0).getDate();
  }

  function firstDayOfMonth(d) {
    return new Date(d.getFullYear(), d.getMonth(), 1);
  }

  function lastDayOfMonth(d) {
    return new Date(d.getFullYear(), d.getMonth() + 1, 0);
  }

  function addMonths(d, n) {
    return new Date(d.getFullYear(), d.getMonth() + n, 1);
  }

  function monthKey(d) {
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0");
  }

  function parseMonthKey(key) {
    var p = key.split("-");
    return new Date(Number(p[0]), Number(p[1]) - 1, 1);
  }

  function diffDaysInclusive(start, end) {
    return Math.round((end.getTime() - start.getTime()) / 86400000) + 1;
  }

  function prorataAmount(rate, daysInPeriod, totalDaysInMonth) {
    return Math.round((rate / totalDaysInMonth) * daysInPeriod * 100) / 100;
  }

  function round2(n) {
    return Math.round((Number(n) || 0) * 100) / 100;
  }

  // Whole calendar months completed between two dates — a month only counts
  // once its start-of-month anniversary day has been reached/passed, so
  // 15-Aug to 10-Sep is 0 completed months, not 1.
  function wholeMonthsBetween(start, end) {
    var months = (end.getFullYear() - start.getFullYear()) * 12 + (end.getMonth() - start.getMonth());
    if (end.getDate() < start.getDate()) months -= 1;
    return Math.max(0, months);
  }

  // ---- Document numbering ----
  // Every document series is continuous across ALL customers, not per
  // customer: GST requires a consecutive serial that is unique within a
  // financial year, and a per-bundle counter restarts the run for each new
  // customer (two customers would both get PI-26/27-0001). So the sequence is
  // derived by scanning every bundle in storage for the highest number already
  // issued under the same prefix, floored by a persisted high-water mark so
  // that a number can never be handed out twice (see seqFloor).

  // Indian financial year runs 1 Apr - 31 Mar, so Jan-Mar belong to the FY
  // that opened the previous April. "26/27" == FY 2026-27.
  function financialYearLabel(dmyStr) {
    var d = parseDMY(dmyStr || TODAY_STR);
    var startYear = d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1;
    return String(startYear % 100).padStart(2, "0") + "/" + String((startYear + 1) % 100).padStart(2, "0");
  }

  // Highest number ever *issued* under `prefix`, kept separately from the
  // documents themselves. Scanning the documents alone is not enough: if one
  // is ever lost — a bundle flattened by a stale saveCustomerData, one
  // customer's storage cleared — the scan drops back and the next call hands
  // out a serial that has already gone out on a document. A GST serial must
  // never repeat, so this mark only ever moves forward, and nothing below it
  // is offered again.
  var SEQ_KEY = "safestorage_payments_seq_v1";

  function readSeqMarks() {
    try {
      var raw = localStorage.getItem(SEQ_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (e) {
      return {};
    }
  }

  function seqFloor(prefix) {
    return Number(readSeqMarks()[prefix]) || 0;
  }

  function raiseSeqFloor(prefix, n) {
    var marks = readSeqMarks();
    if (n > (Number(marks[prefix]) || 0)) {
      marks[prefix] = n;
      try { localStorage.setItem(SEQ_KEY, JSON.stringify(marks)); } catch (e) {}
    }
  }

  // Highest sequence visible in storage under `prefix`, across every customer.
  // The financial year lives inside the prefix, so a new FY starts back at
  // 0001 without any extra bookkeeping.
  function scanMaxSeq(collectionKey, prefix) {
    var all = readAll();
    var max = 0;
    var re = new RegExp("^" + prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(\\d+)$");
    Object.keys(all).forEach(function (cid) {
      ((all[cid] || {})[collectionKey] || []).forEach(function (rec) {
        var m = re.exec(rec && rec.id ? rec.id : "");
        if (m) max = Math.max(max, parseInt(m[1], 10));
      });
    });
    return max;
  }

  // The number this series would hand out next. Read-only — nothing is
  // consumed, so it is safe for a form preview that may never be saved.
  function peekSeq(collectionKey, prefix) {
    return Math.max(scanMaxSeq(collectionKey, prefix), seqFloor(prefix)) + 1;
  }

  // The same number, but spent: the mark moves so no later call can offer it
  // again. Only call this when the document is about to be written — a claim
  // that is never persisted leaves a permanent gap in the series.
  function claimSeq(collectionKey, prefix) {
    var n = peekSeq(collectionKey, prefix);
    raiseSeqFloor(prefix, n);
    return n;
  }

  function seriesPrefix(docPrefix, dateStr) {
    return docPrefix + "-" + financialYearLabel(dateStr) + "-";
  }

  function peekSeriesId(collectionKey, docPrefix, dateStr) {
    var prefix = seriesPrefix(docPrefix, dateStr);
    return prefix + String(peekSeq(collectionKey, prefix)).padStart(4, "0");
  }

  function genSeriesId(collectionKey, docPrefix, dateStr) {
    var prefix = seriesPrefix(docPrefix, dateStr);
    return prefix + String(claimSeq(collectionKey, prefix)).padStart(4, "0");
  }

  // Does any customer already hold this document number? Numbers typed by
  // hand bypass the series, so they are the one remaining path that can
  // collide with a document that already exists.
  function documentIdExists(collectionKey, id) {
    var all = readAll();
    return Object.keys(all).some(function (cid) {
      return ((all[cid] || {})[collectionKey] || []).some(function (rec) {
        return rec && rec.id === id;
      });
    });
  }

  // Keeps the mark ahead of a number entered by hand, so the next auto-issued
  // document doesn't land straight back on top of it.
  function noteManualId(id) {
    var m = /^([A-Z]+-\d{2}\/\d{2}-)(\d+)$/.exec(id || "");
    if (m) raiseSeqFloor(m[1], parseInt(m[2], 10));
  }

  function genInvoiceId(dateStr) {
    return genSeriesId("invoices", "PI", dateStr);
  }

  // Preview of the next Proforma number for a form that hasn't been saved.
  // The number is only claimed when addInvoice writes the record, so two
  // forms open at the same time no longer both save under the same PI.
  function peekInvoiceId(dateStr) {
    return peekSeriesId("invoices", "PI", dateStr);
  }

  function genTaxInvoiceId(dateStr) {
    return genSeriesId("taxInvoices", "INV", dateStr);
  }

  function genCreditNoteId(dateStr) {
    return genSeriesId("creditNotes", "CN", dateStr);
  }

  // Payments and payment links are internal references rather than statutory
  // documents, so they stay a single running series with no financial-year
  // reset - but still global, so two customers never share a reference.
  function genPaymentId() {
    return "PMT-" + String(claimSeq("payments", "PMT-")).padStart(4, "0");
  }

  function genPaymentLinkId() {
    return "PL-" + String(claimSeq("paymentLinks", "PL-")).padStart(4, "0");
  }


  // Random 8-char token used in the shareable payment link URL — not a
  // sequential ID, so links can't be enumerated/guessed.
  function genLinkToken() {
    var chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
    var s = "";
    for (var i = 0; i < 8; i++) s += chars.charAt(Math.floor(Math.random() * chars.length));
    return s;
  }

  function getCustomerData(customerId) {
    var all = readAll();
    return all[customerId] || null;
  }

  // Which document collections carry a statutory series in their id.
  var SERIES_COLLECTIONS = ["invoices", "taxInvoices", "creditNotes"];

  // The financial year a document belongs to is fixed by the serial it was
  // issued under — but it was derived from the date field, which stays
  // editable afterwards. Recording the series and year on the record the
  // first time it is written means a later edit to that date can't leave a
  // document claiming a year its own number doesn't belong to. Only ever
  // fills blanks; an already-stamped record is never recomputed.
  function stampSeries(bundle) {
    SERIES_COLLECTIONS.forEach(function (key) {
      ((bundle || {})[key] || []).forEach(function (rec) {
        if (!rec || rec.series) return;
        var m = /^([A-Z]+)-(\d{2}\/\d{2})-\d+$/.exec(rec.id || "");
        if (!m) return;
        rec.series = m[1];
        rec.financialYear = m[2];
      });
    });
    return bundle;
  }

  function saveCustomerData(customerId, bundle) {
    var all = readAll();
    all[customerId] = stampSeries(bundle);
    writeAll(all);
    return bundle;
  }

  // Builds a fresh bundle from real customer data (e.g. passed in from the
  // CRM). Fields the caller doesn't have (facility/unit number, PAN, etc.)
  // are left blank. Called with no seed it yields a wholly empty workspace —
  // there is no demo customer to fall back to.
  function buildBundleFromSeed(customerId, seed) {
    seed = seed || {};
    return {
      customer: {
        name: seed.name || "",
        id: customerId,
        companyName: seed.companyName || "",
        email: seed.email || "",
        phone: seed.phone || "",
        contactPerson: seed.contactPerson || "",
        billingAddress: seed.billingAddress || "",
        businessType: "Business",
        currency: "INR",
        gstTreatment: seed.taxable ? "GST Registered Business - Regular" : "GST Unregistered Business",
        gstin: seed.gstin || "",
        gstApplicable: seed.gstApplicable || "",
        pan: "",
        placeOfSupply: seed.placeOfSupply || placeOfSupplyFromGstin(seed.gstin),
        taxable: !!seed.taxable,
        portalEnabled: true,
        facility: "",
        unitNumber: "",
        monthlyRent: Number(seed.monthlyRent) || 0,
        paymentTerms: "Due on Receipt",
        unusedCredits: 0,
        annualIncrementDate: "",
        autoBillingEnabled: true,
        billingStartDate: seed.billingStartDate || "",
        pricePerSft: Number(seed.pricePerSft) || 0,
        billingCursor: "",
        checkedOut: false,
        totalStorageArea: Number(seed.totalStorageArea) || 0,
        billingCycle: seed.billingCycle || "",
        billingFrequency: seed.billingFrequency || "",
        prorataApplicable: seed.prorataApplicable || ""
      },
      invoices: [],
      taxInvoices: [],
      payments: [],
      creditNotes: [],
      paymentLinks: [],
      comments: [],
      activity: [],
      income: []
    };
  }

  // When `seedData` is supplied (e.g. from the CRM) and no bundle exists yet
  // for this customerId, the new workspace is seeded from that real data.
  // Without it the workspace starts empty. Existing bundles are returned as-is.
  function loadOrSeed(customerId, seedData) {
    var existing = getCustomerData(customerId);
    if (existing) return existing;
    var seeded = buildBundleFromSeed(customerId, seedData);
    saveCustomerData(customerId, seeded);
    return seeded;
  }

  // `opts.autoNumbered` says the id on this record is the untouched preview
  // the form showed, not something the user typed. A preview goes stale --
  // another tab may have saved that number while this form sat open -- so it
  // is re-issued here, at the moment of writing, which is the only point the
  // series can be read and spent together. A number the user typed is never
  // silently changed; a clash is reported to them instead.
  function addInvoice(customerId, invoiceRecord, opts) {
    var bundle = getCustomerData(customerId) || loadOrSeed(customerId);
    if (opts && opts.autoNumbered) {
      invoiceRecord.id = genInvoiceId(invoiceRecord.date);
    } else if (documentIdExists("invoices", invoiceRecord.id)) {
      throw new Error("Proforma number " + invoiceRecord.id + " is already in use.");
    } else {
      noteManualId(invoiceRecord.id);
    }
    bundle.invoices = [invoiceRecord].concat(bundle.invoices || []);
    saveCustomerData(customerId, bundle);
    return bundle;
  }

  // Replaces a Draft Proforma's fields in place (same array position, same
  // id) instead of prepending a new record — used by the Edit flow, which
  // must update the existing invoice rather than create a new one.
  function updateInvoice(customerId, proformaId, patch) {
    var bundle = getCustomerData(customerId) || loadOrSeed(customerId);
    bundle.invoices = (bundle.invoices || []).map(function (inv) {
      return inv.id === proformaId ? Object.assign({}, inv, patch, { id: proformaId }) : inv;
    });
    bundle.activity = [{ text: "Proforma " + proformaId + " edited", date: TODAY_STR }].concat(bundle.activity || []);
    saveCustomerData(customerId, bundle);
    return bundle;
  }

  function addComment(customerId, text) {
    var bundle = getCustomerData(customerId) || loadOrSeed(customerId);
    var timestamp = formatCommentTimestamp();
    var comment = { author: CURRENT_USER, date: timestamp, text: text };
    bundle.comments = [comment].concat(bundle.comments || []);
    bundle.activity = [{ text: "Comment added by " + CURRENT_USER + " on " + timestamp, date: TODAY_STR }].concat(bundle.activity || []);
    saveCustomerData(customerId, bundle);
    return bundle;
  }

  function updateCustomer(customerId, patch) {
    var bundle = getCustomerData(customerId) || loadOrSeed(customerId);
    bundle.customer = Object.assign({}, bundle.customer, patch);
    saveCustomerData(customerId, bundle);
    return bundle;
  }

  // Proforma status is driven entirely by the actions below (Send, Record
  // Payment / Generate Tax Invoice, Void, Write Off, and the automatic
  // Overdue check) — there is no generic manual status setter for Proformas.

  function sendProforma(customerId, proformaId) {
    var bundle = getCustomerData(customerId) || loadOrSeed(customerId);
    bundle.invoices = (bundle.invoices || []).map(function (inv) {
      // A Draft is created with balance 0 (nothing owed yet) — Sending it is
      // what makes the full amount actually outstanding.
      return inv.id === proformaId ? Object.assign({}, inv, { status: "Sent", balance: inv.amount }) : inv;
    });
    bundle.activity = [{ text: "Proforma " + proformaId + " sent to customer", date: TODAY_STR }].concat(bundle.activity || []);
    saveCustomerData(customerId, bundle);
    return bundle;
  }

  function voidProforma(customerId, proformaId, reason) {
    var bundle = getCustomerData(customerId) || loadOrSeed(customerId);
    bundle.invoices = (bundle.invoices || []).map(function (inv) {
      return inv.id === proformaId ? Object.assign({}, inv, { status: "Void", voidReason: reason }) : inv;
    });
    bundle.activity = [{ text: "Proforma " + proformaId + " marked Void — Reason: " + reason, date: TODAY_STR }].concat(bundle.activity || []);
    saveCustomerData(customerId, bundle);
    return bundle;
  }

  // Auto-transitions a Sent Proforma to Overdue once its due date has
  // passed. Safe to call on every page load — it's a no-op once the status
  // is no longer "Sent".
  function refreshProformaOverdueStatus(customerId, proformaId) {
    var bundle = getCustomerData(customerId) || loadOrSeed(customerId);
    var proforma = (bundle.invoices || []).filter(function (i) { return i.id === proformaId; })[0];
    if (proforma && proforma.status === "Sent" && parseDMY(proforma.dueDate).getTime() < parseDMY(TODAY_STR).getTime()) {
      bundle.invoices = bundle.invoices.map(function (inv) {
        return inv.id === proformaId ? Object.assign({}, inv, { status: "Overdue" }) : inv;
      });
      bundle.activity = [{ text: "Proforma " + proformaId + " automatically marked Overdue (due date passed)", date: TODAY_STR }].concat(bundle.activity || []);
      saveCustomerData(customerId, bundle);
    }
    return bundle;
  }

  // Tax Invoice status is driven entirely by the actions below (Record
  // Payment, Void, Write Off) — there is no generic manual status setter.
  // "Overdue" is never persisted for a Tax Invoice; it's a visual-only badge
  // computed from dueDate while status is still "Sent" (see isPastDue).

  function isPastDue(dateStr) {
    return parseDMY(dateStr).getTime() < parseDMY(TODAY_STR).getTime();
  }

  // Records a payment directly against an already-generated Tax Invoice
  // (distinct from recordPayment, which converts a Proforma into a Tax
  // Invoice). Only the Tax Invoice's own status/balance change — the linked
  // Proforma is left as-is.
  function recordTaxInvoicePayment(customerId, taxInvoiceId, details) {
    var bundle = getCustomerData(customerId) || loadOrSeed(customerId);
    var taxInvoice = (bundle.taxInvoices || []).filter(function (i) { return i.id === taxInvoiceId; })[0];
    if (!taxInvoice) return null;

    var paymentId = genPaymentId();
    var paymentRecord = {
      id: paymentId,
      date: details.paymentDate,
      mode: details.paymentMethod,
      reference: details.paymentReference,
      amount: taxInvoice.amount,
      invoice: taxInvoice.proformaId || taxInvoice.id,
      taxInvoice: taxInvoice.id,
      receiptFile: details.receiptFile || null,
      recordedBy: details.recordedBy || "Finance Team",
      recordedOn: TODAY_STR
    };
    bundle.payments = [paymentRecord].concat(bundle.payments || []);

    bundle.taxInvoices = bundle.taxInvoices.map(function (inv) {
      return inv.id === taxInvoiceId ? Object.assign({}, inv, { status: "Paid", balance: 0, paymentId: paymentId }) : inv;
    });

    bundle.activity = [{ text: "Payment " + paymentId + " recorded against Tax Invoice " + taxInvoiceId + " — marked Paid", date: TODAY_STR }].concat(bundle.activity || []);

    saveCustomerData(customerId, bundle);
    return { bundle: bundle, paymentId: paymentId };
  }

  function voidTaxInvoice(customerId, taxInvoiceId, reason) {
    var bundle = getCustomerData(customerId) || loadOrSeed(customerId);
    bundle.taxInvoices = (bundle.taxInvoices || []).map(function (inv) {
      return inv.id === taxInvoiceId ? Object.assign({}, inv, { status: "Void", voidReason: reason }) : inv;
    });
    bundle.activity = [{ text: "Tax Invoice " + taxInvoiceId + " marked Void — Reason: " + reason, date: TODAY_STR }].concat(bundle.activity || []);
    saveCustomerData(customerId, bundle);
    return bundle;
  }

  function writeOffTaxInvoice(customerId, taxInvoiceId, reason) {
    var bundle = getCustomerData(customerId) || loadOrSeed(customerId);
    bundle.taxInvoices = (bundle.taxInvoices || []).map(function (inv) {
      return inv.id === taxInvoiceId ? Object.assign({}, inv, { status: "Write-off", writeOffReason: reason }) : inv;
    });
    bundle.activity = [{ text: "Tax Invoice " + taxInvoiceId + " written off — Reason: " + reason, date: TODAY_STR }].concat(bundle.activity || []);
    saveCustomerData(customerId, bundle);
    return bundle;
  }

  // Converts a Proforma into a linked Tax Invoice. The Proforma is kept as-is
  // (status becomes "Converted") — this never deletes or replaces it.
  // `meta` is optional ({ reason, approvedBy }) — when supplied (from the
  // Generate Tax Invoice confirmation popup) it's attached to the Tax Invoice
  // and logged to activity; existing callers that omit it are unaffected.
  function generateTaxInvoiceFromProforma(customerId, proformaId, meta) {
    var bundle = getCustomerData(customerId) || loadOrSeed(customerId);
    bundle.taxInvoices = bundle.taxInvoices || [];
    var proforma = (bundle.invoices || []).filter(function (i) { return i.id === proformaId; })[0];
    if (!proforma) return bundle;
    if (proforma.taxInvoiceId) return bundle;

    var taxId = genTaxInvoiceId();
    var taxInvoice = {
      id: taxId,
      proformaId: proforma.id,
      date: TODAY_STR,
      dueDate: proforma.dueDate,
      unit: proforma.unit,
      type: proforma.type,
      amount: proforma.amount,
      balance: proforma.amount,
      status: "Sent",
      terms: proforma.terms,
      items: proforma.items,
      discount: proforma.discount,
      adjustment: proforma.adjustment,
      subTotal: proforma.subTotal,
      taxTotal: proforma.taxTotal,
      customerNotes: proforma.customerNotes,
      termsConditions: proforma.termsConditions
    };
    if (meta && meta.reason) taxInvoice.conversionReason = meta.reason;
    if (meta && meta.approvedBy) taxInvoice.approvedBy = meta.approvedBy;

    bundle.taxInvoices = [taxInvoice].concat(bundle.taxInvoices);
    bundle.invoices = bundle.invoices.map(function (inv) {
      return inv.id === proformaId ? Object.assign({}, inv, { status: "Converted", taxInvoiceId: taxId }) : inv;
    });

    var activityText = "Tax Invoice " + taxId + " generated from Proforma " + proforma.id;
    if (meta && meta.reason) activityText += " — Reason: " + meta.reason + "; Approved By: " + (meta.approvedBy || "-");
    bundle.activity = [{ text: activityText, date: TODAY_STR }].concat(bundle.activity || []);

    saveCustomerData(customerId, bundle);
    return bundle;
  }

  // Records a payment against a Proforma, converts it into a Paid Tax Invoice
  // (generating the Tax Invoice if one doesn't already exist), and updates
  // customer receivables. Never deletes the Proforma — mirrors
  // generateTaxInvoiceFromProforma's "convert, don't replace" approach.
  //
  // Pays off the Proforma's current outstanding balance (not its original
  // amount) — this matters once Partially Paid invoices exist, where balance
  // is less than amount because an earlier payment already covered part of
  // it. Always settles the balance in full (no partial-amount input here);
  // use applyPaymentAllocations for user-entered partial amounts.
  function recordPayment(customerId, proformaId, details) {
    var bundle = getCustomerData(customerId) || loadOrSeed(customerId);
    var proforma = (bundle.invoices || []).filter(function (i) { return i.id === proformaId; })[0];
    if (!proforma) return null;

    var due = Number(proforma.balance) || 0;
    var paymentId = genPaymentId();
    var paymentRecord = {
      id: paymentId,
      date: details.paymentDate,
      mode: details.paymentMethod,
      reference: details.paymentReference,
      amount: due,
      invoice: proforma.id,
      receiptFile: details.receiptFile || null,
      recordedBy: details.recordedBy || "Finance Team",
      recordedOn: TODAY_STR,
      status: details.status || "Success"
    };
    bundle.payments = [paymentRecord].concat(bundle.payments || []);

    bundle.taxInvoices = bundle.taxInvoices || [];
    var taxInvoiceId = proforma.taxInvoiceId;

    if (!taxInvoiceId) {
      taxInvoiceId = genTaxInvoiceId();
      var taxInvoice = {
        id: taxInvoiceId,
        proformaId: proforma.id,
        date: TODAY_STR,
        dueDate: proforma.dueDate,
        unit: proforma.unit,
        type: proforma.type,
        amount: proforma.amount,
        balance: 0,
        status: "Paid",
        terms: proforma.terms,
        items: proforma.items,
        discount: proforma.discount,
        adjustment: proforma.adjustment,
        subTotal: proforma.subTotal,
        taxTotal: proforma.taxTotal,
        customerNotes: proforma.customerNotes,
        termsConditions: proforma.termsConditions,
        paymentId: paymentId
      };
      bundle.taxInvoices = [taxInvoice].concat(bundle.taxInvoices);
    } else {
      bundle.taxInvoices = bundle.taxInvoices.map(function (inv) {
        return inv.id === taxInvoiceId ? Object.assign({}, inv, { status: "Paid", balance: 0, paymentId: paymentId }) : inv;
      });
    }

    bundle.invoices = bundle.invoices.map(function (inv) {
      return inv.id === proformaId ? Object.assign({}, inv, { status: "Converted", balance: 0, taxInvoiceId: taxInvoiceId }) : inv;
    });

    bundle.activity = [{ text: "Payment " + paymentId + " recorded against Proforma " + proforma.id + " — Tax Invoice " + taxInvoiceId + " marked Paid", date: TODAY_STR }].concat(bundle.activity || []);

    saveCustomerData(customerId, bundle);
    return { bundle: bundle, taxInvoiceId: taxInvoiceId, paymentId: paymentId };
  }

  // Records excess payment money as a Customer Credit — both a Credit Note
  // (audit trail, shown in the Credit Notes tab) and a bump to the
  // customer's unusedCredits summary figure, kept in sync since nothing else
  // in this app updates one without the other.
  function addCustomerCredit(customerId, amount, opts) {
    var bundle = getCustomerData(customerId) || loadOrSeed(customerId);
    var amt = Math.round((Number(amount) || 0) * 100) / 100;
    if (amt <= 0) return bundle;

    var creditNoteId = genCreditNoteId();
    var creditNote = {
      id: creditNoteId,
      date: formatDMY(new Date()),
      amount: amt,
      balance: amt,
      status: "Open",
      reason: (opts && opts.reason) || "Excess payment"
    };
    bundle.creditNotes = [creditNote].concat(bundle.creditNotes || []);
    bundle.customer.unusedCredits = Math.round((((Number(bundle.customer.unusedCredits) || 0) + amt) * 100)) / 100;

    bundle.activity = [{ text: "Customer Credit " + creditNoteId + " created for " + formatINR(amt) + " — " + creditNote.reason, date: TODAY_STR }].concat(bundle.activity || []);

    saveCustomerData(customerId, bundle);
    return bundle;
  }

  // Applies a single payment transaction (one receipt/reference/date) across
  // a manually chosen set of Proformas with manually chosen per-invoice
  // amounts. Each invoice's applied amount is capped at its own outstanding
  // balance by the caller (this just re-clamps defensively). An invoice that
  // reaches zero balance is converted into a Paid Tax Invoice, exactly like
  // recordPayment/payPaymentLink; one that's paid down but not to zero is
  // marked Partially Paid instead and stays payable for a future payment.
  //
  // creditToApply (optional, defaults to 0) lets part or all of this payment
  // be funded from the customer's existing Credit Notes instead of new cash.
  // allocations must already be in the same oldest-first order the caller's
  // FIFO logic used, since credit is consumed against that same order — the
  // first invoices in the list draw from credit before later ones do. Only
  // the cash portion of each invoice's allocation gets a Payment record: the
  // credit portion's money was already counted as a Credit entry on the
  // Statement ledger when the Credit Note was created, so giving it a
  // second Payment record here would double it. Credit Notes are consumed
  // oldest-first, closing any fully used and reducing the balance of a
  // partially used one.
  function applyPaymentAllocations(customerId, allocations, paymentDetails, creditToApply) {
    var bundle = getCustomerData(customerId) || loadOrSeed(customerId);
    bundle.taxInvoices = bundle.taxInvoices || [];
    var paymentIds = [];
    var taxInvoiceIds = [];
    var totalApplied = 0;
    var creditRemaining = Math.round((Number(creditToApply) || 0) * 100) / 100;
    var totalCreditConsumed = 0;
    var invoicesTouched = 0;

    (allocations || []).forEach(function (alloc) {
      var proforma = (bundle.invoices || []).filter(function (i) { return i.id === alloc.proformaId; })[0];
      if (!proforma) return;
      var due = Math.round((Number(proforma.balance) || 0) * 100) / 100;
      var applied = Math.min(Math.round((Number(alloc.amount) || 0) * 100) / 100, due);
      if (applied <= 0) return;
      invoicesTouched++;

      var creditPortion = Math.min(applied, Math.max(creditRemaining, 0));
      var cashPortion = Math.round((applied - creditPortion) * 100) / 100;
      creditRemaining = Math.round((creditRemaining - creditPortion) * 100) / 100;
      totalCreditConsumed = Math.round((totalCreditConsumed + creditPortion) * 100) / 100;

      var paymentId = null;
      if (cashPortion > 0) {
        paymentId = genPaymentId();
        paymentIds.push(paymentId);
        bundle.payments = [{
          id: paymentId,
          date: paymentDetails.paymentDate,
          mode: paymentDetails.paymentMode,
          reference: paymentDetails.referenceNumber || "",
          amount: cashPortion,
          invoice: proforma.id,
          receiptFile: paymentDetails.receiptFile || null,
          notes: paymentDetails.notes || "",
          recordedBy: paymentDetails.recordedBy || "Finance Team",
          recordedOn: TODAY_STR,
          status: "Success"
        }].concat(bundle.payments || []);
      }

      var newBalance = Math.round((due - applied) * 100) / 100;
      var fullyPaid = newBalance <= 0;

      if (fullyPaid) {
        var taxInvoiceId = proforma.taxInvoiceId;
        if (!taxInvoiceId) {
          taxInvoiceId = genTaxInvoiceId();
          bundle.taxInvoices = [{
            id: taxInvoiceId,
            proformaId: proforma.id,
            date: TODAY_STR,
            dueDate: proforma.dueDate,
            unit: proforma.unit,
            type: proforma.type,
            amount: proforma.amount,
            balance: 0,
            status: "Paid",
            terms: proforma.terms,
            items: proforma.items,
            discount: proforma.discount,
            adjustment: proforma.adjustment,
            subTotal: proforma.subTotal,
            taxTotal: proforma.taxTotal,
            customerNotes: proforma.customerNotes,
            termsConditions: proforma.termsConditions,
            paymentId: paymentId
          }].concat(bundle.taxInvoices);
        } else {
          bundle.taxInvoices = bundle.taxInvoices.map(function (inv) {
            return inv.id === taxInvoiceId ? Object.assign({}, inv, { status: "Paid", balance: 0, paymentId: paymentId || inv.paymentId }) : inv;
          });
        }
        taxInvoiceIds.push(taxInvoiceId);
        bundle.invoices = bundle.invoices.map(function (inv) {
          return inv.id === proforma.id ? Object.assign({}, inv, { status: "Converted", balance: 0, taxInvoiceId: taxInvoiceId }) : inv;
        });
      } else {
        bundle.invoices = bundle.invoices.map(function (inv) {
          return inv.id === proforma.id ? Object.assign({}, inv, { status: "Partially Paid", balance: newBalance }) : inv;
        });
      }

      totalApplied = Math.round((totalApplied + applied) * 100) / 100;
    });

    if (totalCreditConsumed > 0) {
      var stillToConsume = totalCreditConsumed;
      var openNotesOldestFirst = (bundle.creditNotes || [])
        .filter(function (c) { return c.status === "Open"; })
        .sort(function (a, b) { return parseDMY(a.date).getTime() - parseDMY(b.date).getTime(); });
      var noteUpdates = {};
      openNotesOldestFirst.forEach(function (note) {
        if (stillToConsume <= 0) return;
        var noteBalance = Math.round((Number(note.balance) || 0) * 100) / 100;
        var take = Math.min(noteBalance, stillToConsume);
        stillToConsume = Math.round((stillToConsume - take) * 100) / 100;
        var remainingBalance = Math.round((noteBalance - take) * 100) / 100;
        noteUpdates[note.id] = { balance: remainingBalance, status: remainingBalance <= 0 ? "Closed" : "Open" };
      });
      bundle.creditNotes = (bundle.creditNotes || []).map(function (c) {
        return noteUpdates[c.id] ? Object.assign({}, c, noteUpdates[c.id]) : c;
      });
      bundle.customer.unusedCredits = Math.max(0, Math.round((((Number(bundle.customer.unusedCredits) || 0) - totalCreditConsumed) * 100)) / 100);
    }

    var activityText = "Payment recorded — " + formatINR(totalApplied) + " applied across " + invoicesTouched + " proforma invoice(s)";
    if (totalCreditConsumed > 0) activityText += " (" + formatINR(totalCreditConsumed) + " from Customer Credit)";
    bundle.activity = [{ text: activityText, date: TODAY_STR }].concat(bundle.activity || []);

    saveCustomerData(customerId, bundle);
    return { bundle: bundle, paymentIds: paymentIds, taxInvoiceIds: taxInvoiceIds, totalApplied: totalApplied, totalCreditConsumed: totalCreditConsumed };
  }

  // Creates a shareable Payment Link covering one or more Sent/Overdue
  // Proformas. Invoices are stored oldest-first so a later (possibly partial)
  // payment settles the oldest debt first — see payPaymentLink.
  function createPaymentLink(customerId, opts) {
    var bundle = getCustomerData(customerId) || loadOrSeed(customerId);
    var invoiceIds = opts.invoiceIds || [];
    var invoices = (bundle.invoices || []).filter(function (i) { return invoiceIds.indexOf(i.id) !== -1; });
    invoices.sort(function (a, b) { return parseDMY(a.date).getTime() - parseDMY(b.date).getTime(); });

    var total = invoices.reduce(function (s, i) { return s + (Number(i.balance) || 0); }, 0);
    var token = genLinkToken();
    var id = genPaymentLinkId();
    var paymentLink = {
      id: id,
      linkToken: token,
      link: "https://pay.safestorage.in/pay/" + token,
      date: TODAY_STR,
      expiryDate: opts.expiryDate,
      invoiceIds: invoices.map(function (i) { return i.id; }),
      allowPartial: !!opts.allowPartial,
      remarks: opts.remarks || "",
      amount: total,
      status: "Active",
      paidAmount: null,
      paidDate: null
    };

    bundle.paymentLinks = [paymentLink].concat(bundle.paymentLinks || []);
    bundle.activity = [{ text: "Payment Link " + id + " created for " + invoices.length + " invoice(s) — " + formatINR(total), date: TODAY_STR }].concat(bundle.activity || []);
    saveCustomerData(customerId, bundle);
    return { bundle: bundle, paymentLink: paymentLink };
  }

  // A real payment link URL carries only its token, not the customer — this
  // scans every customer's bundle to find the match, same as a backend would
  // look one up by token in a database.
  function findPaymentLinkByToken(token) {
    var all = readAll();
    var customerIds = Object.keys(all);
    for (var i = 0; i < customerIds.length; i++) {
      var cid = customerIds[i];
      var link = ((all[cid].paymentLinks) || []).filter(function (p) { return p.linkToken === token; })[0];
      if (link) return { customerId: cid, paymentLink: link };
    }
    return null;
  }

  // Auto-expires Active links whose expiry date has passed — same pattern as
  // refreshProformaOverdueStatus. Safe to call on every load.
  function refreshPaymentLinkExpiry(customerId) {
    var bundle = getCustomerData(customerId) || loadOrSeed(customerId);
    var changed = false;
    bundle.paymentLinks = (bundle.paymentLinks || []).map(function (p) {
      if (p.status === "Active" && p.expiryDate && parseDMY(p.expiryDate).getTime() < parseDMY(TODAY_STR).getTime()) {
        changed = true;
        return Object.assign({}, p, { status: "Expired" });
      }
      return p;
    });
    if (changed) saveCustomerData(customerId, bundle);
    return bundle;
  }

  // Applies a (possibly partial) payment across a Payment Link's invoices,
  // oldest-first. An invoice that becomes fully paid is converted into a Paid
  // Tax Invoice (mirroring recordPayment's per-invoice conversion); an
  // invoice only partly paid just keeps its reduced balance and stays
  // Sent/Overdue for a future payment. The link itself is single-use — it's
  // marked Paid as soon as any amount is successfully applied through it.
  function payPaymentLink(customerId, paymentLinkId, amountPaid) {
    var bundle = getCustomerData(customerId) || loadOrSeed(customerId);
    var link = (bundle.paymentLinks || []).filter(function (p) { return p.id === paymentLinkId; })[0];
    if (!link || link.status !== "Active") return null;

    var remaining = Math.round((Number(amountPaid) || 0) * 100) / 100;
    var paymentIds = [];
    bundle.taxInvoices = bundle.taxInvoices || [];

    (link.invoiceIds || []).forEach(function (proformaId) {
      if (remaining <= 0) return;
      var proforma = (bundle.invoices || []).filter(function (i) { return i.id === proformaId; })[0];
      if (!proforma || (Number(proforma.balance) || 0) <= 0) return;

      var due = Math.round((Number(proforma.balance) || 0) * 100) / 100;
      var applied = Math.min(remaining, due);
      remaining = Math.round((remaining - applied) * 100) / 100;

      var paymentId = genPaymentId();
      paymentIds.push(paymentId);
      bundle.payments = [{
        id: paymentId,
        date: TODAY_STR,
        mode: "Paytm",
        reference: link.linkToken,
        amount: applied,
        invoice: proforma.id,
        receiptFile: null,
        recordedBy: "Customer",
        recordedOn: TODAY_STR,
        status: "Success"
      }].concat(bundle.payments || []);

      var newBalance = Math.round((due - applied) * 100) / 100;
      var fullyPaid = newBalance <= 0;

      if (fullyPaid) {
        var taxInvoiceId = proforma.taxInvoiceId;
        if (!taxInvoiceId) {
          taxInvoiceId = genTaxInvoiceId();
          bundle.taxInvoices = [{
            id: taxInvoiceId,
            proformaId: proforma.id,
            date: TODAY_STR,
            dueDate: proforma.dueDate,
            unit: proforma.unit,
            type: proforma.type,
            amount: proforma.amount,
            balance: 0,
            status: "Paid",
            terms: proforma.terms,
            items: proforma.items,
            discount: proforma.discount,
            adjustment: proforma.adjustment,
            subTotal: proforma.subTotal,
            taxTotal: proforma.taxTotal,
            customerNotes: proforma.customerNotes,
            termsConditions: proforma.termsConditions,
            paymentId: paymentId
          }].concat(bundle.taxInvoices);
        } else {
          bundle.taxInvoices = bundle.taxInvoices.map(function (inv) {
            return inv.id === taxInvoiceId ? Object.assign({}, inv, { status: "Paid", balance: 0, paymentId: paymentId }) : inv;
          });
        }
        bundle.invoices = bundle.invoices.map(function (inv) {
          return inv.id === proforma.id ? Object.assign({}, inv, { status: "Converted", balance: 0, taxInvoiceId: taxInvoiceId }) : inv;
        });
      } else {
        bundle.invoices = bundle.invoices.map(function (inv) {
          return inv.id === proforma.id ? Object.assign({}, inv, { balance: newBalance }) : inv;
        });
      }
    });

    var totalApplied = Math.round(((Number(amountPaid) || 0) - remaining) * 100) / 100;
    bundle.paymentLinks = bundle.paymentLinks.map(function (p) {
      return p.id === paymentLinkId ? Object.assign({}, p, { status: "Paid", paidAmount: totalApplied, paidDate: TODAY_STR }) : p;
    });

    bundle.activity = [{ text: "Payment Link " + paymentLinkId + " paid — " + formatINR(totalApplied) + " applied across " + (link.invoiceIds || []).length + " invoice(s)", date: TODAY_STR }].concat(bundle.activity || []);

    saveCustomerData(customerId, bundle);
    return { bundle: bundle, paymentIds: paymentIds, appliedAmount: totalApplied };
  }

  // --- Billing engine (Storage Details is the trigger point for invoicing) ---
  // Arrears model: regular recurring invoices are generated at month-end via
  // runMonthlyBilling, tracked by customer.billingCursor ("YYYY-MM" of the last
  // month fully accounted for, whether by a regular invoice or a pro-rata one).

  function runOnboarding(customerId, opts) {
    var bundle = getCustomerData(customerId) || loadOrSeed(customerId);
    var start = parseDMY(opts.startDate);
    var monthEnd = lastDayOfMonth(start);
    var totalDays = daysInMonth(start.getFullYear(), start.getMonth());
    var periodDays = diffDaysInclusive(start, monthEnd);
    var amount = prorataAmount(opts.monthlyRent, periodDays, totalDays);
    var period = formatDMY(start) + " - " + formatDMY(monthEnd);

    var invoice = {
      id: genInvoiceId(formatDMY(monthEnd)),
      date: formatDMY(monthEnd),
      dueDate: formatDMY(monthEnd),
      amount: amount,
      balance: amount,
      status: "Sent",
      unit: bundle.customer.unitNumber,
      type: "Monthly Rental",
      period: period
    };

    bundle.invoices = [invoice].concat(bundle.invoices || []);
    bundle.customer.monthlyRent = opts.monthlyRent;
    bundle.customer.billingStartDate = opts.startDate;
    bundle.customer.autoBillingEnabled = true;
    bundle.customer.checkedOut = false;
    bundle.customer.billingCursor = monthKey(start);
    bundle.activity = [{ text: "Onboarding pro-rata proforma invoice " + invoice.id + " generated for " + period + " (" + formatINR(amount) + ")", date: invoice.date }].concat(bundle.activity || []);

    saveCustomerData(customerId, bundle);
    return bundle;
  }

  function runStorageChange(customerId, opts) {
    var bundle = getCustomerData(customerId) || loadOrSeed(customerId);
    var oldRent = bundle.customer.monthlyRent;
    var changeDate = parseDMY(opts.changeDate);
    var isIncrease = opts.newMonthlyRent > oldRent;

    bundle.customer.monthlyRent = opts.newMonthlyRent;

    if (isIncrease) {
      var monthEnd = lastDayOfMonth(changeDate);
      var totalDays = daysInMonth(changeDate.getFullYear(), changeDate.getMonth());
      var periodDays = diffDaysInclusive(changeDate, monthEnd);
      var amount = prorataAmount(opts.newMonthlyRent, periodDays, totalDays);
      var period = formatDMY(changeDate) + " - " + formatDMY(monthEnd);

      var invoice = {
        id: genInvoiceId(formatDMY(monthEnd)),
        date: formatDMY(monthEnd),
        dueDate: formatDMY(monthEnd),
        amount: amount,
        balance: amount,
        status: "Sent",
        unit: bundle.customer.unitNumber,
        type: "Monthly Rental",
        period: period
      };
      bundle.invoices = [invoice].concat(bundle.invoices || []);
      bundle.customer.billingCursor = monthKey(changeDate);
      bundle.activity = [{ text: "Storage increased (" + formatINR(oldRent) + " → " + formatINR(opts.newMonthlyRent) + ") — pro-rata proforma invoice " + invoice.id + " generated for " + period + " (" + formatINR(amount) + ")", date: invoice.date }].concat(bundle.activity || []);
    } else {
      bundle.activity = [{ text: "Storage reduced (" + formatINR(oldRent) + " → " + formatINR(opts.newMonthlyRent) + ") — no pro-rata proforma invoice; applies from the next recurring proforma invoice", date: opts.changeDate }].concat(bundle.activity || []);
    }

    saveCustomerData(customerId, bundle);
    return bundle;
  }

  function runCheckout(customerId, opts) {
    var bundle = getCustomerData(customerId) || loadOrSeed(customerId);
    var checkoutDate = parseDMY(opts.checkoutDate);
    var monthStart = firstDayOfMonth(checkoutDate);
    var totalDays = daysInMonth(checkoutDate.getFullYear(), checkoutDate.getMonth());
    var periodDays = diffDaysInclusive(monthStart, checkoutDate);
    var amount = prorataAmount(bundle.customer.monthlyRent, periodDays, totalDays);
    var period = formatDMY(monthStart) + " - " + formatDMY(checkoutDate);

    var invoice = {
      id: genInvoiceId(formatDMY(checkoutDate)),
      date: formatDMY(checkoutDate),
      dueDate: formatDMY(checkoutDate),
      amount: amount,
      balance: amount,
      status: "Sent",
      unit: bundle.customer.unitNumber,
      type: "Monthly Rental",
      period: period
    };

    bundle.invoices = [invoice].concat(bundle.invoices || []);
    bundle.customer.autoBillingEnabled = false;
    bundle.customer.checkedOut = true;
    bundle.customer.checkoutDate = opts.checkoutDate;
    bundle.customer.billingCursor = monthKey(checkoutDate);
    bundle.activity = [{ text: "Customer checked out — final pro-rata proforma invoice " + invoice.id + " generated for " + period + " (" + formatINR(amount) + "); recurring billing stopped", date: invoice.date }].concat(bundle.activity || []);

    saveCustomerData(customerId, bundle);
    return bundle;
  }

  function runMonthlyBilling(customerId) {
    var bundle = getCustomerData(customerId) || loadOrSeed(customerId);
    var c = bundle.customer;

    if (!c.autoBillingEnabled) {
      bundle.activity = [{ text: "Monthly billing run skipped — auto-billing is paused or customer has checked out", date: TODAY_STR }].concat(bundle.activity || []);
      saveCustomerData(customerId, bundle);
      return bundle;
    }

    var cursor = c.billingCursor ? parseMonthKey(c.billingCursor) : parseDMY(c.billingStartDate);
    var nextMonth = addMonths(cursor, 1);
    var monthStart = firstDayOfMonth(nextMonth);
    var monthEnd = lastDayOfMonth(nextMonth);
    var period = formatDMY(monthStart) + " - " + formatDMY(monthEnd);

    var invoice = {
      id: genInvoiceId(formatDMY(monthEnd)),
      date: formatDMY(monthEnd),
      dueDate: formatDMY(monthEnd),
      amount: c.monthlyRent,
      balance: c.monthlyRent,
      status: "Sent",
      unit: c.unitNumber,
      type: "Monthly Rental",
      period: period
    };

    bundle.invoices = [invoice].concat(bundle.invoices || []);
    bundle.customer.billingCursor = monthKey(nextMonth);
    bundle.activity = [{ text: "Recurring proforma invoice " + invoice.id + " generated for " + period + " (" + formatINR(c.monthlyRent) + ")", date: invoice.date }].concat(bundle.activity || []);

    saveCustomerData(customerId, bundle);
    return bundle;
  }

  // ---- Customer directory ----
  // The store has always been a map keyed by customer id; these are the
  // functions the dashboard needs to enumerate and grow it. There is no
  // delete: a customer's bundle holds their tax invoices, which are records
  // the business is required to retain.

  // GSTIN's first two digits are the state code. Deriving Place of Supply from
  // it keeps the tax invoice correct without asking for the state separately.
  var GST_STATE_NAMES = {
    "01": "Jammu and Kashmir", "02": "Himachal Pradesh", "03": "Punjab", "04": "Chandigarh",
    "05": "Uttarakhand", "06": "Haryana", "07": "Delhi", "08": "Rajasthan", "09": "Uttar Pradesh",
    "10": "Bihar", "11": "Sikkim", "12": "Arunachal Pradesh", "13": "Nagaland", "14": "Manipur",
    "15": "Mizoram", "16": "Tripura", "17": "Meghalaya", "18": "Assam", "19": "West Bengal",
    "20": "Jharkhand", "21": "Odisha", "22": "Chhattisgarh", "23": "Madhya Pradesh",
    "24": "Gujarat", "26": "Dadra and Nagar Haveli and Daman and Diu", "27": "Maharashtra",
    "29": "Karnataka", "30": "Goa", "31": "Lakshadweep", "32": "Kerala", "33": "Tamil Nadu",
    "34": "Puducherry", "35": "Andaman and Nicobar Islands", "36": "Telangana",
    "37": "Andhra Pradesh", "38": "Ladakh", "97": "Other Territory"
  };

  function placeOfSupplyFromGstin(gstin) {
    return GST_STATE_NAMES[String(gstin || "").substring(0, 2)] || "";
  }

  // Sequential customer id, gap-tolerant in the same scan-based way as the
  // document series above.
  function genCustomerId() {
    var max = 0;
    Object.keys(readAll()).forEach(function (id) {
      var m = /^CUST-(\d+)$/.exec(id);
      if (m) max = Math.max(max, parseInt(m[1], 10));
    });
    var next = Math.max(max, seqFloor("CUST-")) + 1;
    raiseSeqFloor("CUST-", next);
    return "CUST-" + String(next).padStart(4, "0");
  }

  // Sum of what is still owed on open Proformas - the figure each dashboard
  // row leads with.
  function openBalance(bundle) {
    var OPEN = ["Sent", "Overdue", "Partially Paid"];
    return round2(((bundle || {}).invoices || []).reduce(function (sum, inv) {
      if (OPEN.indexOf(inv.status) === -1) return sum;
      return sum + Math.max(0, Number(inv.balance) || 0);
    }, 0));
  }

  // Every customer in storage, projected down to what a list row shows.
  function listCustomers() {
    var all = readAll();
    return Object.keys(all).map(function (id) {
      var b = all[id] || {};
      var c = b.customer || {};
      return {
        id: id,
        name: c.name || "(unnamed)",
        companyName: c.companyName || "",
        email: c.email || "",
        phone: c.phone || "",
        gstin: c.gstin || "",
        taxable: !!c.taxable,
        invoiceCount: (b.invoices || []).length,
        outstanding: openBalance(b),
        unusedCredits: Number(c.unusedCredits) || 0
      };
    }).sort(function (a, b) { return a.name.localeCompare(b.name); });
  }

  // saveCustomerData is a blind write by key, so creating a customer over an
  // existing id would silently replace their whole history - refuse instead.
  function createCustomer(seed) {
    seed = seed || {};
    var id = seed.id || genCustomerId();
    if (getCustomerData(id)) throw new Error("Customer " + id + " already exists.");
    return { id: id, bundle: saveCustomerData(id, buildBundleFromSeed(id, seed)) };
  }

    // Email Automation was removed from the product. Drop the settings key a
  // previous version of the app left in this browser so it doesn't linger.
  try { localStorage.removeItem("safestorage_email_settings_v1"); } catch (e) {}

  global.PaymentStore = {
    STORAGE_KEY: STORAGE_KEY,
    TODAY_STR: TODAY_STR,
    getCustomerData: getCustomerData,
    saveCustomerData: saveCustomerData,
    loadOrSeed: loadOrSeed,
    addInvoice: addInvoice,
    updateInvoice: updateInvoice,
    addComment: addComment,
    updateCustomer: updateCustomer,
    sendProforma: sendProforma,
    voidProforma: voidProforma,
    refreshProformaOverdueStatus: refreshProformaOverdueStatus,
    isPastDue: isPastDue,
    recordTaxInvoicePayment: recordTaxInvoicePayment,
    voidTaxInvoice: voidTaxInvoice,
    writeOffTaxInvoice: writeOffTaxInvoice,
    generateTaxInvoiceFromProforma: generateTaxInvoiceFromProforma,
    recordPayment: recordPayment,
    applyPaymentAllocations: applyPaymentAllocations,
    addCustomerCredit: addCustomerCredit,
    createPaymentLink: createPaymentLink,
    findPaymentLinkByToken: findPaymentLinkByToken,
    refreshPaymentLinkExpiry: refreshPaymentLinkExpiry,
    payPaymentLink: payPaymentLink,
    runOnboarding: runOnboarding,
    runStorageChange: runStorageChange,
    runCheckout: runCheckout,
    runMonthlyBilling: runMonthlyBilling,
    listCustomers: listCustomers,
    createCustomer: createCustomer,
    genCustomerId: genCustomerId,
    genInvoiceId: genInvoiceId,
    peekInvoiceId: peekInvoiceId,
    financialYearLabel: financialYearLabel,
    placeOfSupplyFromGstin: placeOfSupplyFromGstin
  };
})(window);
