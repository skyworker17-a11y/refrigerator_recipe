'use strict';
/* 냉장고 셰프 - 2단계: 확정한 재료로 레시피 추천 (app.js 다음에 로드) */

(() => {
  const OPT_KEY = 'fridge.recipeOptions.v1';
  const TIMEOUT_MS = 130000;
  const $ = (id) => document.getElementById(id);
  const ui = {
    section: $('recipes'), servings: $('opt-servings'), time: $('opt-time'), difficulty: $('opt-difficulty'),
    meal: $('opt-meal'), pantry: $('opt-pantry'), exForm: $('exclude-form'), exInput: $('exclude-input'),
    exChips: $('exclude-chips'), exMsg: $('exclude-msg'), loading: $('recipe-loading'), cancel: $('btn-recipe-cancel'),
    error: $('recipe-error'), retry: $('btn-recipe-retry'), stale: $('recipe-stale'), list: $('recipe-list'),
    hint: $('recipe-hint'), more: $('btn-more'), next: $('btn-next'),
  };

  const rs = {
    profileExclude: [],  // 프로필의 알레르기/제외 재료 (이 브라우저에는 저장하지 않는다)
    pantry: [],          // 프로필의 보유 양념 (비어 있으면 서버 기본 목록)
    entries: [],         // 화면의 레시피와 저장 버튼
    source: [],          // 현재 결과를 만든 재료 목록
    exclude: [],
    recipes: [],
    signature: '',     // 현재 결과를 만든 재료
    seenTitles: [],    // "다른 레시피 보기"에서 피할 제목
    cache: new Map(),  // 같은 재료+조건은 다시 호출하지 않는다 (새로고침하면 비워짐)
    controller: null,
    lastAvoid: [],
  };

  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;   // 모델 출력은 항상 텍스트로만 넣는다
    return node;
  };
  const signatureOf = (names) => JSON.stringify([...names].sort());

  /* ---------- 조건 저장/복원 ---------- */
  function readOptions() {
    return {
      servings: Number(ui.servings.value),
      max_minutes: Number(ui.time.value),
      difficulty: ui.difficulty.value,
      meal_type: ui.meal.value,
      exclude: [...new Set([...rs.profileExclude, ...rs.exclude])].slice(0, 30),
      assume_pantry: ui.pantry.checked,
      pantry: rs.pantry.slice(),
    };
  }
  function saveOptions() {
    // 프로필에서 온 값은 공용 PC 에 남지 않도록 저장하지 않는다
    const { pantry, ...options } = readOptions();
    try { localStorage.setItem(OPT_KEY, JSON.stringify({ ...options, exclude: rs.exclude })); } catch { /* 무시 */ }
  }
  function restoreOptions() {
    try {
      const o = JSON.parse(localStorage.getItem(OPT_KEY) || 'null');
      if (!o) return;
      const pick = (select, v) => { if ([...select.options].some((x) => x.value === String(v))) select.value = String(v); };
      pick(ui.servings, o.servings); pick(ui.time, o.max_minutes); pick(ui.difficulty, o.difficulty); pick(ui.meal, o.meal_type);
      ui.pantry.checked = o.assume_pantry !== false;
      if (Array.isArray(o.exclude)) rs.exclude = o.exclude.filter((x) => typeof x === 'string').slice(0, 30);
    } catch { /* 손상된 데이터는 무시 */ }
  }

  /* ---------- 제외 재료 ---------- */
  function renderExclude() {
    ui.exChips.replaceChildren();
    const add = (list, name, i, fromProfile) => {
      const li = el('li', 'chip low');
      li.append(el('span', 'chip-label static', name));
      if (fromProfile) li.append(el('span', 'chip-cat', '프로필'));
      const del = el('button', 'chip-del', '✕');
      del.type = 'button';
      // 프로필 항목을 지우면 이번 방문에서만 빠진다
      del.setAttribute('aria-label', `제외 재료 ${name} 삭제`);
      del.addEventListener('click', () => { list.splice(i, 1); renderExclude(); saveOptions(); ui.exInput.focus(); });
      li.append(del);
      ui.exChips.append(li);
    };
    rs.profileExclude.forEach((name, i) => add(rs.profileExclude, name, i, true));
    rs.exclude.forEach((name, i) => add(rs.exclude, name, i, false));
  }
  ui.exForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const v = ui.exInput.value.replace(/\s+/g, ' ').trim();
    ui.exMsg.textContent = '';
    if (!v) return;
    if (!/^[\p{L}\p{M}\p{N} ()\-·.,/%+&']+$/u.test(v)) { ui.exMsg.textContent = '사용할 수 없는 문자가 있어요.'; return; }
    if (rs.exclude.includes(v)) { ui.exMsg.textContent = '이미 추가한 재료예요.'; return; }
    if (rs.exclude.length >= 30) { ui.exMsg.textContent = '제외 재료는 30개까지 넣을 수 있어요.'; return; }
    rs.exclude.push(v);
    ui.exInput.value = '';
    renderExclude();
    saveOptions();
  });
  [ui.servings, ui.time, ui.difficulty, ui.meal, ui.pantry].forEach((c) => c.addEventListener('change', saveOptions));

  /* ---------- 결과 표시 ---------- */
  // actions: 카드 아래에 붙일 요소들 (추천 화면은 저장 버튼, 내 레시피는 삭제 버튼)
  function recipeCard(r, actions) {
    const card = el('article', 'recipe');
    const badges = el('div', 'badges');
    if (r.missing.length === 0) badges.append(el('span', 'badge ok', '지금 바로 가능'));
    else badges.append(el('span', 'badge warn', `부족 재료 ${r.missing.length}개`));
    if (r.time_minutes) badges.append(el('span', 'badge', `⏱ ${r.time_minutes}분`));
    badges.append(el('span', 'badge', r.difficulty), el('span', 'badge', `${r.servings}인분`));
    card.append(el('h3', '', r.title), badges, el('p', 'muted', r.summary));

    const details = el('details');
    details.append(el('summary', 'btn', '재료와 조리 순서 보기'));

    const ings = el('ul', 'ing-list');
    for (const i of r.ingredients) {
      const li = el('li', i.have ? 'have' : 'lack');
      li.append(el('span', 'mark', i.have ? '✔' : '✘'), el('span', '', i.name), el('span', 'muted', i.amount));
      li.append(el('span', 'sr-only', i.have ? '(보유)' : '(부족)'));
      ings.append(li);
    }
    const steps = el('ol', 'steps');
    for (const s of r.steps) steps.append(el('li', '', s));
    details.append(el('h4', '', '재료'), ings, el('h4', '', '조리 순서'), steps);
    if (r.tips) details.append(el('p', 'tip', `💡 ${r.tips}`));
    card.append(details);

    const row = el('div', 'row');
    row.append(...actions);
    card.append(row);
    return card;
  }

  function renderRecipes() {
    // 부족 재료가 없는 것부터
    const sorted = [...rs.recipes].sort((a, b) => (a.missing.length > 0) - (b.missing.length > 0));
    rs.entries = sorted.map((recipe) => {
      const save = el('button', 'btn small', '☆ 저장');
      save.type = 'button';
      return { recipe, button: save, source: rs.source };
    });
    ui.list.replaceChildren(...rs.entries.map((x) => recipeCard(x.recipe, [x.button])));
    document.dispatchEvent(new CustomEvent('recipes:rendered', { detail: rs.entries }));
    ui.hint.hidden = rs.recipes.length > 0;
    ui.more.hidden = rs.recipes.length === 0;
    updateStale();
  }

  function updateStale() {
    ui.stale.hidden = !rs.recipes.length || signatureOf(window.fridgeApp.getIngredients()) === rs.signature;
  }

  function showError(msg) {
    ui.error.textContent = msg || '';
    ui.error.hidden = !msg;
    ui.retry.hidden = !msg;
  }

  function setLoading(on) {
    ui.loading.hidden = !on;
    ui.more.disabled = on;
    ui.next.classList.toggle('busy', on);
    ui.section.setAttribute('aria-busy', String(on));
  }

  /* ---------- 요청 ---------- */
  async function request(avoid = []) {
    if (rs.controller) return;
    const ingredients = window.fridgeApp.getIngredients();
    if (!ingredients.length) { showError('재료를 먼저 추가해 주세요.'); ui.retry.hidden = true; return; }

    const body = { ingredients: ingredients.slice(0, 50), options: readOptions(), avoid_titles: avoid };
    const key = JSON.stringify([signatureOf(ingredients), body.options, avoid]);
    rs.lastAvoid = avoid;
    showError('');

    const apply = (recipes) => {
      rs.recipes = recipes;
      rs.source = body.ingredients;
      rs.signature = signatureOf(ingredients);
      rs.seenTitles = [...new Set([...rs.seenTitles, ...recipes.map((r) => r.title)])].slice(-30);
      renderRecipes();
    };
    if (rs.cache.has(key)) { apply(rs.cache.get(key)); return; }

    const controller = new AbortController();
    rs.controller = controller;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, TIMEOUT_MS);
    setLoading(true);
    try {
      const res = await fetch('/api/recipes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      let data = null;
      try { data = await res.json(); } catch { /* 본문 없음 */ }
      if (!res.ok) throw new Error((data && data.error && data.error.message) || `서버 오류 (${res.status})`);
      rs.cache.set(key, data.recipes);
      apply(data.recipes);
    } catch (e) {
      if (e.name === 'AbortError') showError(timedOut ? '응답 시간이 초과되었어요.' : '추천을 취소했어요.');
      else if (e instanceof TypeError) showError('서버에 연결할 수 없어요. server.ps1 이 실행 중인지 확인해 주세요.');
      else showError(e.message || '레시피를 만들지 못했어요.');
    } finally {
      clearTimeout(timer);
      rs.controller = null;
      setLoading(false);
    }
  }

  document.addEventListener('ingredients:confirmed', () => {
    ui.section.scrollIntoView({ behavior: 'smooth', block: 'start' });
    request();
  });
  document.addEventListener('ingredients:changed', updateStale);
  ui.more.addEventListener('click', () => request(rs.seenTitles.slice()));
  ui.retry.addEventListener('click', () => request(rs.lastAvoid));
  ui.cancel.addEventListener('click', () => rs.controller && rs.controller.abort());

  // 로그인하면 프로필 값을 조건의 기본값으로 채우고, 로그아웃(null)하면 이 브라우저의 값으로 되돌린다
  function applyProfile(profile) {
    rs.cache.clear();
    if (profile) {
      rs.profileExclude = profile.exclude_ingredients.slice();
      rs.pantry = profile.pantry.slice();
      ui.servings.value = String(profile.default_servings);
      ui.time.value = String(profile.default_max_minutes);
    } else {
      rs.profileExclude = [];
      rs.pantry = [];
      ui.servings.value = '2';
      ui.time.value = '30';
      restoreOptions();
    }
    renderExclude();
  }

  window.fridgeRecipes = { card: recipeCard, current: () => rs.entries, applyProfile };

  restoreOptions();
  renderExclude();
})();
