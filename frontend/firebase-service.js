import { auth, db } from "./firebase-config.js";
import {
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  sendEmailVerification,
  sendPasswordResetEmail,
  signOut,
  onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/10.12.5/firebase-auth.js";
import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  runTransaction,
  Timestamp
} from "https://www.gstatic.com/firebasejs/10.12.5/firebase-firestore.js";

export { auth, db };

const C = {
  users: "users",
  bookings: "bookings",
  reports: "reports",
  bills: "bills",
  billAccess: "billAccess",
  tests: "tests",
  packages: "packages",
  patients: "patients",
  onlineBookings: "onlineBookings",
  adminNotifications: "adminNotifications",
  bookingAuditTrail: "bookingAuditTrail",
  labAttendants: "labAttendants"
};

let lastTestsLoadInfo = {
  source: "not loaded",
  count: 0,
  firestoreCount: 0,
  jsonCount: 0,
  error: ""
};

const CACHE_TTL = {
  tests: 10 * 60 * 1000,
  testSummaries: 10 * 60 * 1000,
  patientBookings: 60 * 1000,
  onlineBookings: 45 * 1000
};
const cacheMemory = new Map();
const inFlightRequests = new Map();

function cacheRead(key) {
  const now = Date.now();
  const memory = cacheMemory.get(key);
  if (memory?.expiresAt > now) return memory.value;
  if (memory) cacheMemory.delete(key);
  try {
    const saved = JSON.parse(localStorage.getItem(key) || "null");
    if (saved?.expiresAt > now) {
      cacheMemory.set(key, saved);
      return saved.value;
    }
    if (saved) localStorage.removeItem(key);
  } catch (_err) {}
  return null;
}

function cacheWrite(key, value, ttlMs) {
  const entry = { value, expiresAt: Date.now() + ttlMs };
  cacheMemory.set(key, entry);
  try { localStorage.setItem(key, JSON.stringify(entry)); } catch (_err) {}
  return value;
}

function withRequestDedupe(key, loader) {
  if (inFlightRequests.has(key)) return inFlightRequests.get(key);
  const promise = Promise.resolve()
    .then(loader)
    .finally(() => inFlightRequests.delete(key));
  inFlightRequests.set(key, promise);
  return promise;
}

function revalidateCache(key, ttlMs, loader) {
  withRequestDedupe(`revalidate:${key}`, async () => {
    const value = await loader();
    cacheWrite(key, value, ttlMs);
    return value;
  }).catch(() => {});
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
  if (typeof AbortController === "undefined") return fetch(url, options);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function cleanEmail(email) {
  return String(email || "").trim().toLowerCase();
}

function normalizeIndianPhone(value) {
  const digits = String(value || "").replace(/\D/g, "");
  if (digits.length < 10) return "";
  return digits.slice(-10);
}

function normalizeLoginIdentifier(value) {
  const cleaned = String(value || "").trim();
  const digits = cleaned.replace(/\D/g, "");
  if (/^\+?91[\s-]?\d{10}$/.test(cleaned.replace(/\s|-/g, ""))) return digits.slice(-10);
  if (/^\d{10}$/.test(digits)) return digits;
  return cleaned.toLowerCase();
}

function normalizePatientName(value) {
  return String(value || "").trim().replace(/\s+/g, " ").toUpperCase();
}

function normalizeStaffName(value) {
  return String(value || "").trim().replace(/\s+/g, " ");
}

function looksLikeEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || "").trim());
}

function safeStaffName(...values) {
  for (const value of values) {
    const name = normalizeStaffName(value);
    if (name && !looksLikeEmail(name)) return name;
  }
  return "";
}

function hasAssignedAttendantName(value) {
  const name = safeStaffName(value);
  return Boolean(name && !["to be assigned", "not assigned"].includes(name.toLowerCase()));
}

function profileStaffName(profile = {}, user = null) {
  return safeStaffName(
    profile.name,
    profile.displayName,
    profile.fullName,
    profile.staffName,
    profile.labAttendantName,
    user?.displayName
  );
}

async function currentStaffIdentity() {
  const user = auth.currentUser;
  if (!user) return { uid: "", name: "" };
  const snap = await getDoc(doc(db, C.users, user.uid)).catch(() => null);
  const profile = snap?.exists() ? snap.data() : {};
  return {
    uid: user.uid,
    name: profileStaffName(profile, user)
  };
}

async function resolveLabAttendantName(source = {}) {
  const direct = safeStaffName(source.labAttendantName);
  if (direct) return direct;

  const attendantId = String(source.labAttendantId || "").trim();
  if (attendantId) {
    const attendantSnap = await getDoc(doc(db, C.labAttendants, attendantId)).catch(() => null);
    if (attendantSnap?.exists()) {
      const attendant = attendantSnap.data() || {};
      const attendantName = safeStaffName(attendant.fullName, attendant.name);
      if (attendantName) return attendantName;
    }
  }

  const staffName = safeStaffName(source.staffName, source.staff);
  if (staffName) return staffName;

  const uid = String(source.createdByUid || source.createdBy || "").trim();
  if (uid && !looksLikeEmail(uid)) {
    const snap = await getDoc(doc(db, C.users, uid)).catch(() => null);
    if (snap?.exists()) {
      const profileName = profileStaffName(snap.data());
      if (profileName) return profileName;
    }
  }

  return "KhunTest Labs Staff";
}

function billNo() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

function accessToken() {
  return Array.from(crypto.getRandomValues(new Uint8Array(18))).map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function toDate(value) {
  if (!value) return null;
  if (value.toDate) return value.toDate();
  if (typeof value === "object" && typeof value.seconds === "number") {
    return new Date((value.seconds * 1000) + Math.floor((value.nanoseconds || 0) / 1000000));
  }
  if (typeof value === "object" && typeof value._seconds === "number") {
    return new Date((value._seconds * 1000) + Math.floor((value._nanoseconds || 0) / 1000000));
  }
  const d = new Date(value);
  return isNaN(d.getTime()) ? null : d;
}

function normalizeDoc(snap) {
  const data = snap.data() || {};
  // The real Firestore document id must always win over any stray `id`
  // field a document's own data happens to contain (e.g. legacy imports
  // that stored billNo under `id`) - spread first, set id last.
  return { ...data, id: snap.id };
}

function waitForAuthUser() {
  if (auth.currentUser) {
    console.log("[report-auth] auth already initialized, uid:", auth.currentUser.uid);
    return Promise.resolve(auth.currentUser);
  }
  console.log("[report-auth] waiting for onAuthStateChanged before any Firestore read...");
  return new Promise((resolve, reject) => {
    const unsubscribe = onAuthStateChanged(
      auth,
      (user) => {
        unsubscribe();
        console.log("[report-auth] onAuthStateChanged resolved, uid:", user ? user.uid : "(not signed in)");
        resolve(user);
      },
      reject
    );
  });
}

function patientUidFrom(...sources) {
  for (const source of sources) {
    const uid = source?.patientUid || source?.authUid || source?.firebaseUid || source?.userId || source?.uid || "";
    if (String(uid).trim()) return String(uid).trim();
  }
  return "";
}

function hasReportValue(value) {
  return value !== null && value !== undefined && String(value).trim() !== "";
}

function firstReportValue(...values) {
  const value = values.find(hasReportValue);
  return hasReportValue(value) ? String(value) : "";
}

function canonicalResultValue(row = {}) {
  return firstReportValue(
    row.value,
    row.resultValue,
    row.result_value,
    row.finding,
    row.result,
    row.parameterValue,
    row.parameter_value,
    row.enteredValue,
    row.entered_value,
    row.testResult,
    row.test_result,
    row.finalResult,
    row.final_result,
    row.reportedValue,
    row.reported_value,
    row.observation,
    row.observedValue,
    row.observed_value
  );
}

function safeSlug(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 100) || String(Date.now());
}

function testKeywords(...values) {
  return Array.from(new Set(values
    .join(" ")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 1)));
}

function isCBCTest(test) {
  const text = `${test?.name || ""} ${test?.testName || ""} ${test?.testCode || ""}`.toLowerCase();
  return text.includes("cbc") || text.includes("complete blood count");
}

function isESRTest(test) {
  const key = String(`${test?.name || ""} ${test?.testName || ""} ${test?.testCode || ""}`).toLowerCase().replace(/[^a-z0-9]/g, "");
  return key === "esr" || key.includes("kt0239") || key.includes("erythrocytesedimentationrate");
}

function getESRParameters() {
  return [
    { code: "ESR_1ST_HOUR", name: "ESR - 1st Hour", normalRange: "Male: 0-15\nFemale: 0-20", unit: "mm/hr", esrHour: "first", sortOrder: 1 },
    { code: "ESR_2ND_HOUR", name: "ESR - 2nd Hour", normalRange: "Male: 0-30\nFemale: 0-40", unit: "mm/hr", esrHour: "second", sortOrder: 2 }
  ];
}

function getFullCBCParameters() {
  return [
    { name: "Haemoglobin", normalRange: "M: 13.2-16.6, F: 11.6-15.0", unit: "g/dL", sample: "W.B. EDTA", method: "Non-cyanide Hb" },
    { name: "WBC Count", normalRange: "4000-11000", unit: "cmm", sample: "W.B. EDTA", method: "DC Detection" },
    { name: "DIFFERENTIAL COUNT OF W.B.C", type: "heading", isHeading: true },
    { name: "Neutrophils", normalRange: "40-75", unit: "%" },
    { name: "Lymphocytes", normalRange: "20-50", unit: "%" },
    { name: "Monocytes", normalRange: "2-8", unit: "%" },
    { name: "Eosinophils", normalRange: "1-6", unit: "%" },
    { name: "Basophils", normalRange: "0-1", unit: "%" },
    { name: "RBC Count", normalRange: "3.5-5.5", unit: "mill/cumm" },
    { name: "PCV/HCT", normalRange: "34-47", unit: "%" },
    { name: "MCV", normalRange: "80-96", unit: "fL" },
    { name: "MCH", normalRange: "27.5-33.2", unit: "pg" },
    { name: "MCHC", normalRange: "33.4-35.5", unit: "%" },
    { name: "RDW-CV", normalRange: "11.0-16.0", unit: "%" },
    { name: "RDW-SD", normalRange: "35.0-56.0", unit: "fL" },
    { name: "MPV", normalRange: "6.5-12.0", unit: "fL" },
    { name: "Platelet Count", normalRange: "1,50,000-4,50,000", unit: "/µL" },
    { name: "PCT", normalRange: "0.108-0.282", unit: "%" },
    { name: "P-LCR", normalRange: "11.0-45.0", unit: "%" },
    { name: "P-LCC", normalRange: "30-90", unit: "10^9/L" },
    { name: "PDW", normalRange: "9.0-17.0", unit: "fL" }
  ].map((parameter, index) => ({ ...parameter, sortOrder: index + 1 }));
}

function normalizeParameter(row, fallback = {}) {
  const name = row.name || row.parameterName || row.parameter_name || row.parameter || fallback.name || "Result";
  return {
    name,
    normalRange: row.normalRange || row.normalValue || row.normal_value || row.normal || row.referenceRange || "",
    unit: row.unit || row.units || "",
    method: row.method || row.methodName || row.method_name || "",
    sample: row.sample || row.sampleType || row.sample_type || fallback.sample || "",
    type: row.type || "",
    isHeading: Boolean(row.isHeading || row.heading || row.type === "heading"),
    sortOrder: Number(row.sortOrder || row.sort_order || 0)
  };
}

function normalizeTest(data) {
  const name = data.name || data.testName || data.test_name || "";
  const testCode = String(data.testCode || data.test_code || data.code || data.sourceId || safeSlug(name)).trim();
  const category = data.category || "Lab Test";
  const sample = data.sample || "";
  const parameters = isCBCTest({ name, testCode })
    ? getFullCBCParameters().map((p) => normalizeParameter(p, { name, sample }))
    : isESRTest({ name, testCode })
      ? getESRParameters().map((p) => normalizeParameter(p, { name, sample }))
    : Array.isArray(data.parameters)
      ? data.parameters.map((p) => normalizeParameter(p, { name, sample }))
    : [];
  return {
    id: data.id || data.slug || safeSlug(`${testCode}-${name}`),
    testId: data.testId || data.id || data.slug || testCode,
    slug: data.slug || safeSlug(`${testCode}-${name}`),
    sno: Number(data.sno || 0),
    testCode,
    name,
    nameLower: String(data.nameLower || name).toLowerCase(),
    category,
    price: Number(data.price ?? data.priceInr ?? data.price_inr ?? 0),
    sample,
    reportTime: data.reportTime || data.report_time || data.time || "Same Day",
    isActive: data.isActive !== false && data.is_active !== 0,
    needsParameterReview: data.needsParameterReview === true,
    parameters,
    searchKeywords: Array.isArray(data.searchKeywords) && data.searchKeywords.length
      ? data.searchKeywords
      : testKeywords(testCode, name, category),
    source: data.source || null,
    sourceId: data.sourceId || null
  };
}

function summarizeTest(test) {
  const parameterCount = Array.isArray(test.parameters)
    ? test.parameters.length
    : Number(test.parameterCount || test.parameter_count || 0);
  return {
    id: test.id || test.slug || safeSlug(`${test.testCode || test.code}-${test.name || test.testName}`),
    testId: test.testId || test.id || test.slug || test.testCode || test.code || "",
    slug: test.slug || safeSlug(`${test.testCode || test.code}-${test.name || test.testName}`),
    sno: Number(test.sno || 0),
    testCode: String(test.testCode || test.test_code || test.code || test.sourceId || safeSlug(test.name || test.testName)).trim(),
    name: test.name || test.testName || test.test_name || "",
    nameLower: String(test.nameLower || test.name || test.testName || "").toLowerCase(),
    category: test.category || "Lab Test",
    price: Number(test.price ?? test.priceInr ?? test.price_inr ?? 0),
    sample: test.sample || "",
    reportTime: test.reportTime || test.report_time || test.time || "Same Day",
    isActive: test.isActive !== false && test.is_active !== 0,
    parameterCount,
    searchKeywords: Array.isArray(test.searchKeywords) && test.searchKeywords.length
      ? test.searchKeywords
      : testKeywords(test.testCode || test.test_code || test.code, test.name || test.testName, test.category),
    source: test.source || null,
    sourceId: test.sourceId || null
  };
}

function normalizeSelectedTest(data) {
  const test = normalizeTest(data);
  return {
    testId: data.testId || test.id || test.slug || test.testCode,
    id: test.id,
    testCode: test.testCode,
    name: test.name,
    category: test.category,
    price: test.price,
    sample: test.sample,
    reportTime: test.reportTime,
    parameters: test.parameters
  };
}

function stableTestKey(test) {
  return String(test?.testId || test?.id || test?.testCode || test?.slug || "").trim().toLowerCase();
}

function uniqueSelectedTests(tests) {
  const map = new Map();
  (Array.isArray(tests) ? tests : []).forEach((raw) => {
    const normalized = normalizeSelectedTest(raw || {});
    const key = stableTestKey(normalized);
    if (!key || map.has(key)) return;
    map.set(key, normalized);
  });
  return Array.from(map.values());
}

function normalizeBooking(data) {
  const selectedTests = Array.isArray(data.selectedTests)
    ? data.selectedTests.map(normalizeSelectedTest)
    : Array.isArray(data.tests)
      ? data.tests.map(normalizeSelectedTest)
    : data.test
      ? [normalizeSelectedTest({ name: data.test, price: Number(data.price || data.totalAmount || 0) })]
      : [];
  const totalAmount = Number(data.totalAmount || data.grossTotal || data.price || selectedTests.reduce((sum, t) => sum + Number(t.price || 0), 0));

  return {
    billNo: data.billNo || data.bill_no || billNo(),
    patientName: normalizePatientName(data.patientName || data.patient_name || data.name || ""),
    patientEmail: cleanEmail(data.patientEmail || data.email),
    email: cleanEmail(data.patientEmail || data.email),
    phone: String(data.phone || data.contactNo || "").trim(),
    whatsapp: String(data.whatsapp || data.phone || "").trim(),
    age: data.age || data.patientAge || "",
    gender: data.gender || "",
    selectedTests,
    tests: selectedTests,
    test: data.test || selectedTests.map((t) => t.name).filter(Boolean).join(", "),
    totalAmount,
    grossTotal: totalAmount,
    status: data.status || "Pending",
    reportReleased: Boolean(data.reportReleased),
    bookingType: data.bookingType || data.collectionType || "",
    collectionType: data.collectionType || data.bookingType || "",
    date: data.date || "",
    time: data.time || "",
    collectionDate: data.collectionDate || data.collDate || data.date || "",
    address: data.address || "",
    payment: data.payment || "",
    staff: data.staff || "Not Assigned",
    staffName: safeStaffName(data.staffName, data.staff, data.fieldBoyName),
    labAttendantId: data.labAttendantId || "",
    labAttendantName: safeStaffName(data.labAttendantName, data.staffName, data.staff, data.fieldBoyName),
    labAttendantPhone: data.labAttendantPhone || "",
    labAttendantEmployeeId: data.labAttendantEmployeeId || "",
    remoteNo: data.remoteNo || "0",
    dayNo: data.dayNo || "0",
    doctor: data.doctor || data.refDoctor || "",
    refBy: data.refBy || data.doctor || data.refDoctor || "",
    coName: data.coName || "",
    pathologyName: data.pathologyName || "BN-MAIN",
    associateLab: data.associateLab || "",
    admDate: data.admDate || "",
    collDate: data.collDate || "",
    cashReceived: Number(data.cashReceived || 0),
    cardReceived: Number(data.cardReceived || 0),
    discount: Number(data.discount || 0),
    balanceDue: Number(data.balanceDue || 0),
    remarks: data.remarks || ""
  };
}

function billTestsSnapshot(data) {
  const tests = Array.isArray(data.selectedTests) && data.selectedTests.length
    ? data.selectedTests
    : Array.isArray(data.tests)
      ? data.tests
      : data.test
        ? String(data.test).split(",").map((name) => ({ name: name.trim(), price: data.price || 0 }))
        : [];
  return tests.filter((test) => test.name || test.testName).map((test) => ({
    name: test.name || test.testName || "",
    testCode: test.testCode || test.id || "",
    category: test.category || "",
    quantity: Number(test.quantity || 1),
    price: Number(test.price || test.rate || 0),
    packageName: test.packageName || test.package || ""
  }));
}

function billSnapshot(data, existing = null) {
  const tests = billTestsSnapshot(data);
  const subtotal = Number(data.subtotal ?? tests.reduce((sum, test) => sum + (test.price * test.quantity), 0));
  const collectionCharge = Number(data.collectionCharge || 0);
  const discount = Number(data.discount || 0);
  const grandTotal = Number(data.grandTotal ?? data.totalAmount ?? data.grossTotal ?? Math.max(subtotal + collectionCharge - discount, 0));
  const amountPaid = Number(data.amountPaid ?? data.paidAmount ?? (Number(data.cashReceived || 0) + Number(data.cardReceived || 0)));
  const balanceDue = Number(data.balanceDue ?? data.dueAmount ?? Math.max(grandTotal - amountPaid, 0));
  const billNumber = existing?.billNo || data.customerBillNo || data.billNo || data.bookingId || billNo();
  const labAttendantName = safeStaffName(data.labAttendantName, data.staffName, data.staff, data.fieldBoyName);
  return {
    billId: existing?.billId || billNumber,
    billNo: billNumber,
    bookingId: data.id || data.bookingId || "",
    bookingNo: data.bookingId || data.onlineBookingId || data.id || "",
    patientId: data.patientUid || data.uid || "",
    patientName: normalizePatientName(data.patientName),
    patientEmail: cleanEmail(data.patientEmail || data.email),
    phone: data.phone || "",
    whatsapp: data.whatsapp || data.phone || "",
    age: data.age || "",
    gender: data.gender || "",
    referringDoctor: data.referringDoctor || data.doctor || data.refBy || "",
    collectionType: data.collectionType || data.bookingType || "",
    tests,
    packages: tests.filter((test) => test.packageName).map((test) => test.packageName),
    subtotal,
    collectionCharge,
    discount,
    grandTotal,
    amountPaid,
    balanceDue,
    paymentMode: data.paymentMode || data.payment || "",
    paymentStatus: data.paymentStatus || (balanceDue <= 0 ? "Paid" : "Pending"),
    transactionId: data.transactionId || "",
    labAttendantId: data.labAttendantId || "",
    labAttendantName,
    staffName: safeStaffName(data.staffName),
    labAttendantPhone: data.labAttendantPhone || "",
    labAttendantEmployeeId: data.labAttendantEmployeeId || "",
    createdByUid: data.createdByUid || "",
    createdByName: safeStaffName(data.createdByName),
    cashierName: safeStaffName(data.cashierName),
    remarks: data.remarks || data.notes || "",
    billDate: existing?.billDate || new Date().toISOString(),
    accessToken: existing?.accessToken || accessToken(),
    revised: Boolean(existing?.revised),
    updatedAt: serverTimestamp()
  };
}

async function findBillForBooking(data) {
  const billNumber = String(data.customerBillNo || data.billNo || data.bookingId || "");
  if (billNumber) {
    const direct = await getDoc(doc(db, C.bills, billNumber)).catch(() => null);
    if (direct?.exists()) return normalizeDoc(direct);
  }
  const bookingId = data.id || data.bookingId || "";
  if (bookingId) {
    const snap = await getDocs(query(collection(db, C.bills), where("bookingId", "==", bookingId), limit(1))).catch(() => null);
    if (snap && !snap.empty) return normalizeDoc(snap.docs[0]);
  }
  return null;
}

async function findBookingForBill(bill = {}) {
  const bookingId = String(bill.bookingId || bill.bookingNo || "").trim();
  if (bookingId) {
    const direct = await getDoc(doc(db, C.bookings, bookingId)).catch(() => null);
    if (direct?.exists()) return normalizeDoc(direct);
  }
  const billNoValue = String(bill.billNo || "").trim();
  if (billNoValue) {
    const snap = await getDocs(query(collection(db, C.bookings), where("billNo", "==", billNoValue), limit(1))).catch(() => null);
    if (snap && !snap.empty) return normalizeDoc(snap.docs[0]);
  }
  return null;
}

async function withResolvedLabAttendant(bill = {}) {
  const booking = await findBookingForBill(bill).catch(() => null);
  const resolvedLabAttendantName = await resolveLabAttendantName({
    ...bill,
    ...(booking || {})
  }).catch(() => "KhunTest Labs Staff");
  return {
    ...bill,
    labAttendantName: hasAssignedAttendantName(bill.labAttendantName) ? safeStaffName(bill.labAttendantName) : safeStaffName(booking?.labAttendantName, bill.labAttendantName),
    labAttendantId: bill.labAttendantId || booking?.labAttendantId || "",
    labAttendantPhone: bill.labAttendantPhone || booking?.labAttendantPhone || "",
    labAttendantEmployeeId: bill.labAttendantEmployeeId || booking?.labAttendantEmployeeId || "",
    staffName: safeStaffName(bill.staffName, booking?.staffName, booking?.staff),
    createdByName: safeStaffName(bill.createdByName, booking?.createdByName),
    createdByUid: bill.createdByUid || booking?.createdByUid || (!looksLikeEmail(booking?.createdBy) ? booking?.createdBy : ""),
    resolvedLabAttendantName
  };
}

function normalizeResult(row) {
  const value = canonicalResultValue(row);
  const parameterName = row.parameterName || row.parameter_name || row.parameter || row.name || "";
  const parameterCode = row.parameterCode || row.parameter_code || row.code || "";
  return {
    category: row.category || row.department || row.section || "",
    testName: row.testName || row.test_name || row.name || "",
    parameterName,
    parameterId: row.parameterId || row.parameter_id || parameterCode || "",
    parameterCode,
    resultValue: value,
    value,
    finding: value,
    valueType: row.valueType || row.value_type || (hasReportValue(value) && /^-?\d+(\.\d+)?$/.test(value.trim()) ? "numeric" : "text"),
    isEntered: row.isEntered === true || row.is_entered === true || hasReportValue(value),
    normalRange: row.normalRange || row.normalValue || row.normal_value || row.normal || row.referenceRange || "",
    normalValue: row.normalRange || row.normalValue || row.normal_value || row.normal || row.referenceRange || "",
    unit: row.unit || row.units || "",
    method: row.method || row.methodName || row.method_name || "",
    sample: row.sample || row.sampleType || row.sample_type || "",
    comment: row.comment || row.remarks || "",
    esrHour: row.esrHour || "",
    details: row.details || [],
    isHeading: Boolean(row.isHeading || row.heading || row.type === "heading")
  };
}

export async function loginUser(email, password) {
  const identifier = normalizeLoginIdentifier(email);
  const loginEmail = await resolvePatientLoginEmail(identifier);
  const cred = await signInWithEmailAndPassword(auth, loginEmail, password);
  console.info("[Firebase login] Auth succeeded.");
  console.info("[Firebase login] Current UID exists:", Boolean(cred.user?.uid), cred.user?.uid || "");
  console.info("[Firebase login] User profile read started.");
  const profileSnap = await getDoc(doc(db, C.users, cred.user.uid));
  if (!profileSnap.exists()) throw new Error("User profile not found in Firestore.");
  const profile = normalizeDoc(profileSnap);
  console.info("[Firebase login] User role:", profile.role || "missing");
  console.info("[Firebase login] Active status:", {
    isActive: profile.isActive === true,
    active: profile.active === true
  });
  if ((profile.role === "admin" || profile.role === "staff") && !isProfileActive(profile)) throw new Error("This account is inactive.");
  if (profile.role === "patient" && profile.isActive === false) throw new Error("This account is inactive.");
  const token = await cred.user.getIdToken();
  localStorage.setItem("auth_user", JSON.stringify(profile));
  localStorage.setItem("auth_token", cred.user.uid);
  if (profile.role === "patient") {
    localStorage.setItem("patientToken", token);
    localStorage.setItem("authToken", token);
    localStorage.setItem("patientUser", JSON.stringify(profile));
  }
  return profile;
}

async function resolvePatientLoginEmail(identifier) {
  if (!identifier) throw new Error("Enter your registered mobile number or email.");
  if (identifier.includes("@")) return cleanEmail(identifier);

  const phone = normalizeIndianPhone(identifier);
  if (!phone) throw new Error("Enter a valid 10-digit mobile number.");

  const phoneCandidates = Array.from(new Set([
    phone,
    "0" + phone,
    "91" + phone,
    "+91" + phone,
    "+91 " + phone,
    phone.replace(/(\d{5})(\d{5})/, "$1 $2"),
    phone.replace(/(\d{5})(\d{5})/, "$1-$2")
  ]));

  const collectionsToSearch = [C.users, C.patients];
  const fieldsToSearch = ["normalizedPhone", "phone", "whatsapp", "mobile"];

  for (const collectionName of collectionsToSearch) {
    for (const field of fieldsToSearch) {
      const values = field === "normalizedPhone" ? [phone] : phoneCandidates;
      for (const candidate of values) {
        const snap = await getDocs(query(collection(db, collectionName), where(field, "==", candidate), limit(1)));
        if (!snap.empty) {
          const profile = normalizeDoc(snap.docs[0]);
          const profileEmail = cleanEmail(profile.email);
          if (profileEmail) return profileEmail;
        }
      }
    }
  }

  throw new Error("Mobile number/email or password is incorrect.");
}

export async function requireAuth() {
  const user = await new Promise((resolve) => {
    const unsub = onAuthStateChanged(auth, (current) => {
      unsub();
      resolve(current);
    });
  });
  if (!user) throw new Error("Please login first.");
  return user;
}

export async function getCurrentUserProfile() {
  const user = await requireAuth();
  const snap = await getDoc(doc(db, C.users, user.uid));
  if (!snap.exists()) throw new Error("User profile not found in Firestore.");
  return normalizeDoc(snap);
}

export async function isAdmin() {
  const profile = await getCurrentUserProfile().catch(() => null);
  return Boolean(profile && profile.role === "admin" && isProfileActive(profile));
}

export function isProfileActive(profile) {
  return profile?.isActive === true || profile?.active === true;
}

export async function logoutUser() {
  await signOut(auth);
  localStorage.removeItem("auth_token");
  localStorage.removeItem("auth_user");
  localStorage.removeItem("kt_session");
  localStorage.removeItem("patientToken");
  localStorage.removeItem("authToken");
  localStorage.removeItem("patientUser");
}

export async function getCurrentUserRole() {
  const user = await new Promise((resolve) => {
    const unsub = onAuthStateChanged(auth, (current) => {
      unsub();
      resolve(current);
    });
  });
  if (!user) return null;
  const snap = await getDoc(doc(db, C.users, user.uid));
  if (!snap.exists()) return null;
  const profile = normalizeDoc(snap);
  if (profile.role === "admin" || profile.role === "staff") return isProfileActive(profile) ? profile.role : null;
  return profile.isActive === false ? null : profile.role;
}

export async function registerPatient({ name, email, phone, password, age, gender, address }) {
  const normalizedPhone = normalizeIndianPhone(phone);
  const loginEmail = cleanEmail(email) || (normalizedPhone ? `${normalizedPhone}@patients.khuntest.local` : "");
  const cred = await createUserWithEmailAndPassword(auth, loginEmail, password);
  const profile = {
    uid: cred.user.uid,
    name: normalizePatientName(name),
    email: loginEmail,
    contactEmail: cleanEmail(email),
    phone: phone || "",
    normalizedPhone,
    role: "patient",
    age: age || "",
    gender: gender || "",
    address: address || "",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    isActive: true
  };
  await setDoc(doc(db, C.users, cred.user.uid), profile);
  await setDoc(doc(db, C.patients, cred.user.uid), profile, { merge: true });
  // The account works without it, so a mail failure must not undo a sign-up.
  // The dashboard offers to send it again.
  if (!isPhoneOnlyEmail(loginEmail)) await sendEmailVerification(cred.user).catch((err) => console.warn("Verification email not sent", err?.code));
  const token = await cred.user.getIdToken();
  localStorage.setItem("auth_user", JSON.stringify(profile));
  localStorage.setItem("auth_token", cred.user.uid);
  localStorage.setItem("patientToken", token);
  localStorage.setItem("authToken", token);
  localStorage.setItem("patientUser", JSON.stringify(profile));
  return profile;
}

/** Accounts opened with only a mobile number get a made-up address that cannot receive mail. */
function isPhoneOnlyEmail(email) {
  return cleanEmail(email).endsWith("@patients.khuntest.local");
}

/**
 * Whether the signed-in patient has confirmed their email. Reports and bills
 * filed under an email open only once it is confirmed (see firestore.rules).
 * justVerified means the link was clicked since the last visit, so anything
 * cached from before it is out of date.
 */
export async function getEmailVerification() {
  const user = auth.currentUser;
  if (!user) return { email: "", verified: false, needed: false, justVerified: false };
  const needed = Boolean(user.email) && !isPhoneOnlyEmail(user.email);
  if (!needed) return { email: user.email || "", verified: false, needed, justVerified: false };
  const { claims } = await user.getIdTokenResult();
  if (claims.email_verified) return { email: user.email, verified: true, needed, justVerified: false };
  // The click happens in the mail app; this session only learns of it by asking.
  await user.reload().catch(() => {});
  const verified = auth.currentUser?.emailVerified === true;
  // The rules read the token, and the old one still says "not confirmed".
  if (verified) await auth.currentUser.getIdToken(true);
  return { email: user.email, verified, needed, justVerified: verified };
}

export async function resendVerificationEmail() {
  if (!auth.currentUser) throw new Error("Please log in again.");
  await sendEmailVerification(auth.currentUser);
}

export async function resetPatientPassword(email) {
  await sendPasswordResetEmail(auth, cleanEmail(email));
}

export async function resetPatientPasswordByIdentifier(identifier) {
  const normalized = normalizeLoginIdentifier(identifier);
  const email = normalized.includes("@") ? cleanEmail(normalized) : await resolvePatientLoginEmail(normalized);
  if (!email || email.endsWith("@patients.khuntest.local")) {
    throw new Error("Please contact KhunTest Labs to reset this password.");
  }
  await sendPasswordResetEmail(auth, email);
}

export async function savePatientProfile(uid, profilePatch) {
  const normalizedPhone = normalizeIndianPhone(profilePatch.phone || profilePatch.mobile || profilePatch.whatsapp);
  const clean = {
    ...profilePatch,
    name: normalizePatientName(profilePatch.name || profilePatch.patientName || ""),
    patientName: normalizePatientName(profilePatch.patientName || profilePatch.name || ""),
    email: cleanEmail(profilePatch.email),
    normalizedPhone,
    updatedAt: serverTimestamp()
  };
  await setDoc(doc(db, C.users, uid), clean, { merge: true });
  await setDoc(doc(db, C.patients, uid), clean, { merge: true });
  return clean;
}

export async function createBooking(bookingData) {
  const booking = normalizeBooking(bookingData);
  const now = serverTimestamp();
  const staffIdentity = await currentStaffIdentity();
  const staffName = safeStaffName(booking.labAttendantName, booking.staffName, booking.staff);
  const docRef = await addDoc(collection(db, C.bookings), {
    ...booking,
    createdByUid: booking.createdByUid || staffIdentity.uid,
    createdByName: safeStaffName(booking.createdByName, staffName),
    labAttendantName: safeStaffName(booking.labAttendantName, staffName),
    createdAt: now,
    updatedAt: now
  });
  await updateDoc(docRef, { id: docRef.id });
  return {
    id: docRef.id,
    ...booking,
    createdByUid: booking.createdByUid || staffIdentity.uid,
    createdByName: safeStaffName(booking.createdByName, staffName),
    labAttendantName: safeStaffName(booking.labAttendantName, staffName)
  };
}

export async function createOnlineBooking(bookingData) {
  const user = await requireAuth();
  const bookingId = bookingData.bookingId || `OB${Date.now()}`;
  const idempotencyKey = String(bookingData.idempotencyKey || bookingData.idempotency_key || bookingId).trim();
  const tests = uniqueSelectedTests(bookingData.tests);
  if (!tests.length) throw new Error("Please add at least one unique test.");
  const subtotal = Number(bookingData.subtotal || tests.reduce((sum, test) => sum + Number(test.price || 0), 0));
  const collectionCharge = Number(bookingData.collectionCharge || 0);
  const discount = Number(bookingData.discount || 0);
  const totalAmount = Number(bookingData.totalAmount || Math.max(subtotal + collectionCharge - discount, 0));
  const paymentStatus = bookingData.paymentStatus || (Number(bookingData.paidAmount || 0) >= totalAmount ? "Paid" : "Pending");
  const payload = {
    bookingId,
    idempotencyKey,
    patientUid: user.uid,
    patientName: normalizePatientName(bookingData.patientName || ""),
    age: bookingData.age || "",
    dob: bookingData.dob || "",
    gender: bookingData.gender || "",
    phone: String(bookingData.phone || "").trim(),
    whatsapp: String(bookingData.whatsapp || bookingData.phone || "").trim(),
    email: cleanEmail(bookingData.email || user.email),
    patientEmail: cleanEmail(bookingData.email || user.email),
    address: bookingData.address || "",
    city: bookingData.city || "",
    pincode: bookingData.pincode || "",
    collectionType: bookingData.collectionType || "Home Collection",
    bookingType: bookingData.collectionType || "Home Collection",
    preferredDate: bookingData.preferredDate || "",
    preferredTime: bookingData.preferredTime || "",
    date: bookingData.preferredDate || "",
    time: bookingData.preferredTime || "",
    referringDoctor: bookingData.referringDoctor || "",
    doctor: bookingData.referringDoctor || "",
    refBy: bookingData.referringDoctor || "",
    notes: bookingData.notes || "",
    remarks: bookingData.remarks || bookingData.notes || "",
    tests,
    selectedTests: tests,
    bookingItems: tests.map((test, index) => ({
      bookingId,
      patientUid: user.uid,
      testId: test.testId || test.id || test.testCode,
      testCode: test.testCode || "",
      testName: test.name || "",
      selectedBy: user.uid,
      selectedAt: new Date().toISOString(),
      source: "booking",
      displayOrder: index + 1
    })),
    test: tests.map((test) => test.name).join(", "),
    subtotal,
    collectionCharge,
    discount,
    totalAmount,
    grossTotal: totalAmount,
    paidAmount: Number(bookingData.paidAmount || 0),
    dueAmount: Number(bookingData.dueAmount ?? Math.max(totalAmount - Number(bookingData.paidAmount || 0), 0)),
    paymentMode: bookingData.paymentMode || "Pay Later",
    paymentStatus,
    transactionId: bookingData.transactionId || "",
    labAttendantId: null,
    labAttendantName: "To Be Assigned",
    labAttendantPhone: "",
    labAttendantEmployeeId: "",
    bookingStatus: bookingData.bookingStatus || "New",
    status: bookingData.bookingStatus || "New",
    source: "online",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  };
  let savedCollection = C.onlineBookings;
  let savedId = bookingId;
  try {
    const bookingRef = doc(db, C.onlineBookings, idempotencyKey);
    await runTransaction(db, async (transaction) => {
      const existing = await transaction.get(bookingRef);
      if (existing.exists()) {
        const existingData = existing.data() || {};
        if (existingData.patientUid && existingData.patientUid !== user.uid) {
          throw new Error("This booking request does not belong to the signed-in patient.");
        }
        savedId = existing.id;
        return;
      }
      transaction.set(bookingRef, payload);
    });
  } catch (err) {
    if (!String(err?.message || "").includes("signed-in patient")) {
      const fallbackRef = doc(db, C.bookings, idempotencyKey);
      const existingFallback = await getDoc(fallbackRef).catch(() => null);
      if (existingFallback?.exists()) {
        const existingData = existingFallback.data() || {};
        if (existingData.patientUid && existingData.patientUid !== user.uid) {
          throw new Error("This booking request does not belong to the signed-in patient.");
        }
      } else {
        await setDoc(fallbackRef, {
          ...payload,
          onlineBookingId: bookingId,
          source: "online",
          status: payload.bookingStatus
        }, { merge: false });
      }
      savedCollection = C.bookings;
      savedId = fallbackRef.id;
    } else {
      throw err;
    }
  }
  await savePatientProfile(user.uid, {
    uid: user.uid,
    name: payload.patientName,
    email: payload.email,
    phone: payload.phone,
    whatsapp: payload.whatsapp,
    age: payload.age,
    dob: payload.dob,
    gender: payload.gender,
    address: payload.address,
    city: payload.city,
    pincode: payload.pincode,
    role: "patient",
    isActive: true
  });
  await setDoc(doc(db, C.adminNotifications, `online-${bookingId}`), {
    type: "online_booking",
    bookingId,
    title: "New Online Booking",
    message: `${payload.patientName || "Patient"} requested ${tests.map((test) => test.name).join(", ") || "lab tests"}.`,
    isRead: false,
    createdAt: serverTimestamp()
  }, { merge: true }).catch(() => {});
  return { id: savedId, savedCollection, ...payload };
}

export function listenMyOnlineBookings(uid, callback, onError) {
  return onSnapshot(
    query(collection(db, C.onlineBookings), where("patientUid", "==", uid)),
    (snap) => callback(snap.docs.map(normalizeDoc).sort((a, b) => (toDate(b.createdAt)?.getTime() || 0) - (toDate(a.createdAt)?.getTime() || 0))),
    onError
  );
}

export async function getMyOnlineBookings(uid, options = {}) {
  const cleanUid = String(uid || "").trim();
  if (!cleanUid) return [];
  const limitCount = Math.max(10, Math.min(Number(options.limitCount || 25), 100));
  const cacheKey = `khuntest:online-bookings:v1:${cleanUid}:${limitCount}`;
  if (!options.forceRefresh) {
    const cached = cacheRead(cacheKey);
    if (Array.isArray(cached)) {
      revalidateCache(cacheKey, CACHE_TTL.onlineBookings, () => getMyOnlineBookings(cleanUid, { ...options, forceRefresh: true }));
      return cached;
    }
  }
  return withRequestDedupe(cacheKey, async () => {
    const snap = await getDocs(query(collection(db, C.onlineBookings), where("patientUid", "==", cleanUid), limit(limitCount))).catch(() => ({ docs: [] }));
    const rows = snap.docs
      .map(normalizeDoc)
      .sort((a, b) => (toDate(b.createdAt)?.getTime() || 0) - (toDate(a.createdAt)?.getTime() || 0))
      .slice(0, limitCount);
    cacheWrite(cacheKey, rows, CACHE_TTL.onlineBookings);
    return rows;
  });
}

export function listenOnlineBookings(callback, onError) {
  return onSnapshot(query(collection(db, C.onlineBookings), orderBy("createdAt", "desc")), (snap) => callback(snap.docs.map(normalizeDoc)), onError);
}

export function listenAdminNotifications(callback, onError) {
  return onSnapshot(query(collection(db, C.adminNotifications), orderBy("createdAt", "desc")), (snap) => callback(snap.docs.map(normalizeDoc)), onError);
}

export async function markAdminNotificationRead(notificationId, readBy = "") {
  await setDoc(doc(db, C.adminNotifications, notificationId), {
    isRead: true,
    readAt: serverTimestamp(),
    readBy
  }, { merge: true });
}

export async function updateOnlineBooking(bookingId, patch, actor = {}) {
  const ref = doc(db, C.onlineBookings, bookingId);
  const before = await getDoc(ref);
  const previous = before.exists() ? before.data() : {};
  await setDoc(ref, {
    ...patch,
    updatedAt: serverTimestamp(),
    updatedBy: actor.email || actor.uid || ""
  }, { merge: true });
  await addDoc(collection(db, C.bookingAuditTrail), {
    bookingCollection: C.onlineBookings,
    bookingId,
    before: previous,
    after: patch,
    updatedAt: serverTimestamp(),
    updatedBy: actor.email || actor.uid || ""
  });
}

export async function convertOnlineBookingToBooking(onlineBooking, actor = {}) {
  const bill = onlineBooking.billNo || String(Math.floor(100000 + Math.random() * 900000));
  const payload = normalizeBooking({
    ...onlineBooking,
    billNo: bill,
    patientEmail: onlineBooking.email || onlineBooking.patientEmail,
    bookingType: onlineBooking.collectionType,
    collectionDate: onlineBooking.preferredDate || onlineBooking.collectionDate,
    date: onlineBooking.preferredDate || onlineBooking.date,
    time: onlineBooking.preferredTime || onlineBooking.time,
    payment: onlineBooking.paymentMode,
    status: "Report Entry"
  });
  const docRef = await addDoc(collection(db, C.bookings), {
    ...payload,
    onlineBookingId: onlineBooking.id || onlineBooking.bookingId,
    source: "online",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    updatedBy: actor.email || actor.uid || ""
  });
  await updateOnlineBooking(onlineBooking.id || onlineBooking.bookingId, {
    linkedBookingId: docRef.id,
    billNo: bill,
    bookingStatus: "Processing",
    status: "Processing"
  }, actor);
  return { id: docRef.id, ...payload };
}

export async function getTests({ activeOnly = true } = {}) {
  const result = await loadAvailableTests({ activeOnly });
  return result.tests;
}

async function loadTestsFromJson(activeOnly = true) {
  const response = await fetchWithTimeout("./data/tests.json", { cache: "force-cache" }, 8000);
  if (!response.ok) throw new Error(`Could not load data/tests.json (${response.status})`);
  const rows = await response.json();
  return rows
    .map((row) => normalizeTest(row))
    .filter((test) => !activeOnly || test.isActive)
    .filter((test) => test.name)
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function loadTestSummariesFromJson(activeOnly = true) {
  const response = await fetchWithTimeout("./data/tests.json", { cache: "force-cache" }, 8000);
  if (!response.ok) throw new Error(`Could not load data/tests.json (${response.status})`);
  const rows = await response.json();
  return rows
    .map((row) => summarizeTest(row))
    .filter((test) => !activeOnly || test.isActive)
    .filter((test) => test.name)
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function loadAvailableTestsFresh(activeOnly = true) {
  let firestoreError = "";
  let firestoreWasEmpty = false;
  try {
    const snap = await getDocs(collection(db, C.tests));
    const firestoreTests = snap.docs
      .map((docSnap) => normalizeTest({ ...(docSnap.data() || {}), id: docSnap.id, testId: docSnap.id }))
      .filter((test) => !activeOnly || test.isActive)
      .filter((test) => test.name)
      .sort((a, b) => a.name.localeCompare(b.name));
    if (firestoreTests.length) {
      lastTestsLoadInfo = {
        source: "firestore",
        count: firestoreTests.length,
        firestoreCount: firestoreTests.length,
        jsonCount: 0,
        error: ""
      };
      return { tests: firestoreTests, source: "firestore", error: null };
    }
    lastTestsLoadInfo = {
      source: "Firestore empty, using data/tests.json",
      count: 0,
      firestoreCount: 0,
      jsonCount: 0,
      error: ""
    };
    firestoreWasEmpty = true;
  } catch (err) {
    firestoreError = err.message || String(err);
  }

  try {
    const jsonTests = await loadTestsFromJson(activeOnly);
    const source = "data/tests.json";
    lastTestsLoadInfo = {
      source,
      count: jsonTests.length,
      firestoreCount: 0,
      jsonCount: jsonTests.length,
      error: firestoreError
    };
    return { tests: jsonTests, source, error: firestoreError || (firestoreWasEmpty ? null : null) };
  } catch (fallbackErr) {
    const message = fallbackErr.message || String(fallbackErr);
    lastTestsLoadInfo = {
      source: "none",
      count: 0,
      firestoreCount: 0,
      jsonCount: 0,
      error: message
    };
    return { tests: [], source: "none", error: message };
  }
}

export async function loadAvailableTests({ activeOnly = true, forceRefresh = false } = {}) {
  const cacheKey = `khuntest:tests:v2:${activeOnly ? "active" : "all"}`;
  if (!forceRefresh) {
    const cached = cacheRead(cacheKey);
    if (cached?.tests?.length) {
      lastTestsLoadInfo = {
        source: `cache:${cached.source || "tests"}`,
        count: cached.tests.length,
        firestoreCount: cached.source === "firestore" ? cached.tests.length : 0,
        jsonCount: cached.source === "data/tests.json" ? cached.tests.length : 0,
        error: cached.error || ""
      };
      revalidateCache(cacheKey, CACHE_TTL.tests, () => loadAvailableTestsFresh(activeOnly));
      return { ...cached, source: "cache", error: cached.error || null };
    }
  }
  return withRequestDedupe(cacheKey, async () => {
    const result = await loadAvailableTestsFresh(activeOnly);
    if (result.tests?.length) cacheWrite(cacheKey, result, CACHE_TTL.tests);
    return result;
  });
}

async function loadAvailableTestSummariesFresh(activeOnly = true) {
  let firestoreError = "";
  let firestoreWasEmpty = false;
  try {
    const snap = await getDocs(collection(db, C.tests));
    const firestoreTests = snap.docs
      .map((docSnap) => summarizeTest({ ...(docSnap.data() || {}), id: docSnap.id, testId: docSnap.id }))
      .filter((test) => !activeOnly || test.isActive)
      .filter((test) => test.name)
      .sort((a, b) => a.name.localeCompare(b.name));
    if (firestoreTests.length) return { tests: firestoreTests, source: "firestore", error: null };
    firestoreWasEmpty = true;
  } catch (err) {
    firestoreError = err.message || String(err);
  }

  try {
    const jsonTests = await loadTestSummariesFromJson(activeOnly);
    return { tests: jsonTests, source: "data/tests.json", error: firestoreError || (firestoreWasEmpty ? null : null) };
  } catch (fallbackErr) {
    const message = fallbackErr.message || String(fallbackErr);
    return { tests: [], source: "none", error: message };
  }
}

export async function loadAvailableTestSummaries({ activeOnly = true, forceRefresh = false } = {}) {
  const cacheKey = `khuntest:test-summaries:v2:${activeOnly ? "active" : "all"}`;
  if (!forceRefresh) {
    const cached = cacheRead(cacheKey);
    if (cached?.tests?.length) {
      revalidateCache(cacheKey, CACHE_TTL.testSummaries, () => loadAvailableTestSummariesFresh(activeOnly));
      return { ...cached, source: "cache", error: cached.error || null };
    }
  }
  return withRequestDedupe(cacheKey, async () => {
    const result = await loadAvailableTestSummariesFresh(activeOnly);
    if (result.tests?.length) cacheWrite(cacheKey, result, CACHE_TTL.testSummaries);
    return result;
  });
}

export function getTestsLoadInfo() {
  return { ...lastTestsLoadInfo };
}

export async function getAllBookings() {
  const snap = await getDocs(query(collection(db, C.bookings), orderBy("createdAt", "desc")));
  return snap.docs.map(normalizeDoc);
}

export async function getTodayBookings() {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  const snap = await getDocs(query(
    collection(db, C.bookings),
    where("createdAt", ">=", Timestamp.fromDate(start)),
    where("createdAt", "<", Timestamp.fromDate(end))
  ));
  return snap.docs.map(normalizeDoc).sort((a, b) => (toDate(b.createdAt)?.getTime() || 0) - (toDate(a.createdAt)?.getTime() || 0));
}

async function getPatientBookingsFresh(email, phone, identity = {}, options = {}) {
  const emailValue = cleanEmail(email);
  const uid = String(identity.uid || identity.id || identity.patientId || "").trim();
  const byId = new Map();
  const queryLimit = Math.max(10, Math.min(Number(options.limitCount || 50), 100));
  const tasks = [];
  if (emailValue) {
    tasks.push(getDocs(query(collection(db, C.bookings), where("patientEmail", "==", emailValue), limit(queryLimit))));
  }
  if (uid) {
    ["patientUid", "uid", "patientId", "userId", "firebaseUid"].forEach((field) => {
      tasks.push(getDocs(query(collection(db, C.bookings), where(field, "==", uid), limit(queryLimit))).catch(() => ({ docs: [] })));
    });
  }
  const normalizedPhone = normalizeIndianPhone(phone);
  if (normalizedPhone) {
    const candidates = Array.from(new Set([
      String(phone || "").trim(),
      normalizedPhone,
      "0" + normalizedPhone,
      "91" + normalizedPhone,
      "+91" + normalizedPhone,
      "+91 " + normalizedPhone,
      normalizedPhone.replace(/(\d{5})(\d{5})/, "$1 $2"),
      normalizedPhone.replace(/(\d{5})(\d{5})/, "$1-$2")
    ].filter(Boolean)));

    candidates.forEach((candidate) => {
      tasks.push(getDocs(query(collection(db, C.bookings), where("phone", "==", candidate), limit(queryLimit))).catch(() => ({ docs: [] })));
    });
  }
  const settled = await Promise.allSettled(tasks);
  settled.forEach((result) => {
    if (result.status !== "fulfilled") return;
    result.value.docs.map(normalizeDoc).forEach((row) => byId.set(row.id, row));
  });
  return Array.from(byId.values())
    .sort((a, b) => (toDate(b.createdAt)?.getTime() || 0) - (toDate(a.createdAt)?.getTime() || 0))
    .slice(0, queryLimit);
}

export async function getPatientBookings(email, phone, identity = {}, options = {}) {
  const emailValue = cleanEmail(email);
  const uid = String(identity.uid || identity.id || identity.patientId || "").trim();
  const normalizedPhone = normalizeIndianPhone(phone);
  const limitCount = Math.max(10, Math.min(Number(options.limitCount || 50), 100));
  const cacheKey = `khuntest:patient-bookings:v2:${uid || "no-uid"}:${emailValue || "no-email"}:${normalizedPhone || "no-phone"}:${limitCount}`;
  if (!options.forceRefresh) {
    const cached = cacheRead(cacheKey);
    if (Array.isArray(cached)) {
      revalidateCache(cacheKey, CACHE_TTL.patientBookings, () => getPatientBookingsFresh(email, phone, identity, options));
      return cached;
    }
  }
  return withRequestDedupe(cacheKey, async () => {
    const rows = await getPatientBookingsFresh(email, phone, identity, { ...options, limitCount });
    cacheWrite(cacheKey, rows, CACHE_TTL.patientBookings);
    return rows;
  });
}

export async function saveReport({ billNo, patientName, patientEmail, phone, whatsapp, tests, results, bookingId, age, gender, doctor, refBy, createdAt, collectionDate, reportingDate, esrFirstHour, esrSecondHour, patientUid, authUid, userId, patientId }) {
  const bookingSnap = bookingId ? await getDoc(doc(db, C.bookings, bookingId)).catch(() => null) : null;
  const booking = bookingSnap?.exists() ? normalizeDoc(bookingSnap) : null;
  const resolvedPatientUid = patientUidFrom({ patientUid, authUid, userId }, booking, { uid: patientId });
  if (!resolvedPatientUid) {
    throw new Error("This patient account is not linked to a Firebase user.");
  }
  const selectedTests = Array.isArray(tests) ? tests.map(normalizeSelectedTest) : [];
  const report = {
    billNo: String(billNo || ""),
    bookingId: bookingId || "",
    patientUid: resolvedPatientUid,
    patientId: patientId || booking?.patientId || bookingId || "",
    patientName: normalizePatientName(patientName),
    patientEmail: cleanEmail(patientEmail),
    phone: phone || "",
    whatsapp: whatsapp || phone || "",
    age: age || "",
    gender: gender || "",
    refBy: refBy || doctor || "",
    doctor: doctor || refBy || "",
    collectionDate: collectionDate || "",
    reportingDate: reportingDate || "",
    tests: selectedTests,
    selectedTests,
    results: Array.isArray(results) ? results.map(normalizeResult) : [],
    esrFirstHour: esrFirstHour || "",
    esrSecondHour: esrSecondHour || "",
    status: "Final",
    reportStatus: "Final",
    releasedAt: serverTimestamp(),
    createdAt: createdAt || serverTimestamp()
  };
  await setDoc(doc(db, C.reports, report.billNo), report);
  if (bookingId) {
    await updateDoc(doc(db, C.bookings, bookingId), {
      status: "Reported",
      reportReleased: true,
      reportBillNo: report.billNo,
      reportDocumentId: report.billNo,
      patientUid: resolvedPatientUid,
      reportingDate: reportingDate || "",
      updatedAt: serverTimestamp()
    });
  }
  return report;
}

export async function releaseReport(reportData) {
  return saveReport(reportData);
}

export async function getReportByBillNo(billNoValue) {
  const bill = String(billNoValue || "").trim();
  if (!bill) return null;

  // Auth must finish initializing before any Firestore read is attempted -
  // querying while auth.currentUser is still unresolved (common on mobile,
  // where persisted-session restore is slower) causes a spurious
  // "Missing or insufficient permissions" error even for the report's owner.
  const user = await waitForAuthUser();
  console.log("[report-load] getReportByBillNo start", { billNo: bill, uid: user?.uid || "(anonymous)" });

  const reportPath = `${C.reports}/${bill}`;
  let directReport = null;
  try {
    directReport = await getDoc(doc(db, C.reports, bill));
    console.log("[report-load] direct doc get", { path: reportPath, exists: directReport.exists() });
  } catch (err) {
    console.error("[report-load] permission/error on direct doc get", { path: reportPath, code: err.code, message: err.message });
  }
  if (directReport?.exists()) return normalizeDoc(directReport);

  const profileSnap = user ? await getDoc(doc(db, C.users, user.uid)).catch((err) => {
    console.error("[report-load] failed to load user profile", { uid: user.uid, code: err.code, message: err.message });
    return null;
  }) : null;
  const profile = profileSnap?.exists() ? profileSnap.data() : {};
  const email = cleanEmail(profile.email || user?.email || "");
  const patientQueries = [];
  if (user?.uid) {
    patientQueries.push(query(collection(db, C.reports), where("billNo", "==", bill), where("patientUid", "==", user.uid), where("reportStatus", "==", "Final"), limit(1)));
    patientQueries.push(query(collection(db, C.reports), where("billNo", "==", bill), where("patientUid", "==", user.uid), where("status", "==", "Final"), limit(1)));
  }
  if (email) {
    patientQueries.push(query(collection(db, C.reports), where("billNo", "==", bill), where("patientEmail", "==", email), where("reportStatus", "==", "Final"), limit(1)));
    patientQueries.push(query(collection(db, C.reports), where("billNo", "==", bill), where("patientEmail", "==", email), where("status", "==", "Final"), limit(1)));
  }
  for (const reportQuery of patientQueries) {
    const snap = await getDocs(reportQuery).catch((err) => {
      console.error("[report-load] permission/error on patient query", { billNo: bill, uid: user?.uid, email, code: err.code, message: err.message });
      return { empty: true, docs: [] };
    });
    if (!snap.empty) return normalizeDoc(snap.docs[0]);
  }

  const reportSnap = await getDocs(query(collection(db, C.reports), where("billNo", "==", bill), limit(1))).catch((err) => {
    console.error("[report-load] permission/error on fallback billNo query", { billNo: bill, uid: user?.uid, code: err.code, message: err.message });
    return { empty: true, docs: [] };
  });
  if (!reportSnap.empty) return normalizeDoc(reportSnap.docs[0]);

  const directBooking = await getDoc(doc(db, C.bookings, bill)).catch(() => null);
  const bookingDoc = directBooking?.exists()
    ? directBooking
    : (await getDocs(query(collection(db, C.bookings), where("billNo", "==", bill), limit(1))).catch(() => ({ docs: [] }))).docs[0];

  if (!bookingDoc) return null;

  const booking = normalizeDoc(bookingDoc);
  const results = Array.isArray(booking.results)
    ? booking.results
    : Array.isArray(booking.reportResults)
      ? booking.reportResults
      : Array.isArray(booking.reportValues)
        ? booking.reportValues.map((row) => ({
            category: row.category || row.department || "",
            testName: row.testName || row.test_name || row.name || booking.test || "",
            parameterName: row.parameterName || row.parameter_name || row.parameter || row.name || "",
            resultValue: firstReportValue(row.value, row.resultValue, row.result_value, row.finding, row.result, row.parameterValue, row.enteredValue, row.testResult, row.finalResult, row.reportedValue, row.observation, row.observedValue),
            normalRange: row.normalRange || row.normalValue || row.normal_value || row.normal || row.referenceRange || "",
            unit: row.unit || row.units || "",
            method: row.method || "",
            sample: row.sample || "",
            comment: row.comment || row.remarks || "",
            details: row.details || []
          }))
        : [];

  if (!booking.reportReleased && !results.length) return null;

  return {
    ...booking,
    billNo: booking.billNo || bill,
    bookingId: booking.id,
    patientName: normalizePatientName(booking.patientName || booking.patient_name || ""),
    patientEmail: cleanEmail(booking.patientEmail || booking.email),
    refBy: booking.refBy || booking.doctor || booking.refDoctor || "",
    doctor: booking.doctor || booking.refBy || booking.refDoctor || "",
    collectionDate: booking.collectionDate || booking.collDate || booking.date || "",
    reportingDate: booking.reportingDate || "",
    status: "Final",
    tests: booking.selectedTests || booking.tests || [],
    results: results.map(normalizeResult)
  };
}

export async function getReportById(reportIdValue) {
  const reportId = String(reportIdValue || "").trim();
  if (!reportId) return null;
  const user = await waitForAuthUser();
  const reportPath = `${C.reports}/${reportId}`;
  console.log("[report-load] getReportById start", { reportId, path: reportPath, uid: user?.uid || "(anonymous)" });
  try {
    const snap = await getDoc(doc(db, C.reports, reportId));
    console.log("[report-load] getReportById result", { path: reportPath, exists: snap.exists() });
    return snap.exists() ? normalizeDoc(snap) : null;
  } catch (err) {
    console.error("[report-load] permission/error on getReportById", { path: reportPath, uid: user?.uid || "(anonymous)", code: err.code, message: err.message });
    throw err;
  }
}

export async function getBookingByBillNo(billNoValue) {
  const bill = String(billNoValue || "").trim();
  if (!bill) return null;
  const direct = await getDoc(doc(db, C.bookings, bill));
  if (direct.exists()) return normalizeDoc(direct);
  const snap = await getDocs(query(collection(db, C.bookings), where("billNo", "==", bill), limit(1)));
  return snap.empty ? null : normalizeDoc(snap.docs[0]);
}

export async function createCustomerBillForBooking(bookingData, options = {}) {
  const existing = await findBillForBooking(bookingData);
  const bill = billSnapshot(bookingData, existing);
  const reprintCount = Number(existing?.reprintCount || 0) + (options.reprint ? 1 : 0);
  await setDoc(doc(db, C.bills, bill.billNo), {
    ...bill,
    reprintCount,
    createdAt: existing?.createdAt || serverTimestamp(),
    createdBy: existing?.createdBy || bookingData.createdByUid || bookingData.patientUid || "",
    createdByUid: existing?.createdByUid || bookingData.createdByUid || "",
    createdByName: existing?.createdByName || bill.createdByName || "",
    labAttendantId: existing?.labAttendantId || bill.labAttendantId || "",
    labAttendantName: hasAssignedAttendantName(existing?.labAttendantName) ? existing.labAttendantName : (bill.labAttendantName || existing?.labAttendantName || ""),
    labAttendantPhone: existing?.labAttendantPhone || bill.labAttendantPhone || "",
    labAttendantEmployeeId: existing?.labAttendantEmployeeId || bill.labAttendantEmployeeId || ""
  }, { merge: true });
  await setDoc(doc(db, C.billAccess, bill.accessToken), {
    ...bill,
    publicToken: bill.accessToken,
    updatedAt: serverTimestamp()
  }, { merge: true });
  return { ...existing, ...bill, id: bill.billNo, reprintCount };
}

export async function getCustomerBill(billNoValue, token = "") {
  const billNumber = String(billNoValue || "").trim();
  if (!billNumber) throw new Error("Bill number is required.");
  if (token) {
    const accessSnap = await getDoc(doc(db, C.billAccess, token)).catch(() => null);
    if (accessSnap?.exists()) {
      const accessBill = normalizeDoc(accessSnap);
      if (String(accessBill.billNo) === billNumber) return withResolvedLabAttendant(accessBill);
    }
  }
  const snap = await getDoc(doc(db, C.bills, billNumber));
  if (!snap.exists()) throw new Error("Bill not found.");
  const bill = normalizeDoc(snap);
  if (token && token === bill.accessToken) return withResolvedLabAttendant(bill);
  const user = auth.currentUser;
  if (!user) throw new Error("Please login to view this bill.");
  const profileSnap = await getDoc(doc(db, C.users, user.uid)).catch(() => null);
  const profile = profileSnap?.exists() ? profileSnap.data() : {};
  const isAdminUser = profile?.role === "admin" && isProfileActive(profile);
  const isPatientOwner = bill.patientId === user.uid || cleanEmail(bill.patientEmail) === cleanEmail(user.email);
  if (!isAdminUser && !isPatientOwner) throw new Error("You are not authorized to view this bill.");
  return withResolvedLabAttendant(bill);
}

export async function updateBookingStatus(bookingId, status) {
  await updateDoc(doc(db, C.bookings, bookingId), {
    status,
    updatedAt: serverTimestamp()
  });
}

export async function assignStaff(bookingId, staffName) {
  await updateDoc(doc(db, C.bookings, bookingId), {
    staff: staffName || "Not Assigned",
    updatedAt: serverTimestamp()
  });
}

export const getAllTests = getTests;

export async function searchTests(searchText = "", category = "") {
  const q = String(searchText || "").trim().toLowerCase();
  const { tests } = await loadAvailableTests();
  return tests.filter((test) => {
    if (category && test.category !== category) return false;
    if (!q) return true;
    return [test.testCode, test.name, test.category, ...(test.searchKeywords || [])].join(" ").toLowerCase().includes(q);
  });
}

export async function getTestById(testId) {
  const value = String(testId || "").trim();
  if (!value) return null;
  const direct = await getDoc(doc(db, C.tests, value));
  if (direct.exists()) return normalizeTest(normalizeDoc(direct));
  const slugValue = safeSlug(value);
  if (slugValue && slugValue !== value) {
    const slugSnap = await getDoc(doc(db, C.tests, slugValue));
    if (slugSnap.exists()) return normalizeTest(normalizeDoc(slugSnap));
  }
  const codeSnap = await getDocs(query(collection(db, C.tests), where("testCode", "==", value), limit(1)));
  if (!codeSnap.empty) return normalizeTest(normalizeDoc(codeSnap.docs[0]));
  const nameSnap = await getDocs(query(collection(db, C.tests), where("nameLower", "==", value.toLowerCase()), limit(1)));
  return nameSnap.empty ? null : normalizeTest(normalizeDoc(nameSnap.docs[0]));
}

export async function updateTest(testId, patch) {
  const existing = await getTestById(testId);
  if (!existing) throw new Error("Test not found in Firestore.");
  const ref = doc(db, C.tests, existing.id || existing.slug || safeSlug(`${existing.testCode}-${existing.name}`));
  const payload = {
    ...patch,
    price: patch.price === undefined ? existing.price : Number(patch.price || 0),
    parameters: Array.isArray(patch.parameters) ? patch.parameters.map((p) => normalizeParameter(p, { name: existing.name, sample: existing.sample })) : existing.parameters,
    updatedAt: serverTimestamp()
  };
  await setDoc(ref, payload, { merge: true });
  return { ...existing, ...payload };
}

export async function saveReportDraft(reportData) {
  const bill = String(reportData.billNo || "");
  if (!bill) throw new Error("Bill number is required.");
  const bookingSnap = reportData.bookingId ? await getDoc(doc(db, C.bookings, reportData.bookingId)).catch(() => null) : null;
  const booking = bookingSnap?.exists() ? normalizeDoc(bookingSnap) : null;
  const resolvedPatientUid = patientUidFrom(reportData, booking);
  const draft = {
    ...reportData,
    billNo: bill,
    patientUid: resolvedPatientUid || reportData.patientUid || "",
    results: Array.isArray(reportData.results) ? reportData.results.map(normalizeResult) : [],
    reportStatus: "Draft",
    status: "Draft",
    updatedAt: serverTimestamp(),
    createdAt: reportData.createdAt || serverTimestamp()
  };
  await setDoc(doc(db, C.reports, bill), draft, { merge: true });
  if (reportData.bookingId) {
    await updateDoc(doc(db, C.bookings, reportData.bookingId), {
      status: "Report Entry",
      updatedAt: serverTimestamp()
    });
  }
  return draft;
}

export const getAllReports = getReports;

export async function getPatientReports(user) {
  const email = cleanEmail(user?.email || user?.patientEmail);
  if (!email) return [];
  const snap = await getDocs(query(collection(db, C.reports), where("patientEmail", "==", email), where("reportStatus", "==", "Final"), limit(50)));
  return snap.docs.map(normalizeDoc).sort((a, b) => (toDate(b.releasedAt)?.getTime() || 0) - (toDate(a.releasedAt)?.getTime() || 0));
}

export function cleanupOldData(months = 2) {
  return deleteDataOlderThanMonths(months);
}

function csvEscape(value) {
  const text = value === undefined || value === null ? "" : String(value);
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function rowDate(row) {
  return toDate(row.createdAt) || toDate(row.releasedAt) || new Date();
}

function downloadCSV(filename, rows) {
  const blob = new Blob([rows.map((row) => row.map(csvEscape).join(",")).join("\n")], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

async function collectCsvRows(cutoffDate = null) {
  const [bookings, reportSnap] = await Promise.all([
    getAllBookings(),
    getDocs(collection(db, C.reports))
  ]);
  const reports = reportSnap.docs.map(normalizeDoc);
  const bookingRows = bookings
    .filter((b) => !cutoffDate || rowDate(b) >= cutoffDate)
    .map((b) => [
      "booking",
      b.billNo || "",
      b.patientName || "",
      b.patientEmail || b.email || "",
      b.phone || "",
      (b.selectedTests || b.tests || []).map((t) => t.name || t.testName || t.test_name).join(" | ") || b.test || "",
      b.totalAmount || b.grossTotal || b.price || 0,
      b.status || "",
      rowDate(b).toISOString()
    ]);
  const reportRows = reports
    .filter((r) => !cutoffDate || rowDate(r) >= cutoffDate)
    .map((r) => [
      "report",
      r.billNo || "",
      r.patientName || "",
      r.patientEmail || "",
      r.phone || "",
      (r.selectedTests || r.tests || []).map((t) => t.name || t.testName || t.test_name).join(" | "),
      "",
      r.status || "Final",
      rowDate(r).toISOString()
    ]);
  return [
    ["type", "billNo", "patientName", "email", "phone", "tests", "amount", "status", "date"],
    ...bookingRows,
    ...reportRows
  ];
}

export async function downloadBookingsCSV() {
  downloadCSV("khuntest-all-bookings-reports.csv", await collectCsvRows());
}

export async function downloadLastTwoMonthsCSV() {
  const cutoff = new Date();
  cutoff.setMonth(cutoff.getMonth() - 2);
  downloadCSV("khuntest-last-two-months.csv", await collectCsvRows(cutoff));
}

export async function deleteDataOlderThanTwoMonths() {
  return deleteDataOlderThanMonths(2);
}

export async function deleteDataOlderThanMonths(months = 2) {
  const cutoff = new Date();
  cutoff.setMonth(cutoff.getMonth() - Number(months || 2));
  const cutoffTs = Timestamp.fromDate(cutoff);
  const [oldBookings, oldReports] = await Promise.all([
    getDocs(query(collection(db, C.bookings), where("createdAt", "<", cutoffTs))),
    getDocs(query(collection(db, C.reports), where("createdAt", "<", cutoffTs)))
  ]);
  await Promise.all([
    ...oldBookings.docs.map((snap) => deleteDoc(doc(db, C.bookings, snap.id))),
    ...oldReports.docs.map((snap) => deleteDoc(doc(db, C.reports, snap.id)))
  ]);
  return oldBookings.size + oldReports.size;
}

export async function getReports() {
  const snap = await getDocs(collection(db, C.reports));
  return snap.docs.map(normalizeDoc);
}

export const KTFirebase = {
  auth,
  db,
  requireAuth,
  getCurrentUserProfile,
  isAdmin,
  loginUser,
  logoutUser,
  getCurrentUserRole,
  registerPatient,
  resetPatientPassword,
  savePatientProfile,
  createBooking,
  createOnlineBooking,
  listenMyOnlineBookings,
  listenOnlineBookings,
  listenAdminNotifications,
  markAdminNotificationRead,
  updateOnlineBooking,
  convertOnlineBookingToBooking,
  getMyOnlineBookings,
  getAllBookings,
  getTodayBookings,
  getPatientBookings,
  assignStaff,
  getTests,
  loadAvailableTests,
  loadAvailableTestSummaries,
  getTestsLoadInfo,
  getAllTests,
  searchTests,
  getTestById,
  updateTest,
  saveReportDraft,
  releaseReport,
  saveReport,
  getReportByBillNo,
  getBookingByBillNo,
  updateBookingStatus,
  downloadBookingsCSV,
  downloadLastTwoMonthsCSV,
  cleanupOldData,
  deleteDataOlderThanTwoMonths,
  getReports,
  getAllReports,
  getPatientReports
};

window.KTFirebase = KTFirebase;
