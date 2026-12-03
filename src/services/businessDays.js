// C-04: counts Mon-Fri business days between two timestamps (UTC calendar days) to flag
// non-spam inquiries awaiting a first staff response for >= 5 business days.
"use strict";

const OVERDUE_BUSINESS_DAYS = 5;

// Walks day by day from the start date and counts weekdays. Inquiry volumes are small, so a simple
// loop is clearer than a formula. Times are compared as UTC calendar days.
function businessDaysBetween(startInput, endInput = new Date()) {
  const start = new Date(startInput);
  const end = new Date(endInput);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) return 0;

  const cur = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()));
  const endDay = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate()));
  let count = 0;
  while (cur < endDay) {
    cur.setUTCDate(cur.getUTCDate() + 1);
    const dow = cur.getUTCDay();
    if (dow !== 0 && dow !== 6) count++;
  }
  return count;
}

// Spam and already-answered inquiries are never overdue.
function isOverdueInquiry(row, now = new Date()) {
  if (!row || row.is_spam || row.first_response_at) return false;
  return businessDaysBetween(row.submitted_at, now) >= OVERDUE_BUSINESS_DAYS;
}

module.exports = { businessDaysBetween, isOverdueInquiry, OVERDUE_BUSINESS_DAYS };
