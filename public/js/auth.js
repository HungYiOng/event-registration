// Shared by the dashboard and admin pages.
//
// 1. Any API call that comes back 401 means the session expired or was never
//    established: send the user to the login page instead of leaving them on a
//    page that silently shows nothing.
// 2. Provides a logout helper that clears the server-side session cookie.

(function () {
  'use strict';

  var originalFetch = window.fetch.bind(window);

  function toLoginPage() {
    if (window.location.pathname.indexOf('/login.html') === 0) return;
    var next = encodeURIComponent(window.location.pathname + window.location.search);
    window.location.href = '/login.html?next=' + next;
  }

  window.fetch = function (input, init) {
    var url = typeof input === 'string' ? input : (input && input.url) || '';
    return originalFetch(input, init).then(function (response) {
      // Ignore the auth endpoints themselves: login.html handles its own errors.
      if (response.status === 401 && url.indexOf('/api/auth/') === -1) {
        toLoginPage();
      }
      return response;
    });
  };

  window.appLogout = function () {
    originalFetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' })
      .catch(function () { /* clear the page anyway */ })
      .then(function () {
        window.location.href = '/login.html';
      });
  };
})();
