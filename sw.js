// Só mostra os lembretes de cobrança. Não guarda páginas (o portal sempre abre a versão nova).
// O manifest não tem start_url de propósito: o ícone precisa abrir o mesmo link, com o código.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data.json(); } catch {}
  e.waitUntil(self.registration.showNotification(d.titulo || 'Hora de cobrar', {
    body: d.texto || 'Abra o portal para ver quem combinou de pagar.', icon: 'assets/icone-512.png', tag: 'cobranca', renotify: true
  }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window' }).then((l) => (l[0] ? l[0].focus() : self.clients.openWindow(self.registration.scope))));
});
