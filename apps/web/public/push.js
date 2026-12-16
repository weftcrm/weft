// SPDX-License-Identifier: AGPL-3.0-only
// Only a notification handler. No fetch interception or caching of app data.
const validId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
self.addEventListener("push", (event) => {
  const { title, id, connected } = event.data.json();
  if (!validId.test(id)) return;
  event.waitUntil(
    self.registration.showNotification(title, {
      tag: id,
      data: connected ? "assistants" : id,
      icon: "/icon.svg",
    }),
  );
});
self.addEventListener("notificationclick", (event) => {
  const id = event.notification.data;
  event.notification.close();
  if (id === "assistants")
    event.waitUntil(self.clients.openWindow("/settings#settings-assistants"));
  if (validId.test(id)) event.waitUntil(self.clients.openWindow(`/confirm/${id}`));
});
