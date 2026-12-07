// Login page: exchanges credentials for a signed session cookie.
// The cookie is HttpOnly, so the token is never readable from JavaScript.

(function () {
  'use strict';

  var form = document.getElementById('loginForm');
  var usernameInput = document.getElementById('username');
  var passwordInput = document.getElementById('password');
  var submitBtn = document.getElementById('submitBtn');
  var errorBox = document.getElementById('errorMessage');

  // Only ever redirect within this site: reject absolute URLs and "//host".
  function safeNextTarget() {
    var raw = new URLSearchParams(window.location.search).get('next');
    if (!raw || raw.charAt(0) !== '/' || raw.charAt(1) === '/') return '/';
    return raw;
  }

  function showError(message) {
    errorBox.textContent = message;
    errorBox.classList.add('show');
    passwordInput.classList.add('error');
    passwordInput.value = '';
    passwordInput.focus();
    setTimeout(function () {
      passwordInput.classList.remove('error');
    }, 400);
  }

  // Already signed in? Skip the form.
  fetch('/api/auth/session', { credentials: 'same-origin' })
    .then(function (res) { return res.json(); })
    .then(function (json) {
      if (json && json.success && json.data && json.data.authenticated) {
        window.location.replace(safeNextTarget());
      }
    })
    .catch(function () {
      // Ignore: let the user sign in.
    });

  form.addEventListener('submit', async function (event) {
    event.preventDefault();
    errorBox.classList.remove('show');

    var username = usernameInput.value.trim();
    var password = passwordInput.value;

    if (!username || !password) {
      showError('Enter both a username and a password.');
      return;
    }

    submitBtn.disabled = true;
    submitBtn.textContent = 'Signing in…';

    try {
      var res = await fetch('/api/auth/login', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: username, password: password })
      });
      var json = await res.json().catch(function () { return {}; });

      if (res.ok && json.success) {
        submitBtn.textContent = 'Signed in ✓';
        window.location.replace(safeNextTarget());
        return;
      }

      showError(json.error || 'Sign in failed. Please try again.');
    } catch (err) {
      showError('Cannot reach the server. Check your connection.');
    }

    submitBtn.disabled = false;
    submitBtn.textContent = 'Sign in 登录';
  });
})();
