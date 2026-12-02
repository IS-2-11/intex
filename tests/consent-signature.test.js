"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { inflateSync } = require("node:zlib");
const path = require("node:path");
const ejs = require("ejs");
const { signaturePng, terms, currentVersion } = require("../src/services/signature");
const { validateEntry } = require("../src/validation/fieldEntry");

const bitmap = Buffer.alloc(3840);
bitmap.fill(0xf0, 36, 80);
const signed = { signature: bitmap.toString("base64"), terms_version: currentVersion, consented_at: "2026-07-01T01:22:33Z" };
function validate(person, method = "in-app") {
  const date = "2026-07-01", time = date + "T02:00:00Z";
  return validateEntry({
    client_uuid: "ff339112-9807-4287-8774-7559571a0aef", entry_date: date, device_created_at: time,
    program_id: 1, entry_type_id: 1, location: { source: "program", gps_error: "timeout" },
    photos: [{ photo_uuid: "4fb80406-849c-4997-89ea-b1373ee4e357", mime: "image/jpeg", bytes: 1000,
      width: 100, height: 100, taken_at: time, consent_method: method, people: [{ first: "Test", last: "Person", ...person }] }],
  }, { programIds: new Set([1]), entryTypes: new Map([[1, { name: "Visit" }]]), metricTypes: new Map() }, Date.parse(time));
}

test("only nonempty fixed-size ink and known terms can produce a signed consent", () => {
  for (const invalid of [{}, { signature: Buffer.alloc(3840).toString("base64") }, { terms_version: "unknown" },
    { signature: "bogus" }, { consented_at: "bad date" }]) {
    const person = Object.keys(invalid).length ? { ...signed, ...invalid } : {};
    assert.equal(validate(person).valid, false);
  }
  assert.equal(validate({ ...signed, is_minor: true }).valid, false);
  const result = validate({ ...signed, is_minor: true, guardian_first: "Test", guardian_last: "Parent", guardian_relationship: "parent" });
  assert.equal(result.valid, true);
  const person = result.value.photos[0].people[0];
  assert.equal(person.signed_terms, terms[currentVersion]);
  assert.equal(+person.consented_at, Date.parse(signed.consented_at));
  assert.equal(person.signature_png.readUInt32BE(16), 320);
  const png = signaturePng(signed.signature);
  const data = inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)));
  assert.equal(data.length, 41 * 96);
  assert.equal(data[1], 255);
  assert.equal(data[37], 15);
  assert.equal(validate({}, "verbal").valid, true);
});

test("a withdrawn guardian record prints the signed wording, photo ID, date and signature; legacy records remain truthful", async () => {
  const record = { consent_id: 7, person_first: "Demo", person_last: "Child", is_minor: true, guardian_first: "Demo",
    guardian_last: "Parent", guardian_relationship: "parent", consent_method: "in-app", consented_at: new Date(signed.consented_at),
    withdrawn_at: new Date("2026-07-02T00:00:00Z"), signed_terms: "Original statement.", terms_version: currentVersion,
    signature_png: signaturePng(signed.signature) };
  const render = () => ejs.renderFile(path.join(__dirname, "../src/views/admin/consent-print.ejs"), { record, photos: [{ photo_id: 42 }] });
  const html = await render();
  for (const expected of ["Original statement.", "Guardian signature", "Demo Parent", "#42", "Withdrawn", "2026-07-02", "data:image/png;base64,"]) assert.ok(html.includes(expected));
  record.signature_png = null;
  assert.match(await render(), /No electronic signature was recorded/);
});

test("field pad confirms ink explicitly, restores the saved draft and invalidates it when identity changes", async () => {
  const { attachSignature } = await import("../src/field/static/signature.js");
  let restoredPixels = 0;
  const rgba = new Uint8ClampedArray(320 * 96 * 4);
  const context = {
    beginPath() {}, moveTo() {}, lineTo() {}, stroke() { rgba[3] = 255; },
    clearRect() { rgba.fill(0); }, getImageData: () => ({ data: rgba }),
    fillRect() { restoredPixels++; },
  };
  const canvas = { getContext: () => context, getBoundingClientRect: () => ({ left: 0, top: 0, width: 320, height: 96 }), setPointerCapture() {} };
  const agree = {}, controls = { canvas, "[role=status]": {}, "[data-agree]": agree, "[data-clear]": {} };
  const box = { querySelector: s => controls[s], dataset: { version: currentVersion } };
  const person = { first: "Demo", last: "Signer" };
  let draft;
  attachSignature(box, person, async () => { draft = structuredClone(person); });
  await agree.onclick();
  assert.equal(draft, undefined);
  const event = { pointerId: 1, button: 0, clientX: 12, clientY: 12 };
  canvas.onpointerdown(event);
  canvas.onpointermove({ ...event, clientX: 36 });
  assert.equal(draft, undefined);
  await agree.onclick();
  assert.ok(signaturePng(draft.signature));
  const reset = attachSignature(box, draft, async () => {});
  assert.ok(restoredPixels > 0);
  reset();
  assert.equal(draft.signature, undefined);
  assert.equal(draft.consented_at, undefined);
});
