const nextTask = () => new Promise<void>(resolve => {
  const channel = new MessageChannel();
  channel.port1.onmessage = () => { channel.port1.close(); resolve(); };
  channel.port2.postMessage(undefined);
});
const stages = [
  () => import("../../models/config/settings.js"),
  () => import("../../models/failures/error-catalog.js"),
  () => import("../../models/processing/workbooks/reference-fields.js"),
  () => import("../../models/ocr/review.js"),
  () => import("../../models/trust/evidence-classification.js"),
  () => import("../../models/dashboard/run-detail.js"),
  () => import("../client/index.js"),
  () => import("react-dom/client"),
  () => import("../ds/ui.js"),
  () => import("./dashboard-app.js"),
  () => import("./boot.js"),
];
for (const stage of stages) {
  await stage();
  await nextTask();
}
