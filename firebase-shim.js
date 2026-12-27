/* MyNotes: подключение к Firebase вместо хранилища claude.ai.
   Страница обращается к данным через window.claude.use('db') и window.claude.use('user');
   здесь эти вызовы отдаются в Firestore и Firebase Auth. */
(function () {
  'use strict';
  window.NOTES_STANDALONE = true;
  var cfg = window.NOTES_CONFIG || {};
  var overlay = null, loginPending = false, loginResult = "", rejectedEmail = "";

  function el(html) { var d = document.createElement('div'); d.innerHTML = html.trim(); return d.firstChild; }
  function showGate(title, text, withButton) {
    if (!overlay) {
      overlay = el('<div class="gate library-ui" role="dialog" aria-modal="true" aria-labelledby="gate-title"><div class="gate-card"><div class="gate-mark">‹/›</div><h1 id="gate-title"></h1><p></p><button class="btn primary big" type="button">' + tt('login.via', { name: 'Google' }) + '</button><small class="gate-feedback state-copy" role="status" tabindex="-1"></small></div></div>');
      document.body.appendChild(overlay);
      overlay.querySelector('button').onclick = signIn;
    }
    overlay.hidden = false;
    window.NOTES_BOOT?.gate(true);
    overlay.querySelector('h1').textContent = title;
    overlay.querySelector('p').textContent = text;
    overlay.querySelector('button').hidden = !withButton;
    renderLoginState();
  }
  function gateError(msg) { if (overlay) overlay.querySelector('small').textContent = window.withoutFinalPeriod(msg || ''); }
  function hideGate() { if (overlay) overlay.hidden = true; window.NOTES_BOOT?.gate(false); }

  if (!window.firebase || !cfg.firebase || !cfg.firebase.apiKey || /ВСТАВЬ/.test(cfg.firebase.apiKey)) {
    document.addEventListener('DOMContentLoaded', function () {
      showGate(tt('my.setup'), tt('my.setup.text'), false);
    });
    window.claude = { use: function () { return Promise.resolve(null); } };
    return;
  }

  firebase.initializeApp(cfg.firebase);
  var auth = firebase.auth();
  var fs = firebase.firestore();
  try { fs.settings({ ignoreUndefinedProperties: true, merge: true }); } catch (e) {}
  // офлайн-кэш: заметки открываются и без сети, изменения досылаются при появлении связи
  try { fs.enablePersistence({ synchronizeTabs: true }).catch(function () {}); } catch (e) {}

  function renderLoginState(focus) {
    if (!overlay || overlay.hidden) return;
    var button = overlay.querySelector('button'), status = overlay.querySelector('small');
    button.disabled = loginPending;
    button.textContent = rejectedEmail ? tt('my.login.another') : tt('login.via', { name: 'Google' });
    status.classList.toggle('pending', loginPending);
    gateError(loginPending ? tt('my.login.pending') : loginResult);
    if (focus) (loginPending ? status : button).focus();
  }
  async function signIn() {
    if (loginPending) return;
    loginPending = true; loginResult = ''; rejectedEmail = ''; renderLoginState(true);
    var provider = new firebase.auth.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    try { await auth.signInWithPopup(provider); }
    catch (err) {
      if (err?.code === 'auth/popup-blocked' || err?.code === 'auth/operation-not-supported-in-this-environment') {
        try { await auth.signInWithRedirect(provider); return; }
        catch (redirectError) { err = redirectError; }
      }
      loginResult = err?.code === 'auth/popup-closed-by-user' || err?.code === 'auth/cancelled-popup-request'
        ? tt('my.login.cancelled') : tt('login.failed', {why: err?.message || err?.code});
    }
    loginPending = false; renderLoginState(true);
  }
  var owner, retireSession, signingOut = false;
  window.NOTES_SIGN_OUT = function () {
    signingOut = true;
    if (window.NOTES_LOCAL_CLEAR) window.NOTES_LOCAL_CLEAR();
    auth.signOut().then(function () { location.reload(); });
  };

  var resolveUser;
  var userReady = new Promise(function (r) { resolveUser = r; });
  auth.getRedirectResult().catch(function (err) { if (err) { loginResult = tt('login.failed', {why: err.message || err.code}); renderLoginState(); } });
  auth.onAuthStateChanged(function (u) {
    // userReady принадлежит одному входу. Firebase может сменить пользователя
    // в другой вкладке, минуя кнопку выхода в этом документе.
    if (signingOut) return;
    if (owner && owner !== u?.uid) {
      retireSession?.();
      location.reload();
      return;
    }
    if (!u) {
      showGate(rejectedEmail ? tt('my.wrong') : 'MyNotes', rejectedEmail ? tt('my.wrong.text', {email: rejectedEmail}) : tt('my.login.text'), true);
      if (rejectedEmail) renderLoginState(true);
      return;
    }
    var allowed = (cfg.allowedEmails || []).map(function (x) { return String(x).toLowerCase(); });
    if (allowed.length && allowed.indexOf(String(u.email || '').toLowerCase()) < 0) {
      rejectedEmail = u.email || ''; loginPending = false;
      showGate(tt('my.wrong'), tt('my.wrong.text', { email: rejectedEmail }), true); renderLoginState(true);
      auth.signOut();
      return;
    }
    window.NOTES_USER_EMAIL = u.email || '';
    hideGate();
    owner = u.uid;
    resolveUser(u);
  });

  /* Нет связи с Firestore: заметки — из кэша на устройстве. Firestore сам отдаёт их из кэша (fromCache), пока сервер не ответит;
     коротко — так бывает при каждом открытии, поэтому «Нет связи» — если не ответил за 4 с (или браузер сказал, что сети нет). */
  window.NOTES_WATCH_SYNC = function (signal, retire) {
    retireSession = retire;
    var watch = 0;
    var stale = false, t = 0, cached = false, known = false, serverSnapshotVersion = 0, stop;
    function emit(v, hasSnapshot) {
      if (signal.aborted) return;
      const confirmed = known || !!hasSnapshot;
      if (v === stale && confirmed === known) return;
      stale = v; known = confirmed;
      window.dispatchEvent(new CustomEvent('notes-sync', {detail:{stale, hasNotesSnapshot:known}}));
    }
    function watchMetadata() {
      const version = ++watch;
      const current = () => !signal.aborted && version === watch;
      if (typeof stop === 'function') stop();
      clearTimeout(t);
      try {
        stop = fs.collection('notes').onSnapshot({ includeMetadataChanges: true }, function (s) {
          if (!current()) return;
          cached = !!(s.metadata && s.metadata.fromCache); clearTimeout(t);
          if (cached) t = setTimeout(function () { if (current()) emit(true, s.docs.length > 0); }, 4000);
          else { serverSnapshotVersion++; emit(false, true); }
        }, function () { if (current()) emit(true); });
      } catch (e) { emit(true); }
    }
    window.NOTES_SYNC_REFRESH = async function () {
      if (signal.aborted) return false;
      const lastConfirmation = serverSnapshotVersion;
      watchMetadata();
      const version = watch;
      let timeout;
      try {
        const snapshot = await Promise.race([
          fs.collection('notes').get({source:'server'}),
          new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('sync timeout')), 10000); })
        ]);
        if (signal.aborted || version !== watch) return false;
        if (snapshot.metadata?.fromCache || !navigator.onLine) return serverSnapshotVersion !== lastConfirmation && !stale;
        clearTimeout(t);
        cached = false; serverSnapshotVersion++; emit(false, true);
        return true;
      } catch {
        if (signal.aborted || version !== watch) return false;
        if (serverSnapshotVersion !== lastConfirmation && !stale && navigator.onLine) return true;
        emit(true);
        return false;
      } finally { clearTimeout(timeout); }
    };
    watchMetadata();
    signal.addEventListener('abort', function () {
      clearTimeout(t);
      if (typeof stop === 'function') stop();
    });
    window.addEventListener('offline', function () { emit(true); }, {signal});
    window.addEventListener('online', function () { if (!cached) emit(false); }, {signal});
  };

  var userApi = null;
  window.claude = {
    use: function (name) {
      return userReady.then(function (u) {
        if (name === 'db') return fs;
        if (name === 'user') {
          if (!userApi) userApi = {
            id: function () { return Promise.resolve(u.uid); },
            can: function () { return Promise.resolve(true); },
            isOwner: function () { return true; },
            canEdit: function () { return true; }
          };
          return userApi;
        }
        return null;
      });
    }
  };
})();
