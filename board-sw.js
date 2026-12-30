// Push only. Never cache authenticated board pages or API responses.
self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
self.addEventListener("push", event => {
  event.waitUntil(notify(event.data?.json() || {}));
});

async function notify(data) {
  const test = data.kind === "test";
  const labels = { assignment: "You were assigned card", change: "Your assignment changed on card", reply: "New reply on card" };
  const card = !test && Number.isSafeInteger(data.card) && data.card > 0 ? data.card : null;
  const body = test && data.supportTest ? "Moderator test received. This device can receive support call alerts." :
    test ? "Test successful! Board notifications are working on this device." :
    data.kind === "support" ? "New moderator call. Open Support calls to review the request." :
    card ? labels[data.kind] + " #" + card : data.total + " new board notifications";
  let shown = false;
  try {
    await self.registration.showNotification("Carbon Frontier", {
      body, icon: "/favicon.png", silent: false,
      tag: test ? undefined : card ? "cf-" + data.notice : "cf-inbox",
      data: card ? { card, notice: data.notice } : data.kind === "support" || data.supportTest
        ? { support:true, notice:data.notice } : {}
    });
    shown = true;
  } finally {
    // A worker cannot play audio. Notify open board tabs, including the first visit.
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of windows) {
      if (!/^\/board(?:\.html|\/)?$/.test(new URL(client.url).pathname)) continue;
      client.postMessage({ type: "cf-board-push", kind: data.kind, notice: data.notice,
        testId: data.testId, supportTest: data.supportTest, shown });
    }
  }
}

self.addEventListener("notificationclick", event => {
  event.notification.close();
  const { card, notice, support } = event.notification.data || {};
  const url = new URL("/board", self.location.origin);
  if (card) {
    url.searchParams.set("card", card);
    url.searchParams.set("notice", notice);
  } else if (support) {
    url.searchParams.set("support","1");
    if (Number.isSafeInteger(notice)) url.searchParams.set("notice",notice);
  } else url.searchParams.set("inbox", "1");
  event.waitUntil(self.clients.openWindow(url.href));
});
