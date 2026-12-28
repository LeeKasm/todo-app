(() => {
  const api = window.todoAPI;
  const $ = (id) => document.getElementById(id);

  const SEVEN_DAYS = 7 * 24 * 60 * 60 * 1000;
  const CHECK_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
  const TRASH_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 7h15M9 7V5.2a1.2 1.2 0 0 1 1.2-1.2h3.6A1.2 1.2 0 0 1 15 5.2V7"/><path d="M6.5 7l.8 12.1a1.5 1.5 0 0 0 1.5 1.4h6.4a1.5 1.5 0 0 0 1.5-1.4L17.5 7"/><path d="M10 11v6M14 11v6"/></svg>';

  let state = {
    todos: [],
    recycle: [],
    settings: {
      transparency: 50,
      showTitleBar: true,
      openAtLogin: false,
      alwaysOnTop: true,
      autoUpdate: true,
      updateRepo: 'https://github.com/LeeKasm/todo-app',
      updateToken: '',
      useSystemProxy: true,
      bossKey: 'Alt+1',
    },
    locked: false,
  };
  let editingId = null;
  let drag = null;
  let toastTimer = null;
  let emptyConfirmTimer = null;
  let updating = false;
  let bossKeyCapturing = false;
  let bossKeyBeforeCapture = 'Alt+1';

  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const persist = () => api.saveData({ todos: state.todos, recycle: state.recycle, settings: state.settings });

  // ---------- 提示气泡 ----------
  function showToast(message, options = {}) {
    const el = $('toast');
    el.innerHTML = '';
    const text = document.createElement('span');
    text.textContent = message;
    el.appendChild(text);
    if (options.undo) {
      const btn = document.createElement('button');
      btn.className = 'undo';
      btn.textContent = '撤销';
      btn.addEventListener('click', () => { options.undo(); el.classList.remove('show'); });
      el.appendChild(btn);
    }
    el.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    const duration = options.duration || (options.undo ? 4200 : (message.length > 40 ? 8000 : 2000));
    toastTimer = setTimeout(() => el.classList.remove('show'), duration);
  }

  // ---------- 渲染 ----------
  function updateStats() {
    const done = state.todos.filter((t) => t.done).length;
    $('stats').textContent = state.todos.length
      ? `${done} / ${state.todos.length} 已完成`
      : '添加你的第一条待办';
  }

  function updateBadge() {
    const badge = $('recycleBadge');
    const count = state.recycle.length;
    badge.hidden = count === 0;
    badge.textContent = count > 99 ? '99+' : String(count);
    $('recycleCount').textContent = String(count);
  }

  function renderTodos() {
    const list = $('todoList');
    list.innerHTML = '';
    if (!state.todos.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.innerHTML = '<span class="empty-icon">☑</span>暂无待办事项<br/>在上方输入内容，按回车或点 + 添加';
      list.appendChild(empty);
    }
    for (const todo of state.todos) {
      const item = document.createElement('div');
      item.className = 'todo-item' + (todo.done ? ' done' : '');
      item.dataset.id = todo.id;

      const check = document.createElement('button');
      check.className = 'check';
      check.type = 'button';
      check.title = todo.done ? '标记为未完成' : '标记为已完成';
      check.setAttribute('aria-label', check.title);
      check.innerHTML = CHECK_SVG;

      const text = document.createElement('div');
      text.className = 'todo-text';
      text.textContent = todo.text;
      text.title = '双击修改内容 · 按住拖动可排序';

      const del = document.createElement('button');
      del.className = 'delete-btn';
      del.type = 'button';
      del.title = '移入回收站';
      del.setAttribute('aria-label', '移入回收站');
      del.innerHTML = TRASH_SVG;

      item.append(check, text, del);
      list.appendChild(item);
    }
    updateStats();
    updateBadge();
  }

  function remainingText(deletedAt) {
    const left = SEVEN_DAYS - (Date.now() - Number(deletedAt || 0));
    if (left <= 0) return '即将自动清除';
    const totalHours = Math.max(1, Math.ceil(left / 3600000));
    const days = Math.floor(totalHours / 24);
    const hours = totalHours % 24;
    return days > 0 ? `剩余 ${days} 天 ${hours} 小时` : `剩余 ${hours} 小时`;
  }

  function renderRecycle() {
    const list = $('recycleList');
    list.innerHTML = '';
    updateBadge();
    if (!state.recycle.length) {
      const empty = document.createElement('div');
      empty.className = 'recycle-empty';
      empty.textContent = '回收站是空的';
      list.appendChild(empty);
      return;
    }
    for (const item of state.recycle) {
      const row = document.createElement('div');
      row.className = 'recycle-item';

      const info = document.createElement('div');
      info.className = 'recycle-info';
      const text = document.createElement('div');
      text.className = 'recycle-text';
      text.textContent = item.text;
      const meta = document.createElement('div');
      meta.className = 'recycle-meta';
      const d = new Date(Number(item.deletedAt || Date.now()));
      const pad = (n) => String(n).padStart(2, '0');
      meta.textContent = `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())} 删除 · ${remainingText(item.deletedAt)}`;
      info.append(text, meta);

      const restore = document.createElement('button');
      restore.className = 'mini-btn';
      restore.textContent = '恢复';
      restore.addEventListener('click', () => restoreTodo(item.id));

      const remove = document.createElement('button');
      remove.className = 'mini-btn danger';
      remove.textContent = '删除';
      remove.addEventListener('click', () => {
        state.recycle = state.recycle.filter((r) => r.id !== item.id);
        persist();
        renderRecycle();
        showToast('已彻底删除');
      });

      row.append(info, restore, remove);
      list.appendChild(row);
    }
  }

  function renderSettings() {
    const s = state.settings;
    $('transparencyRange').value = String(s.transparency);
    $('transparencyValue').textContent = `${s.transparency}%`;
    $('showTitleBarCheck').checked = !!s.showTitleBar;
    $('alwaysOnTopCheck').checked = !!s.alwaysOnTop;
    $('autoUpdateCheck').checked = s.autoUpdate !== false;
    $('useSystemProxyCheck').checked = s.useSystemProxy !== false;
    $('updateRepoInput').value = s.updateRepo || 'https://github.com/LeeKasm/todo-app';
    $('updateTokenInput').value = s.updateToken || '';
    $('bossKeyInput').value = s.bossKey ?? 'Alt+1';
    document.body.classList.toggle('hide-titlebar', !s.showTitleBar);
  }

  // ---------- 待办操作 ----------
  function addTodo() {
    const input = $('todoInput');
    const value = input.value.trim();
    if (!value) return;
    state.todos.unshift({ id: uid(), text: value, done: false, createdAt: Date.now() });
    input.value = '';
    persist();
    renderTodos();
    $('todoList').scrollTop = 0;
  }

  function toggleTodo(id) {
    const todo = state.todos.find((t) => t.id === id);
    if (!todo) return;
    todo.done = !todo.done;
    persist();
    renderTodos();
  }

  function deleteTodo(id) {
    const idx = state.todos.findIndex((t) => t.id === id);
    if (idx < 0) return;
    const [todo] = state.todos.splice(idx, 1);
    state.recycle.unshift({ ...todo, deletedAt: Date.now(), originalIndex: idx });
    persist();
    renderTodos();
    renderRecycle();
    showToast('已移入回收站', { undo: () => restoreTodo(id) });
  }

  function restoreTodo(id) {
    const idx = state.recycle.findIndex((r) => r.id === id);
    if (idx < 0) return;
    const [item] = state.recycle.splice(idx, 1);
    const at = Math.max(0, Math.min(state.todos.length, Number(item.originalIndex ?? 0)));
    state.todos.splice(at, 0, { id: item.id, text: item.text, done: !!item.done, createdAt: item.createdAt });
    persist();
    renderTodos();
    renderRecycle();
    showToast('已恢复待办');
  }

  function startEdit(id) {
    const todo = state.todos.find((t) => t.id === id);
    if (!todo) return;
    editingId = id;
    const item = $('todoList').querySelector(`.todo-item[data-id="${CSS.escape(id)}"]`);
    if (!item) { editingId = null; return; }
    item.classList.add('editing');
    const textEl = item.querySelector('.todo-text');
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'edit-input';
    input.value = todo.text;
    textEl.replaceWith(input);
    input.focus();
    input.select();

    let closed = false;
    const finish = (save) => {
      if (closed) return;
      closed = true;
      editingId = null;
      const value = input.value.trim();
      if (save && value && value !== todo.text) {
        todo.text = value;
        persist();
      }
      renderTodos();
    };
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    });
    input.addEventListener('blur', () => finish(true));
  }

  // ---------- 拖拽排序 ----------
  const todoList = $('todoList');

  function updateDropLine(pointerY) {
    const items = [...todoList.querySelectorAll('.todo-item')].filter((el) => el !== drag.el);
    let target = items.length;
    let beforeEl = null;
    for (let i = 0; i < items.length; i++) {
      const r = items[i].getBoundingClientRect();
      if (pointerY < r.top + r.height / 2) {
        target = i;
        beforeEl = items[i];
        break;
      }
    }
    drag.targetIndex = target;
    if (beforeEl) todoList.insertBefore(drag.line, beforeEl);
    else todoList.appendChild(drag.line);
  }

  function autoScroll(pointerY) {
    const r = todoList.getBoundingClientRect();
    if (pointerY < r.top + 26) todoList.scrollTop -= 10;
    else if (pointerY > r.bottom - 26) todoList.scrollTop += 10;
  }

  todoList.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || editingId) return;
    const item = e.target.closest('.todo-item');
    if (!item || e.target.closest('.check, .delete-btn, .edit-input')) return;
    drag = {
      id: item.dataset.id,
      el: item,
      startY: e.clientY,
      startX: e.clientX,
      pointerId: e.pointerId,
      active: false,
      line: null,
      targetIndex: -1,
    };
    try { item.setPointerCapture(e.pointerId); } catch (_) {}
  });

  window.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    const dy = e.clientY - drag.startY;
    const dx = e.clientX - drag.startX;
    if (!drag.active) {
      if (Math.abs(dy) < 5 && Math.abs(dx) < 5) return;
      drag.active = true;
      drag.el.classList.add('dragging');
      drag.line = document.createElement('div');
      drag.line.className = 'drop-line';
      todoList.appendChild(drag.line);
    }
    drag.el.style.transform = `translateY(${dy}px)`;
    updateDropLine(e.clientY);
    autoScroll(e.clientY);
  });

  const finishDrag = (e) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    const d = drag;
    drag = null;
    if (!d.active) return;
    d.el.style.transform = '';
    d.el.classList.remove('dragging');
    const targetIndex = d.targetIndex;
    if (d.line && d.line.parentNode) d.line.remove();
    const from = state.todos.findIndex((t) => t.id === d.id);
    if (from < 0 || targetIndex < 0) { renderTodos(); return; }
    const to = Math.max(0, Math.min(state.todos.length - 1, targetIndex));
    if (to === from) { renderTodos(); return; }
    const [moved] = state.todos.splice(from, 1);
    state.todos.splice(to, 0, moved);
    persist();
    renderTodos();
  };
  window.addEventListener('pointerup', finishDrag);
  window.addEventListener('pointercancel', finishDrag);

  // ---------- 列表事件 ----------
  todoList.addEventListener('click', (e) => {
    const check = e.target.closest('.check');
    if (check) {
      toggleTodo(check.closest('.todo-item').dataset.id);
      return;
    }
    const del = e.target.closest('.delete-btn');
    if (del) {
      deleteTodo(del.closest('.todo-item').dataset.id);
    }
  });

  todoList.addEventListener('dblclick', (e) => {
    if (e.target.closest('.check, .delete-btn, .edit-input')) return;
    const item = e.target.closest('.todo-item');
    if (item) startEdit(item.dataset.id);
  });

  $('todoInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); addTodo(); }
  });
  $('addBtn').addEventListener('click', addTodo);

  // ---------- 弹层 ----------
  function closePopups() {
    $('settingsPopup').hidden = true;
    $('recyclePopup').hidden = true;
    if (!updating) $('updatePopup').hidden = true;
    resetEmptyConfirm();
  }

  function togglePopup(id) {
    const el = $(id);
    const willOpen = el.hidden;
    closePopups();
    if (willOpen) {
      el.hidden = false;
      if (id === 'recyclePopup') {
        api.purgeRecycle().then(() => renderRecycle());
      }
    }
  }

  function resetEmptyConfirm() {
    if (emptyConfirmTimer) clearTimeout(emptyConfirmTimer);
    emptyConfirmTimer = null;
    $('emptyRecycleBtn').textContent = '清空';
  }

  $('settingsBtn').addEventListener('click', (e) => { e.stopPropagation(); togglePopup('settingsPopup'); });
  $('footerSettingsBtn').addEventListener('click', (e) => { e.stopPropagation(); togglePopup('settingsPopup'); });
  $('recycleBtn').addEventListener('click', (e) => { e.stopPropagation(); togglePopup('recyclePopup'); });
  $('settingsPopup').addEventListener('click', (e) => e.stopPropagation());
  $('recyclePopup').addEventListener('click', (e) => e.stopPropagation());
  document.addEventListener('click', () => closePopups());

  $('emptyRecycleBtn').addEventListener('click', () => {
    const btn = $('emptyRecycleBtn');
    if (btn.textContent !== '确认清空？') {
      btn.textContent = '确认清空？';
      emptyConfirmTimer = setTimeout(resetEmptyConfirm, 3500);
      return;
    }
    state.recycle = [];
    persist();
    resetEmptyConfirm();
    renderRecycle();
    showToast('回收站已清空');
  });

  // ---------- 设置控件 ----------
  $('transparencyRange').addEventListener('input', (e) => {
    const value = Number(e.target.value);
    state.settings.transparency = value;
    $('transparencyValue').textContent = `${value}%`;
    api.setTransparency(value);
    persist();
  });

  function toggleTitleBar() {
    state.settings.showTitleBar = !state.settings.showTitleBar;
    renderSettings();
    persist();
    showToast(state.settings.showTitleBar ? '已显示标题栏' : '已隐藏标题栏');
  }

  $('showTitleBarCheck').addEventListener('change', (e) => {
    state.settings.showTitleBar = e.target.checked;
    document.body.classList.toggle('hide-titlebar', !e.target.checked);
    persist();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || editingId || updating || bossKeyCapturing) return;
    e.preventDefault();
    closePopups();
    toggleTitleBar();
  });

  $('alwaysOnTopCheck').addEventListener('change', (e) => {
    state.settings.alwaysOnTop = e.target.checked;
    persist();
    showToast(e.target.checked ? '窗口已置顶' : '已取消置顶');
  });

  $('openAtLoginCheck').addEventListener('change', async (e) => {
    const enabled = e.target.checked;
    state.settings.openAtLogin = await api.setStartup(enabled);
    persist();
    showToast(enabled ? '已开启开机自启' : '已关闭开机自启');
  });

  // ---------- 老板键（全局显示/隐藏） ----------
  // 将键盘事件转换成 Electron 全局快捷键字符串，例如 Alt+1、Ctrl+Shift+S
  function eventToAccelerator(e) {
    const mods = [];
    if (e.ctrlKey) mods.push('Ctrl');
    if (e.altKey) mods.push('Alt');
    if (e.shiftKey) mods.push('Shift');
    if (e.metaKey) mods.push('Meta');
    if (!mods.length) return '';

    let key = '';
    const code = e.code || '';
    if (/^Digit[0-9]$/.test(code)) key = code.slice(5);
    else if (/^Numpad[0-9]$/.test(code)) key = `Num${code.slice(6)}`;
    else if (/^Key[A-Z]$/.test(code)) key = code.slice(3);
    else if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) key = code;
    else {
      const named = {
        Space: 'Space', Enter: 'Enter', Escape: 'Escape', Tab: 'Tab',
        Backspace: 'Backspace', Delete: 'Delete', Insert: 'Insert',
        Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
        ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
        NumpadAdd: 'NumAdd', NumpadSubtract: 'NumSub', NumpadMultiply: 'NumMult',
        NumpadDivide: 'NumDiv', NumpadDecimal: 'NumDec',
      };
      key = named[code] || '';
    }
    return key ? [...mods, key].join('+') : '';
  }

  async function applyBossKey(value, silent = false) {
    const key = (value || '').trim().replace(/\s+/g, '');
    const res = await api.setBossKey(key);
    if (!res || !res.ok) {
      $('bossKeyInput').value = (res && res.key) || state.settings.bossKey || 'Alt+1';
      showToast('快捷键无效或已被占用，请换一个');
      return false;
    }
    state.settings.bossKey = res.key;
    $('bossKeyInput').value = res.key;
    if (!silent) showToast(res.key ? `老板键已设为 ${res.key}` : '已关闭老板键');
    return true;
  }

  function endBossKeyCapture() {
    bossKeyCapturing = false;
    $('bossKeyInput').classList.remove('recording');
    $('bossKeyInput').placeholder = '点击后按组合键';
  }

  const bossKeyInput = $('bossKeyInput');

  bossKeyInput.addEventListener('focus', () => {
    if (bossKeyCapturing) return;
    bossKeyCapturing = true;
    bossKeyBeforeCapture = state.settings.bossKey || 'Alt+1';
    bossKeyInput.classList.add('recording');
    bossKeyInput.placeholder = '请按下组合键...';
    // 录制期间临时注销，避免当前老板键抢先触发显示/隐藏
    api.setBossKey('', true);
  });

  bossKeyInput.addEventListener('keydown', async (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      endBossKeyCapture();
      bossKeyInput.value = bossKeyBeforeCapture;
      await applyBossKey(bossKeyBeforeCapture, true);
      bossKeyInput.blur();
      showToast('已取消录制');
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const typed = bossKeyInput.value.trim();
      endBossKeyCapture();
      await applyBossKey(typed);
      bossKeyInput.blur();
      return;
    }
    const acc = eventToAccelerator(e);
    if (!acc) return; // 单独按下修饰键时继续等待
    e.preventDefault();
    endBossKeyCapture();
    bossKeyInput.value = acc;
    await applyBossKey(acc);
    bossKeyInput.blur();
  });

  bossKeyInput.addEventListener('blur', async () => {
    if (!bossKeyCapturing) return;
    const typed = bossKeyInput.value.trim();
    endBossKeyCapture();
    if (typed !== bossKeyBeforeCapture) {
      await applyBossKey(typed);
    } else {
      await applyBossKey(bossKeyBeforeCapture, true);
    }
  });

  $('bossKeyResetBtn').addEventListener('click', async () => {
    if (bossKeyCapturing) endBossKeyCapture();
    await applyBossKey('Alt+1');
  });

  // ---------- 自动更新 ----------
  function showUpdatePopup(info) {
    $('updateVersion').textContent = `v${info.latestVersion}`;
    $('updateNotes').textContent = info.notes || '暂无更新说明';
    $('updateProgress').hidden = true;
    $('updateLaterBtn').hidden = false;
    $('updateNowBtn').hidden = false;
    $('updateLaterBtn').disabled = false;
    $('updateNowBtn').disabled = false;
    closePopups();
    $('updatePopup').hidden = false;
  }

  $('autoUpdateCheck').addEventListener('change', (e) => {
    state.settings.autoUpdate = e.target.checked;
    persist();
    showToast(e.target.checked ? '已开启启动检查更新' : '已关闭自动检查更新');
  });

  $('useSystemProxyCheck').addEventListener('change', (e) => {
    state.settings.useSystemProxy = e.target.checked;
    persist();
    showToast(e.target.checked ? '更新将自动走系统代理' : '更新将直连下载');
  });

  $('updateRepoInput').addEventListener('change', (e) => {
    state.settings.updateRepo = e.target.value.trim() || 'https://github.com/LeeKasm/todo-app';
    e.target.value = state.settings.updateRepo;
    persist();
  });

  $('updateTokenInput').addEventListener('change', (e) => {
    state.settings.updateToken = e.target.value.trim();
    persist();
  });

  $('checkUpdateBtn').addEventListener('click', () => {
    closePopups();
    showToast('正在检查更新...');
    api.checkUpdate();
  });

  $('updateLaterBtn').addEventListener('click', () => {
    $('updatePopup').hidden = true;
  });

  $('updateNowBtn').addEventListener('click', async () => {
    updating = true;
    $('updateLaterBtn').disabled = true;
    $('updateNowBtn').disabled = true;
    $('updateProgress').hidden = false;
    $('updateStatus').textContent = '正在下载更新包...';
    $('progressFill').style.width = '0%';
    try {
      await api.startUpdate();
    } catch (err) {
      updating = false;
      $('updateProgress').hidden = true;
      $('updateLaterBtn').disabled = false;
      $('updateNowBtn').disabled = false;
      showToast(`更新失败：${err.message || err}`);
    }
  });

  api.onUpdateAvailable((info) => showUpdatePopup(info));
  api.onUpdateProgress(({ phase, percent }) => {
    $('updateStatus').textContent = `${phase} ${percent}%`;
    $('progressFill').style.width = `${percent}%`;
  });
  api.onUpdateError((message) => {
    updating = false;
    $('updateProgress').hidden = true;
    $('updateLaterBtn').disabled = false;
    $('updateNowBtn').disabled = false;
    showToast(`更新失败：${message}`);
  });
  api.onUpdateToast((message) => showToast(message));

  // ---------- 锁定与窗口控制 ----------
  function applyLockedUI() {
    document.body.classList.toggle('locked', state.locked);
    $('lockBtn').dataset.tip = state.locked ? '解锁窗口' : '锁定窗口';
    $('lockBtn').setAttribute('aria-label', $('lockBtn').dataset.tip);
  }

  $('lockBtn').addEventListener('click', async () => {
    state.locked = await api.setLocked(!state.locked);
    applyLockedUI();
    showToast(state.locked ? '窗口已锁定，无法拖动' : '窗口已解锁，可拖动标题栏移动');
  });

  $('closeBtn').addEventListener('click', () => {
    closePopups();
    api.hideWindow();
  });

  api.onLockedChanged((locked) => {
    state.locked = locked;
    applyLockedUI();
  });
  api.onOpenRecycle(() => {
    closePopups();
    $('recyclePopup').hidden = false;
    api.purgeRecycle().then(() => renderRecycle());
  });
  api.onOpenSettings(() => {
    closePopups();
    $('settingsPopup').hidden = false;
  });
  api.onWindowHide(() => closePopups());
  api.onToast((msg) => showToast(msg));

  // ---------- 初始化 ----------
  async function renderVersion() {
    try {
      const version = await api.getVersion();
      if (!version) return;
      const label = `v${version}`;
      $('appVersion').textContent = label;
      $('appVersion').title = `当前版本 ${version}`;
      $('settingsVersion').textContent = label;
    } catch (_) {}
  }

  async function init() {
    renderVersion();
    try {
      state = await api.loadData();
    } catch (_) {}
    await api.purgeRecycle();
    renderSettings();
    renderTodos();
    renderRecycle();
    applyLockedUI();
    api.getStartup().then((val) => {
      state.settings.openAtLogin = val;
      $('openAtLoginCheck').checked = val;
    });
    $('todoInput').focus();
  }
  init();
})();
