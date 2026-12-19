'use strict';

// Captured from muse.ai on 2026-12-16 with a Free account in the zh-TW locale.
// Chunk bodies keep only the fragments discovery reads; file names are shortened.
const actionID = '40b8543b16fd341fb0eabb78dda06647b09e0e8472';
const free = '0:{"a":"$@1","q":"","i":false}\n'
  + '1:{"success":true,"subscription":{"subscriptionType":"FREE","tier":{"tierId":"hatch_free","name":"Muse 免費版","tierCode":"HATCH_FREE","isPaid":false,"rank":0},"usage":{"state":"METERED","percentUsed":4,"resetsAt":1797471379,"quotaStatus":"SUFFICIENT"},"statusSubtitle":"每週上限會於 12月17日重設","usageRowLabel":"免費方案","usageRowValueLabel":"已使用 4%","usageRowFooter":null,"billingSubtitle":null,"topupBalance":120000000,"topupTotal":120000000,"topupRowLabel":"額外符元","topupRowValueLabel":"已使用 0%（剩餘 30 億個符元）","topupEligible":true,"isEligibleToPurchase":null,"entryPointCtaLabel":"升級","managementActions":{"primaryCta":null,"managementRows":[]},"complimentaryRedeemPage":null,"complimentaryOffer":null,"agreement":null}}\n';
// No paid account was available to capture: the paid row is the Free capture
// with a paid tier, English labels and a partly spent top-up.
const paid = free.replace(/\n1:(.*)$/su, (_, row) => {
  const reply = JSON.parse(row);
  Object.assign(reply.subscription, {
    subscriptionType: 'PAID', usageRowValueLabel: '3% used (2.8B tokens left)',
    topupBalance: 60000000, topupTotal: 80000000, topupRowValueLabel: '25% used (1.5B tokens left)'
  });
  reply.subscription.tier = { name: 'Maximum', isPaid: true };
  reply.subscription.usage.percentUsed = 3;
  return `\n1:${JSON.stringify(reply)}`;
});
// A Free account that has never been offered top-ups.
const freeNoTopup = free.replace('"topupBalance":120000000,"topupTotal":120000000', '"topupBalance":null,"topupTotal":null');
const layout = (dir) => ({
  '/': `<script src="/_next/static/${dir}/app.js" async=""></script><script src="/_next/static/${dir}/loader.js" async=""></script>`,
  [`/_next/static/${dir}/app.js`]: 'e.A(434304).then(({preloadHatchSettingsData:e})=>e({queryClient:eh,viewerId:ev,gateway:ey,billingEligible:n,confidentialVm:r})).catch(()=>{})',
  [`/_next/static/${dir}/loader.js`]: `},434304,s=>{s.v(t=>Promise.all(["static/${dir}/settings.js"].map(t=>s.l(t))).then(()=>t(333613)))}`,
  [`/_next/static/${dir}/settings.js`]: `"use strict";var t=e.i(395551);let n=(0,t.createServerReference)("${actionID}",t.callServer,void 0,t.findSourceMapURL,"fetchSubscriptionAction");`
});
// muse.ai serves immutable chunks today; the plain layout is the earlier one.
const chunks = layout('chunks');
const immutableChunks = layout('immutable/chunks');
function fixtureFetch({ action = free, actionStatus = 200, onRequest = () => {}, chunks: layout = chunks } = {}) {
  return async (url, init) => {
    const path = new URL(url).pathname;
    onRequest(path, init);
    if (init.method === 'POST') {
      return init.headers['Next-Action'] === actionID
        ? new Response(action, { status: actionStatus })
        : new Response('Server action not found.', { status: 404 });
    }
    return new Response(layout[path] || '', { status: 200 });
  };
}
module.exports = { actionID, free, freeNoTopup, paid, chunks, immutableChunks, fixtureFetch };
