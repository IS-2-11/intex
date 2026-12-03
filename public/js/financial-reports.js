// Draws the "Spending by area" donut on /financial-reports (views/public/financial-reports.ejs).
// The amounts and percentages are already in the HTML legend, so the chart is decorative
// (aria-hidden) and stays hidden if this script does not run. Colours come from the --chart-color
// CSS variable on each legend item; items after the fifth get hues spaced by the golden angle.
// No inline styles or scripts are used, so the strict Content Security Policy still applies.
(() => {
  const allocation = document.querySelector("[data-spending-allocation]");
  const canvas = allocation?.querySelector("canvas");
  const context = canvas?.getContext("2d");
  if (!context) return;

  const segments = Array.from(allocation.querySelectorAll("[data-cents]"), (item, index) => {
    if (index >= 5) {
      // Space additional hues apart so larger reports do not cycle through the initial colors.
      const hue = (347 + (index - 5) * 137.508) % 360;
      item.style.setProperty("--chart-color", `hsl(${hue}, 56%, 42%)`);
    }
    return {
      cents: Number(item.dataset.cents),
      color: getComputedStyle(item).getPropertyValue("--chart-color").trim(),
    };
  });
  const total = segments.reduce((sum, segment) => sum + segment.cents, 0);
  const center = canvas.width / 2;
  const fullCircle = 2 * Math.PI;
  const top = -Math.PI / 2;
  let runningTotal = 0;

  context.lineWidth = 64;
  for (const { cents, color } of segments) {
    const start = top + (runningTotal / total) * fullCircle;
    runningTotal += cents;
    context.beginPath();
    context.arc(center, center, 162, start, top + (runningTotal / total) * fullCircle);
    context.strokeStyle = color;
    context.stroke();
  }
  canvas.parentElement.hidden = false;
})();
