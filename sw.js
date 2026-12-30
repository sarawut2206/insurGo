/* ล้างแคชและยกเลิก service worker ของแอปเดิมในเครื่องที่เคยติดตั้งไว้
 * หน้าเว็บปัจจุบันไม่ได้ลงทะเบียนไฟล์นี้ */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k.startsWith('insurgo-')) await caches.delete(k);
  await self.registration.unregister();
})()));
