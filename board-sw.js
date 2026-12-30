// Push only. Never cache authenticated board pages or API responses.
self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
self.addEventListener("push", event => {
  const data = event.data?.json() || {};
  if (data.kind === "test") {
    event.waitUntil(self.registration.showNotification("Carbon Frontier", {
      body: "Test successful! Board notifications are working on this device.",
      icon: "/favicon.png", data: {}
    }));
    return;
  }
  const labels = { assignment: "You were assigned card", change: "Your assignment changed on card", reply: "New reply on card" };
  const card = Number.isSafeInteger(data.card) && data.card > 0 ? data.card : null;
  const body = card ? labels[data.kind] + " #" + card : data.total + " new board notifications";
  event.waitUntil(self.registration.showNotification("Carbon Frontier", {
    body, icon: "/favicon.png", tag: card ? "cf-" + data.notice : "cf-inbox",
    data: { card, notice: data.notice }
  }));
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  const { card, notice } = event.notification.data || {};
  const url = new URL("/board", self.location.origin);
  if (card) {
    url.searchParams.set("card", card);
    url.searchParams.set("notice", notice);
  } else url.searchParams.set("inbox", "1");
  event.waitUntil(self.clients.openWindow(url.href));
});
