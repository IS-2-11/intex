// Fixed resolution keeps the offline record small regardless of screen density.
export function attachSignature(box, person, persist) {
  const canvas = box.querySelector("canvas"), ctx = canvas.getContext("2d");
  const status = box.querySelector("[role=status]");
  const agree = box.querySelector("[data-agree]");
  const clear = box.querySelector("[data-clear]");
  const version = box.dataset.version;
  let pointer = null;
  let hasInk = false;
  if (person.signature && person.terms_version === version) {
    const bytes = atob(person.signature);
    for (let i = 0; i < bytes.length * 8; i++) {
      if (bytes.charCodeAt(i >> 3) & (128 >> (i % 8))) ctx.fillRect(i % 320, Math.floor(i / 320), 1, 1);
    }
    hasInk = true;
    agree.disabled = true;
    status.textContent = "Signature saved.";
  } else {
    delete person.signature;
  }
  function point(e) {
    const rect = canvas.getBoundingClientRect();
    return [(e.clientX - rect.left) * 320 / rect.width, (e.clientY - rect.top) * 96 / rect.height];
  }
  canvas.onpointerdown = e => {
    if (pointer !== null || person.signature || e.button !== 0) return;
    pointer = e.pointerId;
    canvas.setPointerCapture(pointer);
    ctx.lineWidth = 2;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(...point(e));
  };
  canvas.onpointermove = e => {
    if (pointer !== e.pointerId) return;
    ctx.lineTo(...point(e)); ctx.stroke(); hasInk = true;
  };
  canvas.onlostpointercapture = () => { pointer = null; };
  function reset() {
    ctx.clearRect(0, 0, 320, 96);
    delete person.signature; delete person.consented_at; delete person.terms_version;
    hasInk = false; agree.disabled = false;
    status.textContent = "Sign again to confirm.";
  }
  clear.onclick = () => { reset(); return persist(); };
  agree.onclick = async () => {
    if (!person.first.trim() || !person.last.trim() || (person.is_minor &&
        ![person.guardian_first, person.guardian_last, person.guardian_relationship].every(s => s?.trim()))) {
      status.textContent = "Complete the person and guardian details before signing."; return;
    }
    if (!hasInk) { status.textContent = "Draw your signature first."; return; }
    const rgba = ctx.getImageData(0, 0, 320, 96).data;
    const bytes = new Uint8Array(3840);
    for (let i = 0; i < 320 * 96; i++) if (rgba[i * 4 + 3] >= 64) bytes[i >> 3] |= 128 >> (i % 8);
    if (!bytes.some(Boolean)) { status.textContent = "Draw your signature first."; return; }
    person.signature = btoa(String.fromCharCode(...bytes));
    person.terms_version = version;
    person.consented_at = new Date().toISOString();
    agree.disabled = true;
    try { await persist(); status.textContent = "Signature saved on this device."; }
    catch { agree.disabled = false; status.textContent = "Could not save on this device. Try saving again."; }
  };
  return reset;
}
