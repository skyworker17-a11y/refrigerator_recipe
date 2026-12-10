'use strict';
/* 냉장고 셰프 - 1단계: 사진 업로드 → 재료 인식 → 재료 편집 */

const MAX_BYTES = 10 * 1024 * 1024;
const ALLOWED = ['image/jpeg', 'image/png', 'image/webp'];
const MAX_SIDE = 1024;
const NAME_MAX = 30;
const STORE_KEY = 'fridge.ingredients.v1';
const CLIENT_TIMEOUT_MS = 100000;

const $ = (id) => document.getElementById(id);
const el = {
  dropzone: $('dropzone'), dropEmpty: $('drop-empty'), preview: $('preview'),
  fileInput: $('file-input'), cameraInput: $('camera-input'),
  btnPick: $('btn-pick'), btnCamera: $('btn-camera'), btnClearPhoto: $('btn-clear-photo'),
  uploadError: $('upload-error'), loading: $('loading'), btnCancel: $('btn-cancel'),
  count: $('count'), emptyMsg: $('empty-msg'), chips: $('chips'), legend: $('legend'),
  addForm: $('add-form'), addInput: $('add-input'), addMsg: $('add-msg'),
  btnRetry: $('btn-retry'), btnReset: $('btn-reset'), btnNext: $('btn-next'),
  toast: $('toast'), toastText: $('toast-text'), toastAction: $('toast-action'),
};

const state = {
  ingredients: [],   // { id, name, category, confidence }
  imageDataUrl: null, // 리사이즈된 JPEG data URI (재인식용)
  controller: null,
  nextId: 1,
  undo: null,
};

/* ---------- 유틸 ---------- */
const normalize = (s) => String(s).replace(/\s+/g, ' ').trim();
const keyOf = (s) => normalize(s).toLowerCase();
const hasName = (name, exceptId) =>
  state.ingredients.some((i) => i.id !== exceptId && keyOf(i.name) === keyOf(name));

let toastTimer;
function showToast(text, actionFn) {
  el.toastText.textContent = text;
  el.toastAction.hidden = !actionFn;
  el.toastAction.onclick = actionFn ? () => { actionFn(); hideToast(); } : null;
  el.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, actionFn ? 6000 : 3500);
}
function hideToast() { el.toast.hidden = true; }

function showUploadError(msg) {
  el.uploadError.textContent = msg || '';
  el.uploadError.hidden = !msg;
}

/* ---------- 저장/복원 (새로고침 대비) ---------- */
function persist() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify({ ingredients: state.ingredients, nextId: state.nextId }));
  } catch { /* 저장 공간 문제는 무시 */ }
}
function restore() {
  try {
    const d = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
    if (d && Array.isArray(d.ingredients)) {
      state.ingredients = d.ingredients
        .filter((i) => i && typeof i.name === 'string')
        .map((i) => ({ id: i.id, name: normalize(i.name).slice(0, NAME_MAX), category: String(i.category || '기타'), confidence: Number(i.confidence ?? 1), manual: !!i.manual }));
      state.nextId = Math.max(d.nextId || 1, ...state.ingredients.map((i) => i.id + 1), 1);
    }
  } catch { /* 손상된 데이터는 무시 */ }
}

/* ---------- 렌더링 (textContent만 사용: XSS 방지) ---------- */
function render() {
  const n = state.ingredients.length;
  el.count.textContent = n;
  el.emptyMsg.hidden = n > 0;
  el.btnReset.disabled = n === 0;
  el.btnNext.disabled = n === 0;
  el.btnRetry.disabled = !state.imageDataUrl || !!state.controller;
  el.legend.hidden = !state.ingredients.some((i) => i.confidence < 0.5);

  renderChips();
  persist();
}

// 편집 중인 칩은 DOM에서 떼지 않고 그대로 둔 채, 나머지만 다시 그린다
function renderChips() {
  const editing = el.chips.querySelector('li.editing');
  const keep = editing && state.ingredients.some((i) => String(i.id) === editing.dataset.id) ? editing : null;
  for (const child of [...el.chips.children]) {
    if (child !== keep) child.remove();
  }
  let passed = false;
  for (const ing of state.ingredients) {
    if (keep && String(ing.id) === keep.dataset.id) { passed = true; continue; }
    el.chips.insertBefore(chipEl(ing), keep && !passed ? keep : null);
  }
}

// 칩의 버튼을 눌러도 편집 중인 입력창의 포커스를 빼앗지 않는다 (blur로 위치가 바뀌어 첫 클릭이 빗나가는 것 방지)
el.chips.addEventListener('mousedown', (e) => {
  if (e.target.closest('button')) e.preventDefault();
});

function chipEl(ing) {
  const li = document.createElement('li');
  li.className = 'chip' + (ing.confidence < 0.5 ? ' low' : '');
  li.dataset.id = ing.id;

  const label = document.createElement('button');
  label.type = 'button';
  label.className = 'chip-label';
  label.textContent = (ing.confidence < 0.5 ? '⚠ ' : '') + ing.name;
  label.title = '눌러서 수정';
  label.setAttribute('aria-label', `${ing.name} 수정`);
  label.addEventListener('click', () => startEdit(li, ing));

  const cat = document.createElement('span');
  cat.className = 'chip-cat';
  cat.textContent = ing.category;

  const del = document.createElement('button');
  del.type = 'button';
  del.className = 'chip-del';
  del.textContent = '✕';
  del.setAttribute('aria-label', `${ing.name} 삭제`);
  del.addEventListener('click', () => removeIngredient(ing.id));

  li.append(label, cat, del);
  return li;
}

function startEdit(li, ing) {
  const input = document.createElement('input');
  input.className = 'chip-edit';
  input.type = 'text';
  input.maxLength = NAME_MAX;
  input.value = ing.name;
  input.setAttribute('aria-label', '재료 이름 수정');
  li.classList.add('editing');
  li.replaceChildren(input);
  input.focus();
  input.select();

  let done = false;
  const finish = (save, byKeyboard) => {
    // 목록에서 이미 제거된 칩의 blur는 무시한다
    if (done || !li.isConnected || !state.ingredients.includes(ing)) return;
    done = true;
    if (save) {
      const v = normalize(input.value);
      if (!v) { showToast('재료 이름을 입력해 주세요.'); }
      else if (hasName(v, ing.id)) { showToast(`'${v}'은(는) 이미 목록에 있어요.`); }
      else { ing.name = v.slice(0, NAME_MAX); ing.confidence = 1; ing.manual = true; }
    }
    // 이 칩만 교체한다
    li.classList.remove('editing');
    li.replaceWith(chipEl(ing));
    render();
    if (byKeyboard) el.chips.querySelector(`li[data-id="${ing.id}"] .chip-label`)?.focus();
  };
  input.addEventListener('keydown', (e) => {
    if (e.isComposing) return; // 한글 조합 중의 Enter는 무시
    if (e.key === 'Enter') { e.preventDefault(); finish(true, true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false, true); }
  });
  input.addEventListener('blur', () => finish(true, false));
}

/* ---------- 재료 편집 ---------- */
function addIngredient(name, category = '직접 추가', confidence = 1, manual = true) {
  const v = normalize(name).slice(0, NAME_MAX);
  if (!v) return { ok: false, msg: '재료 이름을 입력해 주세요.' };
  if (hasName(v)) return { ok: false, msg: `'${v}'은(는) 이미 목록에 있어요.` };
  state.ingredients.push({ id: state.nextId++, name: v, category, confidence, manual });
  return { ok: true };
}

function removeIngredient(id) {
  const idx = state.ingredients.findIndex((i) => i.id === id);
  if (idx < 0) return;
  const [removed] = state.ingredients.splice(idx, 1);
  render();
  // 키보드 사용자가 위치를 잃지 않도록 다음 칩(없으면 추가 입력창)으로 포커스 이동
  if (!el.chips.querySelector('li.editing')) {
    const dels = el.chips.querySelectorAll('.chip-del');
    (dels[Math.min(idx, dels.length - 1)] || el.addInput).focus({ preventScroll: true });
  }
  showToast(`'${removed.name}' 삭제됨`, () => {
    if (!hasName(removed.name)) state.ingredients.splice(Math.min(idx, state.ingredients.length), 0, removed);
    render();
  });
}

el.addForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const r = addIngredient(el.addInput.value);
  el.addMsg.textContent = r.ok ? '' : r.msg;
  if (r.ok) { el.addInput.value = ''; render(); }
  el.addInput.focus();
});

el.btnReset.addEventListener('click', () => {
  if (!state.ingredients.length) return;
  const backup = state.ingredients.slice();
  state.ingredients = [];
  render();
  showToast('재료 목록을 초기화했어요.', () => { state.ingredients = backup; render(); });
});

el.btnNext.addEventListener('click', () => {
  // 2단계 연결 지점: 확정된 재료 배열을 이벤트로 전달
  const names = state.ingredients.map((i) => i.name);
  document.dispatchEvent(new CustomEvent('ingredients:confirmed', { detail: { ingredients: names } }));
  showToast(`재료 ${names.length}개 확정! 레시피 추천은 2단계에서 제공됩니다.`);
});
window.fridgeApp = { getIngredients: () => state.ingredients.map((i) => i.name) };

/* ---------- 이미지 입력 ---------- */
function validateFile(file) {
  if (!file) return '파일을 선택해 주세요.';
  if (!ALLOWED.includes(file.type)) return 'JPG, PNG, WEBP 형식의 이미지만 올릴 수 있어요.';
  if (file.size > MAX_BYTES) return `파일이 너무 커요. 10MB 이하로 올려 주세요. (현재 ${(file.size / 1048576).toFixed(1)}MB)`;
  return '';
}

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('decode')); };
    img.src = url;
  });
}

async function toResizedDataUrl(file) {
  const img = await loadImage(file);
  const scale = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.max(1, Math.round(img.naturalWidth * scale));
  const h = Math.max(1, Math.round(img.naturalHeight * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';            // 투명 PNG 배경 처리
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);
  return canvas.toDataURL('image/jpeg', 0.85);
}

const isBusy = () => state.reading || !!state.controller;

async function handleFile(file) {
  // 인식 중에 사진을 바꾸면 이전 사진의 결과가 새 사진에 붙으므로 받지 않는다
  if (isBusy()) { showToast('인식 중이에요. 끝난 뒤에 올리거나 취소를 눌러 주세요.'); return; }
  showUploadError('');
  const err = validateFile(file);
  if (err) { showUploadError(err); return; }
  state.reading = true;
  try {
    state.imageDataUrl = await toResizedDataUrl(file);
  } catch {
    showUploadError('이미지를 읽을 수 없어요. 다른 사진으로 시도해 주세요.');
    return;
  } finally {
    state.reading = false;
  }
  el.preview.src = state.imageDataUrl;
  el.preview.hidden = false;
  el.dropEmpty.hidden = true;
  el.btnClearPhoto.hidden = false;
  render();
  recognize();
}

function clearPhoto() {
  cancelRecognition();
  state.imageDataUrl = null;
  el.preview.removeAttribute('src');
  el.preview.hidden = true;
  el.dropEmpty.hidden = false;
  el.btnClearPhoto.hidden = true;
  showUploadError('');
  render();
}

const openPicker = () => {
  if (isBusy()) return;
  el.fileInput.value = '';
  el.fileInput.click();
};
el.dropzone.addEventListener('click', openPicker);
el.dropzone.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openPicker(); }
});
el.btnPick.addEventListener('click', openPicker);
el.btnCamera.addEventListener('click', () => { el.cameraInput.value = ''; el.cameraInput.click(); });
el.btnClearPhoto.addEventListener('click', clearPhoto);
el.fileInput.addEventListener('change', () => handleFile(el.fileInput.files[0]));
el.cameraInput.addEventListener('change', () => handleFile(el.cameraInput.files[0]));

['dragenter', 'dragover'].forEach((t) =>
  el.dropzone.addEventListener(t, (e) => { e.preventDefault(); el.dropzone.classList.add('dragover'); }));
['dragleave', 'drop'].forEach((t) =>
  el.dropzone.addEventListener(t, (e) => { e.preventDefault(); el.dropzone.classList.remove('dragover'); }));
el.dropzone.addEventListener('drop', (e) => {
  const files = e.dataTransfer && e.dataTransfer.files;
  if (files && files.length) handleFile(files[0]);
});
// 드롭존 밖에 떨어뜨렸을 때 브라우저가 파일을 열어버리는 것 방지
['dragover', 'drop'].forEach((t) => window.addEventListener(t, (e) => e.preventDefault()));

/* ---------- 재료 인식 호출 ---------- */
function setLoading(on) {
  el.loading.hidden = !on;
  el.btnPick.disabled = el.btnCamera.disabled = on;
  el.dropzone.setAttribute('aria-disabled', String(on));
}

function cancelRecognition() {
  if (state.controller) { state.controller.abort(); }
}

// replace: 성공했을 때에만 이전 AI 결과(직접 추가/수정하지 않은 것)를 새 결과로 바꾼다
async function recognize({ replace = false } = {}) {
  if (!state.imageDataUrl || state.controller) return;
  const controller = new AbortController();
  state.controller = controller;
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, CLIENT_TIMEOUT_MS);
  setLoading(true);
  showUploadError('');
  render();
  try {
    const res = await fetch('/api/recognize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image: state.imageDataUrl }),
      signal: controller.signal,
    });
    let data = null;
    try { data = await res.json(); } catch { /* 본문 없음 */ }
    if (!res.ok) throw new Error((data && data.error && data.error.message) || `서버 오류 (${res.status})`);

    // 직접 추가/수정한 재료는 유지하고, AI가 찾은 새 재료만 병합
    const found = (data && data.ingredients) || [];
    if (replace && found.length) {
      const editingId = el.chips.querySelector('li.editing')?.dataset.id;
      state.ingredients = state.ingredients.filter((i) => i.manual || String(i.id) === editingId);
    }
    let added = 0;
    for (const it of found) {
      if (addIngredient(it.name, it.category || '기타', Number(it.confidence ?? 0.7), false).ok) added++;
    }
    render();
    if (added === 0) showToast('새로 인식된 재료가 없어요. 직접 추가해 보세요.');
    else showToast(`재료 ${added}개를 찾았어요.`);
  } catch (e) {
    if (e.name === 'AbortError') {
      showUploadError(timedOut ? '응답 시간이 초과되었어요. [같은 사진으로 다시 인식]을 눌러 주세요.' : '인식을 취소했어요.');
    } else {
      // fetch 자체가 실패하면 TypeError (서버 꺼짐, 연결 끊김)
      const msg = e instanceof TypeError ? '서버에 연결할 수 없어요. server.ps1 이 실행 중인지 확인해 주세요.' : (e.message || '인식에 실패했어요.');
      showUploadError(msg + ' [같은 사진으로 다시 인식]을 누르거나 직접 추가해 주세요.');
    }
  } finally {
    clearTimeout(timer);
    state.controller = null;
    setLoading(false);
    render();
  }
}

el.btnCancel.addEventListener('click', cancelRecognition);
el.btnRetry.addEventListener('click', () => recognize({ replace: true }));

/* ---------- 시작 ---------- */
restore();
render();
