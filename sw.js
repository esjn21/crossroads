// Crossroads service worker: shows notifications.
//
// The server only nudges this device ("something is new"). This file then asks the Crossroads API
// what is new and shows it, in the app's language and only for the topics chosen on this device.

var API = 'https://crossroads-api.esjn21.workers.dev';
var STATE_URL = new URL('cr-state.json', self.registration.scope).href;
var ALL_TOPICS = ['news', 'sunday', 'praise', 'cell'];

self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (event) { event.waitUntil(self.clients.claim()); });

// The app saves this device's choices here: topics, language, and when notifications were turned on.
function readState() {
  return caches.open('cr-state').then(function (cache) { return cache.match(STATE_URL); })
    .then(function (r) { return r ? r.json() : {}; }).catch(function () { return {}; });
}
function writeState(state) {
  return caches.open('cr-state').then(function (cache) {
    return cache.put(STATE_URL, new Response(JSON.stringify(state), { headers: { 'Content-Type': 'application/json' } }));
  }).catch(function () {});
}
function show(title, body, tag, hash) {
  return self.registration.showNotification(title, {
    body: body, tag: tag, icon: 'icons/icon-192.png', badge: 'icons/badge-96.png', data: { go: hash || '' },
  });
}

self.addEventListener('push', function (event) {
  event.waitUntil(readState().then(function (state) {
    var lang = state.lang === 'ko' ? 'ko' : 'en';
    var topics = Array.isArray(state.topics) ? state.topics : ALL_TOPICS;
    var shown = Array.isArray(state.shown) ? state.shown : [];
    var test = Number(state.testUntil || 0) > Date.now();
    return fetch(API + '/api/notices', { cache: 'no-store' })
      .then(function (r) { return r.json(); }).catch(function () { return { notices: [] }; })
      .then(function (data) {
        var mine = (data.notices || []).filter(function (n) { return topics.indexOf(n.topic) >= 0 && n[lang]; });
        // New for this device: not shown before, and released after notifications were turned on.
        var fresh = mine.filter(function (n) { return shown.indexOf(n.id) < 0 && (!state.since || n.at >= state.since); }).slice(0, 3);
        var jobs = [];
        if (test) jobs.push(show(lang === 'ko' ? '테스트 알림' : 'Test notification', lang === 'ko' ? 'CR 알림이 잘 도착했습니다.' : 'Notifications from CR are working.', 'test', ''));
        // Oldest first, so the newest ends up on top.
        fresh.slice().reverse().forEach(function (n) { jobs.push(show(n[lang].t, n[lang].b, n.id, n.url)); });
        // A push must always show something. With nothing new to say, the latest notice is shown again,
        // or a plain line when even that is not available.
        if (!jobs.length) {
          if (mine.length) jobs.push(show(mine[0][lang].t, mine[0][lang].b, mine[0].id, mine[0].url));
          else jobs.push(show('Crossroads', lang === 'ko' ? '새 소식이 있습니다.' : 'There is something new.', 'update', ''));
        }
        state.shown = shown.concat(fresh.map(function (n) { return n.id; })).slice(-60);
        state.testUntil = 0;
        return Promise.all(jobs).then(function () { return writeState(state); });
      });
  }));
});

// Tapping a notification opens the app on the matching screen.
self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  var hash = (event.notification.data && event.notification.data.go) || '';
  var scope = self.registration.scope;
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
    for (var i = 0; i < list.length; i++) {
      if (list[i].url.indexOf(scope) === 0 && 'focus' in list[i]) {
        list[i].postMessage({ go: hash });
        return list[i].focus();
      }
    }
    return self.clients.openWindow(scope + hash);
  }));
});
