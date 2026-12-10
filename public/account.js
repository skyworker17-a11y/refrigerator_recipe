'use strict';
/* 냉장고 셰프 - 3단계: 로그인, 프로필, 레시피 저장 (app.js, recipes.js 다음에 로드)
   Supabase 키와 토큰은 서버에만 있다. 여기서는 /api 만 호출한다. */

(() => {
  const PENDING_KEY = 'fridge.pendingSave';
  const $ = (id) => document.getElementById(id);
  const toast = (text, undo) => window.fridgeApp.showToast(text, undo);
  const account = { user: null, profile: null, enabled: true, mode: 'login', page: 1, query: '', searchSeq: 0 };

  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const button = (text, className, onClick) => {
    const b = el('button', className, text);
    b.type = 'button';
    if (onClick) b.addEventListener('click', onClick);
    return b;
  };

  async function api(path, method = 'GET', body) {
    const init = { method, headers: {} };
    if (method !== 'GET') {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body || {});
    }
    let res;
    try { res = await fetch(path, init); } catch { throw new Error('서버에 연결할 수 없어요. server.ps1 이 실행 중인지 확인해 주세요.'); }
    let data = null;
    try { data = await res.json(); } catch { /* 본문 없음 */ }
    if (!res.ok) {
      const error = new Error((data && data.error && data.error.message) || `서버 오류 (${res.status})`);
      error.code = data && data.error && data.error.code;
      if (error.code === 'LOGIN_REQUIRED') { setUser(null); location.hash = '#login'; }
      throw error;
    }
    return data;
  }

  /* ---------- 화면 전환 ---------- */
  const VIEWS = ['home', 'saved', 'profile', 'login'];
  function route() {
    let view = location.hash.slice(1);
    if (!VIEWS.includes(view)) view = 'home';
    if ((view === 'saved' || view === 'profile') && !account.user) { location.hash = '#login'; return; }
    if (view === 'login' && account.user) { location.hash = '#home'; return; }
    for (const v of VIEWS) $(`view-${v}`).hidden = v !== view;
    if (view === 'saved') loadSaved(true);
    if (view === 'profile') fillProfileForm();
    window.scrollTo(0, 0);
  }

  function renderNav() {
    const nav = $('account-nav');
    nav.replaceChildren();
    const link = (hash, text) => { const a = el('a', 'btn ghost', text); a.href = hash; return a; };
    if (!account.enabled) return;
    if (!account.user) { nav.append(link('#login', '로그인')); return; }
    const name = (account.profile && account.profile.nickname) || account.user.email.split('@')[0];
    nav.append(link('#home', '홈'), link('#saved', '📖 내 레시피'), link('#profile', `👤 ${name}`), button('로그아웃', 'btn ghost', logout));
  }

  /* ---------- 로그인 상태 ---------- */
  function setUser(user) {
    account.user = user;
    if (!user) {
      account.profile = null;
      window.fridgeRecipes.applyProfile(null);
      $('saved-list').replaceChildren();
    }
    renderNav();
  }

  async function loadProfile() {
    try {
      account.profile = (await api('/api/profile')).profile;
      window.fridgeRecipes.applyProfile(account.profile);
      renderNav();
    } catch (e) { toast(e.message); }
  }

  async function afterLogin(user) {
    setUser(user);
    await loadProfile();
    // 로그인 전에 저장하려던 레시피를 이어서 저장
    let pending = null;
    try { pending = JSON.parse(sessionStorage.getItem(PENDING_KEY) || 'null'); } catch { /* 무시 */ }
    sessionStorage.removeItem(PENDING_KEY);
    if (pending) {
      try { await api('/api/recipes/saved', 'POST', pending); toast(`'${pending.recipe.title}' 저장했어요.`); }
      catch (e) { toast(e.message); }
    }
    markSaved(window.fridgeRecipes.current());
    location.hash = '#home';
  }

  async function logout() {
    try { await api('/api/auth/logout', 'POST'); } catch (e) { toast(e.message); return; }
    setUser(null);
    markSaved(window.fridgeRecipes.current());
    location.hash = '#home';
    toast('로그아웃했어요.');
  }

  /* ---------- 로그인 / 가입 ---------- */
  function setAuthMode(mode) {
    account.mode = mode;
    const signup = mode === 'signup';
    $('auth-title').textContent = signup ? '회원가입' : '로그인';
    $('auth-submit').textContent = signup ? '가입하기' : '로그인';
    $('auth-switch').textContent = signup ? '이미 계정이 있어요 (로그인)' : '처음이신가요? 회원가입';
    $('auth-nickname-row').hidden = !signup;
    $('auth-password').autocomplete = signup ? 'new-password' : 'current-password';
    $('auth-password').minLength = signup ? 8 : 0;
    $('auth-msg').hidden = true;
  }
  $('auth-switch').addEventListener('click', () => setAuthMode(account.mode === 'login' ? 'signup' : 'login'));
  $('auth-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const msg = $('auth-msg');
    msg.hidden = true;
    $('auth-submit').disabled = true;
    try {
      const data = await api(`/api/auth/${account.mode}`, 'POST', {
        email: $('auth-email').value, password: $('auth-password').value, nickname: $('auth-nickname').value,
      });
      $('auth-password').value = '';
      if (data.needs_confirmation) {
        setAuthMode('login');
        msg.textContent = '확인 메일을 보냈어요. 메일의 링크를 누른 뒤 로그인해 주세요.';
        msg.hidden = false;
      } else {
        await afterLogin(data.user);
      }
    } catch (err) {
      msg.textContent = err.message;
      msg.hidden = false;
    } finally {
      $('auth-submit').disabled = false;
    }
  });

  /* ---------- 저장 버튼 (추천 화면) ---------- */
  function setSaved(btn, id) {
    btn.dataset.id = id || '';
    btn.textContent = id ? '★ 저장됨' : '☆ 저장';
    btn.setAttribute('aria-pressed', String(!!id));
    btn.disabled = false;
  }

  async function toggleSave(btn, entry) {
    const payload = { recipe: entry.recipe, source_ingredients: entry.source };
    if (!account.enabled) { toast('저장 기능이 설정되지 않았어요.'); return; }
    if (!account.user) {
      try { sessionStorage.setItem(PENDING_KEY, JSON.stringify(payload)); } catch { /* 무시 */ }
      toast('로그인하면 이 레시피가 저장돼요.');
      location.hash = '#login';
      return;
    }
    btn.disabled = true;
    const id = btn.dataset.id;
    try {
      if (id) {
        await api(`/api/recipes/saved/${id}`, 'DELETE');
        setSaved(btn, '');
        toast('저장을 해제했어요.', () => toggleSave(btn, entry));
      } else {
        const data = await api('/api/recipes/saved', 'POST', payload);
        setSaved(btn, data.id);
        toast(data.duplicate ? '이미 저장한 레시피예요.' : '저장했어요.');
      }
    } catch (e) {
      setSaved(btn, id);
      toast(e.message);
    }
  }

  async function markSaved(entries) {
    if (!entries.length) return;
    entries.forEach((entry) => setSaved(entry.button, ''));
    if (!account.user) return;
    try {
      const data = await api('/api/recipes/saved/status', 'POST', { recipes: entries.map((x) => x.recipe) });
      entries.forEach((entry, i) => setSaved(entry.button, data.ids[i]));
    } catch { /* 표시만 못 하는 것이므로 무시 (저장 시 중복은 서버가 막는다) */ }
  }

  document.addEventListener('recipes:rendered', (e) => {
    for (const entry of e.detail) entry.button.addEventListener('click', () => toggleSave(entry.button, entry));
    markSaved(e.detail);
  });

  /* ---------- 내 레시피 ---------- */
  async function loadSaved(reset) {
    if (reset) account.page = 1;
    const seq = ++account.searchSeq;
    const msg = $('saved-msg');
    msg.textContent = '불러오는 중…';
    msg.hidden = false;
    $('saved-more').hidden = true;
    try {
      const data = await api(`/api/recipes/saved?page=${account.page}&q=${encodeURIComponent(account.query)}`);
      if (seq !== account.searchSeq) return;   // 늦게 도착한 이전 검색 결과는 버린다
      const list = $('saved-list');
      if (reset) list.replaceChildren();
      for (const item of data.items) {
        const del = button('삭제', 'btn small', () => confirmDelete(item));
        const date = el('span', 'muted small-text', `${new Date(item.created_at).toLocaleDateString('ko-KR')} 저장`);
        list.append(window.fridgeRecipes.card(item.recipe, [del, date]));
      }
      $('saved-more').hidden = !data.has_more;
      if (list.children.length) { msg.hidden = true; return; }
      msg.textContent = account.query ? '검색 결과가 없어요.' : '아직 저장한 레시피가 없어요. 레시피를 추천받아 보세요.';
    } catch (e) {
      if (seq === account.searchSeq) msg.textContent = e.message;
    }
  }
  let searchTimer;
  $('saved-search').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { account.query = e.target.value.trim(); loadSaved(true); }, 300);
  });
  $('saved-more').addEventListener('click', () => { account.page += 1; loadSaved(false); });

  let deleteTarget = null;
  function confirmDelete(item) {
    deleteTarget = item;
    $('dlg-delete-text').textContent = `'${item.recipe.title}' 레시피를 삭제할까요?`;
    $('dlg-delete').showModal();
  }
  $('dlg-delete').addEventListener('close', async () => {
    if ($('dlg-delete').returnValue !== 'ok' || !deleteTarget) return;
    try {
      await api(`/api/recipes/saved/${deleteTarget.id}`, 'DELETE');
      toast('삭제했어요.');
      loadSaved(true);
      markSaved(window.fridgeRecipes.current());
    } catch (e) { toast(e.message); }
  });

  /* ---------- 프로필 ---------- */
  const toList = (text) => [...new Set(text.split(/[,\n]/).map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean))];

  async function fillProfileForm() {
    if (!account.profile) await loadProfile();
    const p = account.profile;
    $('profile-submit').disabled = !p;
    if (!p) return;
    $('profile-email').textContent = account.user.email;
    $('profile-nickname').value = p.nickname;
    $('profile-servings').value = String(p.default_servings);
    $('profile-time').value = String(p.default_max_minutes);
    $('profile-exclude').value = p.exclude_ingredients.join(', ');
    $('profile-pantry').value = p.pantry.join(', ');
    $('profile-msg').textContent = '';
  }
  $('profile-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const msg = $('profile-msg');
    msg.textContent = '저장 중…';
    try {
      account.profile = (await api('/api/profile', 'PUT', {
        nickname: $('profile-nickname').value,
        default_servings: Number($('profile-servings').value),
        default_max_minutes: Number($('profile-time').value),
        exclude_ingredients: toList($('profile-exclude').value),
        pantry: toList($('profile-pantry').value),
      })).profile;
      window.fridgeRecipes.applyProfile(account.profile);
      renderNav();
      msg.textContent = '저장했어요. 다음 추천부터 반영됩니다.';
    } catch (err) { msg.textContent = err.message; }
  });

  $('btn-delete-account').addEventListener('click', () => {
    $('dlg-account-password').value = '';
    $('dlg-account').showModal();
  });
  $('dlg-account').addEventListener('close', async () => {
    const password = $('dlg-account-password').value;
    $('dlg-account-password').value = '';
    if ($('dlg-account').returnValue !== 'ok') return;
    try {
      await api('/api/account', 'DELETE', { password });
      setUser(null);
      markSaved(window.fridgeRecipes.current());
      location.hash = '#home';
      toast('계정과 저장한 레시피를 삭제했어요.');
    } catch (e) { toast(e.message); }
  });

  /* ---------- 시작 ---------- */
  window.addEventListener('hashchange', route);
  (async () => {
    try {
      const me = await api('/api/auth/me');
      account.enabled = me.enabled;
      if (me.user) { setUser(me.user); await loadProfile(); markSaved(window.fridgeRecipes.current()); }
    } catch (e) { toast(e.message); }
    renderNav();
    route();
  })();
})();
