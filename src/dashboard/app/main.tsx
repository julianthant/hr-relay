export {};

const nextTask = () => new Promise<void>(resolve => {
  const channel = new MessageChannel();
  channel.port1.onmessage = () => {
    channel.port1.close();
    resolve();
  };
  channel.port2.postMessage(undefined);
});
const stages = [
  () => import("../../models/processing/workbooks/reference-identity.js").then(({ REFERENCE_CHECK_ID }) => REFERENCE_CHECK_ID),
  () => import("../../models/trust/evidence-field.js").then(({ EvidenceFieldClassificationSchema }) => EvidenceFieldClassificationSchema),
  () => import("../../models/dashboard/run-detail.js").then(({ sectionsForPanelKind }) => sectionsForPanelKind),
  () => import("../client/index.js").then(({ createDashboardClient }) => createDashboardClient),
  () => import("./dashboard-app.js").then(({ DashboardApp }) => DashboardApp),
  () => import("./boot.js"),
];
for (const stage of stages) {
  await stage();
  await nextTask();
}
