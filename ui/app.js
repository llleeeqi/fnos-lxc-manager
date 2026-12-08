/* FnLxc v2 — 完整前端 */
const API = '/app/lxcmanager/api/lxc';
const SYS_API = '/app/lxcmanager/api';
let containers = [], templates = [], selected = new Set(), currentContainer = '';
let proxmoxLoaded = false, proxmoxData = null;
let cacheLoaded = false, cacheData = null;
let activeCreateTab = 'local';
let confirmCallback = null, confirmFocus = null, promptCallback = null;
let autoRefresh = null;
let filterState = ''; // '' | 'running' | 'stopped' | 'frozen'
let appVersion = '';  // 来自 /api/version（后端读 app/.version）
let lxcUpgradeTimer = null, lxcVersionInfo = null;
let loadedSettings = null;  // 设置页最近一次加载的设置（用于判断备份路径是否变化）

// ═══════════ API ═══════════
async function api(method, path, body, signal) {
  const opts = { method, headers: { 'Content-Type': 'application/json' }, signal };
  if (method === 'GET') opts.cache = 'no-store';
  if (body) opts.body = JSON.stringify(body);
  const r = await fetch(path, opts);
  let d;
  try { d = await r.json(); } catch(e) { d = { success: false }; }
  if (r.status === 403) {
    // 后端按 fnOS 网关的 X-Trim-Isadmin 头拒绝了非管理员
    const msg = d.error || '仅管理员可使用 LXC 容器管理';
    showAdminOnlyNotice(msg);
    const err = new Error(msg);
    err.status = 403;
    throw err;
  }
  if (!r.ok && !d.success) throw new Error(d.error || `HTTP ${r.status}`);
  if (!d.success) throw new Error(d.error || '请求失败');
  return d;
}
// 非管理员访问：页面顶部常驻提示（只插一次），并弹一次 toast
let adminNoticeShown = false;
function showAdminOnlyNotice(msg) {
  if (adminNoticeShown) return;
  adminNoticeShown = true;
  const bar = document.createElement('div');
  bar.id = 'admin-only-notice';
  bar.setAttribute('role', 'alert');
  bar.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:10000;padding:10px 16px;'
    + 'background:#d93026;color:#fff;text-align:center;font-size:14px;';
  bar.textContent = msg + '：当前飞牛账号不是管理员，请使用管理员账号登录后再打开本应用。';
  document.body.appendChild(bar);
  toast(msg, 'error');
}
async function lxc(url, method = 'GET', body) { return api(method, `${API}${url}`, body); }
async function sys(url, method = 'GET', body) { return api(method, `${SYS_API}${url}`, body); }

// ═══════════ IP Polling ═══════════
function pollContainerIP(name) {
  let attempts = 0;
  const maxAttempts = 30; // 60s 超时
  const delay = 2000;
  function tick() {
    lxc('/' + encodeURIComponent(name)).then(r => {
      const info = r.data || {};
      const ipv4 = (info.ipv4 || []).filter(ip => ip !== '127.0.0.1');
      const ipv6 = info.ipv6 || [];
      // 只用 IPv4 判断成功（DHCP 可能稍后分配），IPv6 收集到最后一起显示
      if (ipv4.length > 0) {
        const all = [...ipv4, ...ipv6].filter(ip => ip !== '::1');
        toast(name + ' IP: ' + all.join(', '), 'success');
        loadContainers();
        return;
      }
      attempts++;
      if (attempts < maxAttempts) setTimeout(tick, delay);
    }).catch(() => {
      attempts++;
      if (attempts < maxAttempts) setTimeout(tick, delay);
    });
  }
  // 等 2 秒让容器启动稳定后再开始轮询
  setTimeout(tick, 2000);
}

// ═══════════ Toast ═══════════
function toast(msg, type = 'info') {
  const c = document.getElementById('toast-container');
  const t = document.createElement('div');
  t.className = `toast toast-${type}`;
  const icons = { success: '✓', error: '✗', warning: '⚠', info: 'ℹ' };
  t.innerHTML = `<span class="toast-icon">${icons[type] || 'ℹ'}</span><span>${esc(msg)}</span>`;
  c.appendChild(t);
  // Trigger reflow for animation
  void t.offsetWidth;
  t.classList.add('toast-visible');
  setTimeout(() => {
    t.classList.remove('toast-visible');
    t.classList.add('toast-hiding');
    setTimeout(() => t.remove(), 300);
  }, 3500);
}

// ═══════════ Confirm / Prompt ═══════════
// extra: 可选的第三个按钮 { label, cb }（显示在“取消”与主按钮之间）
let confirmExtraCallback = null;
function confirm(msg, cb, { title = '确认操作', action = '确定', danger = true, extra = null } = {}) {
  confirmFocus = document.activeElement;
  document.getElementById('confirm-title').textContent = title;
  document.getElementById('confirm-message').textContent = msg;
  document.getElementById('confirm-btn').textContent = action;
  document.getElementById('confirm-btn').className = danger ? 'btn btn-danger' : 'btn btn-primary';
  const extraBtn = document.getElementById('confirm-extra');
  if (extraBtn) {
    extraBtn.hidden = !extra;
    extraBtn.textContent = extra ? extra.label : '';
  }
  confirmCallback = cb;
  confirmExtraCallback = extra ? extra.cb : null;
  document.getElementById('confirm-modal').classList.add('active');
  document.getElementById('confirm-cancel').focus({ preventScroll: true });
}
function closeConfirm() {
  document.getElementById('confirm-modal').classList.remove('active');
  confirmCallback = null;
  confirmExtraCallback = null;
  const extraBtn = document.getElementById('confirm-extra');
  if (extraBtn) extraBtn.hidden = true;
  confirmFocus?.focus({ preventScroll: true });
  confirmFocus = null;
}
function confirmAction() { const cb = confirmCallback; closeConfirm(); if (cb) cb(); }
function confirmExtraAction() { const cb = confirmExtraCallback; closeConfirm(); if (cb) cb(); }

function promptInput(title, msg, placeholder, cb) {
  document.getElementById('prompt-title').textContent = title;
  document.getElementById('prompt-message').textContent = msg;
  document.getElementById('prompt-input').value = '';
  document.getElementById('prompt-input').placeholder = placeholder;
  promptCallback = cb;
  document.getElementById('prompt-modal').classList.add('active');
  setTimeout(() => document.getElementById('prompt-input').focus(), 200);
}
function closePrompt() { document.getElementById('prompt-modal').classList.remove('active'); promptCallback = null; }
function promptConfirm() {
  const cb = promptCallback, val = document.getElementById('prompt-input').value.trim();
  closePrompt(); if (cb) cb(val);
}

// ═══════════ Helpers ═══════════
function esc(s) { const d = document.createElement('div'); d.textContent = s; return d.innerHTML; }
function jsEscape(s) { return esc(s).replace(/'/g, "\\'"); }
function fmtBytes(b) {
  if (!b || b <= 0) return '-';
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0;
  while (b >= 1024 && i < u.length-1) { b /= 1024; i++; }
  return `${b.toFixed(1)} ${u[i]}`;
}
function fmtRate(bps) {
  if (!bps || bps <= 0) return '-';
  if (bps >= 1000000) return (bps / 1000000).toFixed(1) + ' MB/s';
  if (bps >= 1000) return (bps / 1000).toFixed(1) + ' KB/s';
  return bps.toFixed(0) + ' B/s';
}
function fmtDisk(b) {
  if (!b || b <= 0) return '-';
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0;
  while (b >= 1024 && i < u.length-1) { b /= 1024; i++; }
  return `${b.toFixed(1)} ${u[i]}`;
}
function fmtState(s) { return { running: '运行中', stopped: '已停止', frozen: '已冻结', starting: '启动中', stopping: '停止中', 'backing up': '创建中', restoring: '恢复中', restore_failed: '恢复失败' }[s] || s; }
function stateClass(s) { return { running: 'running', stopped: 'stopped', frozen: 'frozen', 'backing up': 'running', restoring: 'restoring', restore_failed: 'failed' }[s] || 'unknown'; }
function fmtDate(d) { if (!d) return '-'; try { return new Date(d).toLocaleString('zh-CN'); } catch(e) { return d; } }

// ═══════════ Tab Navigation ═══════════

function switchTab(name) {
  closeContainerMenu();
  const active = name === 'create' ? 'containers' : name;
  document.querySelectorAll('.tab-btn').forEach(button => {
    const current = button.dataset.tab === active;
    button.classList.toggle('active', current);
    if (current) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  document.querySelectorAll('.tab-content').forEach(tab => tab.classList.toggle('active', tab.id === `tab-${name}`));
  document.querySelector('.main-content').scrollTop = 0;
  syncMetricsView();
  if (name === 'containers') loadContainers();
  else if (name === 'dashboard') loadDashboard();
  else if (name === 'templates') { showProxmoxTemplates(); showCachedTemplates(); }
  else if (name === 'create') { refreshCreateSelects(); refreshLocalTemplateSelect(); }
  else if (name === 'settings') loadSettings();
  else if (name === 'logs') loadLogs();
}

// ═══════════ DASHBOARD ═══════════
let dashboardGeneration = 0;
async function loadDashboard() {
  const grid = document.getElementById('dashboard-grid');
  const generation = ++dashboardGeneration;
  const cpus = sys('/cpus').catch(() => null);
  const ifaces = sys('/interfaces').catch(() => null);
  const version = appVersion ? Promise.resolve(null) : sys('/version').catch(() => null);
  try {
    const { data: d } = await sys('/stats');
    if (generation !== dashboardGeneration) return;
    const lxcAvailable = Boolean(d.lxc_version);
    const count = (state, n, label) =>
      `<button type="button" class="stat-link" onclick="gotoContainers('${state}')"><b>${Number(n) || 0}</b> ${label}</button>`;
    const volume = d.storage_volume ? `存储空间 ${d.storage_volume}` : '容器存储';
    grid.innerHTML = `
      <section class="overview-card overview-status ${lxcAvailable ? 'is-ready' : ''}">
        <span class="overview-emblem" aria-hidden="true">${iconMarkup(lxcAvailable ? 'check' : 'container')}</span>
        <div class="overview-card-head"><div>
          <h3>${lxcAvailable ? '运行正常' : '运行异常'}</h3>
          <p class="card-caption">${lxcAvailable ? 'LXC 管理服务在线，容器状态读取正常' : '未读取到宿主 LXC 版本，请检查 LXC 是否已安装'}</p>
        </div></div>
        <ul class="overview-stats">
          <li>${iconMarkup('container')}<span>共 ${count('', d.total, '个容器')}；${count('running', d.running, '个运行中')}</span></li>
          <li>${iconMarkup('power')}<span>${count('stopped', d.stopped, '个已停止')}；${count('frozen', d.frozen, '个已冻结')}</span></li>
          <li>${iconMarkup('images')}<span>共 <b>${Number(d.snapshots) || 0}</b> 个快照；<b>${Number(d.backups) || 0}</b> 份备份</span></li>
          ${Number(d.restoring) > 0 ? `<li>${iconMarkup('refresh')}<span>恢复中 <b>${Number(d.restoring)}</b> 个</span></li>` : ''}
        </ul>
      </section>
      <section class="overview-card overview-service">
        <div class="overview-card-head"><div>
          <h3>LXC 服务</h3>
          <p class="card-caption">宿主机 LXC 运行环境、存储与版本</p>
        </div></div>
        <dl class="service-rows">
          <div class="service-row"><dt>存储位置</dt><dd title="${escAttr(esc(d.lxc_path || ''))}">${iconMarkup('images')}<strong>${esc(volume)}</strong><span>${esc(d.lxc_path || '—')}</span>
            <button type="button" class="icon-btn" title="修改存储设置" aria-label="修改存储设置" onclick="switchTab('settings')">${iconMarkup('edit')}</button></dd></div>
          <div class="service-row"><dt>LXC 版本</dt><dd>
            <strong>${esc(d.lxc_version || '—')}</strong>
            <span id="lxc-update-area" class="text-muted"></span>
            <button type="button" class="btn btn-sm btn-secondary" id="lxc-check-btn" onclick="checkLxcUpdate(true)">检查更新</button>
          </dd></div>
          <div class="service-row"><dt>应用版本</dt><dd id="overview-app-version">${appVersion ? esc('v' + appVersion) : '—'}</dd></div>
          <div class="service-row"><dt>CPU</dt><dd id="overview-cpus">—</dd></div>
          <div class="service-row"><dt>网络接口</dt><dd id="overview-interfaces" class="iface-list">—</dd></div>
        </dl>
      </section>`;
    document.getElementById('header-stats').textContent = `${d.running} / ${d.total} 运行`;
    // 已查过版本（或升级进行中）时，仪表盘重绘后把上次结果放回去；不在这里自动 apt 查询
    if (lxcVersionInfo) renderLxcUpdateArea(lxcVersionInfo);
    cpus.then(r => {
      if (r?.data && generation === dashboardGeneration) document.getElementById('overview-cpus').textContent = `${r.data.cores} 核 · ${r.data.count} 线程`;
    });
    ifaces.then(r => {
      if (r?.data && generation === dashboardGeneration) document.getElementById('overview-interfaces').innerHTML = renderIfaceSummary(r.data);
    });
    version.then(r => {
      // 版本号唯一来源：manifest → build.sh 写 app/.version → 后端 /api/version；前端不写死兜底值
      const ver = r && (r.data || r.version);
      if (!ver) return;
      appVersion = String(ver);
      const el = document.getElementById('overview-app-version');
      if (el && generation === dashboardGeneration) el.textContent = 'v' + appVersion;
    });
  } catch (e) {
    if (generation !== dashboardGeneration) return;
    grid.innerHTML = `<div class="empty-state"><h3>无法读取 LXC 状态</h3><p>${esc(e.message)}</p></div>`;
  }
}

function iconMarkup(name) {
  return `<svg class="ui-icon" aria-hidden="true"><use href="#i-${name}"/></svg>`;
}

// ═══════════ 宿主 LXC 软件包：检查更新 / 升级 ═══════════
function renderLxcUpdateArea(d) {
  const area = document.getElementById('lxc-update-area');
  if (!area) return;
  const pkgTip = (d.packages || [])
    .map(p => `${p.name}: ${p.installed || '未安装'}${p.upgradable ? ' → ' + p.candidate : ''}`).join('\n');
  if (d.upgrade_running) {
    area.innerHTML = `<span class="badge">升级进行中</span>
      <button type="button" class="btn btn-sm btn-secondary" onclick="openLxcUpgradeModal()">查看进度</button>`;
  } else if (d.upgradable) {
    area.innerHTML = `<span title="${escAttr(esc(pkgTip))}">可更新到 <b>${esc(d.candidate || '新版本')}</b></span>
      <button type="button" class="btn btn-sm btn-warning" onclick="upgradeLxc()">更新 LXC</button>`;
  } else {
    area.innerHTML = `<span title="${escAttr(esc(pkgTip))}">已是最新${d.installed ? '（' + esc(d.installed) + '）' : ''}</span>`;
  }
}

async function checkLxcUpdate(refresh) {
  const btn = document.getElementById('lxc-check-btn');
  if (btn) { btn.disabled = true; btn.textContent = refresh ? '检查中…' : '读取中…'; }
  try {
    const r = await sys('/system/lxc-version' + (refresh ? '?refresh=1' : ''));
    lxcVersionInfo = r.data || {};
    if (lxcVersionInfo.refresh_error) toast('apt-get update 失败，结果可能不是最新: ' + lxcVersionInfo.refresh_error, 'warning');
    renderLxcUpdateArea(lxcVersionInfo);
  } catch (e) {
    toast('检查 LXC 更新失败: ' + e.message, 'error');
  } finally {
    const current = document.getElementById('lxc-check-btn');
    if (current) { current.disabled = false; current.textContent = '检查更新'; }
  }
}

function upgradeLxc() {
  const d = lxcVersionInfo || {};
  const n = d.running_containers || 0;
  const runTip = n > 0
    ? `当前有 ${n} 个容器正在运行，建议先停止它们再升级（升级 liblxc / lxcfs 期间运行中的容器可能受影响，lxc-attach 等新操作会使用新库）。`
    : '当前没有运行中的容器。';
  confirm(`将通过 apt 升级宿主机的 LXC 软件包（lxc、lxc-templates、lxcfs、liblxc1 等）到 ${d.candidate || '仓库最新版'}，完成后会按新版 lxc-download 重新生成镜像源专用模板。${runTip} 若这些包是安装本应用时自动装上的，升级后卸载时将无法再自动清理 LXC 环境。确定继续？`, async () => {
    try {
      await sys('/system/lxc-upgrade', 'POST');
      toast('LXC 升级已开始', 'info');
    } catch (e) {
      // 409：已有任务在跑，直接打开进度看
      toast(e.message, 'warning');
    }
    openLxcUpgradeModal();
  }, { title: '升级宿主 LXC', action: '开始升级' });
}

function openLxcUpgradeModal() {
  let m = document.getElementById('lxc-upgrade-modal');
  if (!m) {
    m = document.createElement('div');
    m.id = 'lxc-upgrade-modal';
    m.className = 'modal';
    m.setAttribute('onclick', 'if(event.target===this)closeLxcUpgradeModal()');
    m.innerHTML = `
      <div class="modal-content modal-lg" role="dialog" aria-modal="true" aria-labelledby="lxc-upgrade-title">
        <div class="modal-header">
          <h3 id="lxc-upgrade-title">升级 LXC 软件包</h3>
          <button type="button" class="modal-close" aria-label="关闭" onclick="closeLxcUpgradeModal()">×</button>
        </div>
        <div class="modal-body">
          <p id="lxc-upgrade-status" class="text-muted" style="margin:0 0 10px">正在获取进度…</p>
          <pre id="lxc-upgrade-log" class="log-pre" style="height:50vh;border-radius:8px"></pre>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn btn-secondary" onclick="closeLxcUpgradeModal()">关闭（后台继续）</button>
        </div>
      </div>`;
    document.body.appendChild(m);
  }
  document.getElementById('lxc-upgrade-log').textContent = '';
  m.classList.add('active');
  if (lxcUpgradeTimer) clearTimeout(lxcUpgradeTimer);
  pollLxcUpgrade();
}

function closeLxcUpgradeModal() {
  if (lxcUpgradeTimer) { clearTimeout(lxcUpgradeTimer); lxcUpgradeTimer = null; }
  const m = document.getElementById('lxc-upgrade-modal');
  if (m) m.classList.remove('active');
}

async function pollLxcUpgrade() {
  lxcUpgradeTimer = null;
  const m = document.getElementById('lxc-upgrade-modal');
  if (!m || !m.classList.contains('active')) return;
  let t = null;
  try {
    const r = await sys('/system/lxc-upgrade/progress');
    t = r.data || {};
  } catch (e) {
    document.getElementById('lxc-upgrade-status').textContent = '读取进度失败: ' + e.message + '（稍后重试）';
  }
  if (t) {
    const pre = document.getElementById('lxc-upgrade-log');
    const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 30;
    pre.textContent = (t.log || []).join('\n');   // textContent，无需转义
    if (atBottom) pre.scrollTop = pre.scrollHeight;
    const st = document.getElementById('lxc-upgrade-status');
    st.textContent = t.msg || t.status || '';
    if (t.status === 'done' || t.status === 'error' || t.status === 'idle') {
      if (t.status === 'done') toast('LXC 升级完成', 'success');
      else if (t.status === 'error') toast(t.msg || 'LXC 升级失败', 'error');
      // 完成后刷新仪表盘与版本信息（不再 apt-get update）
      if (t.status !== 'idle') {
        await loadDashboard();
        checkLxcUpdate(false);
      }
      return;
    }
  }
  if (m.classList.contains('active')) lxcUpgradeTimer = setTimeout(pollLxcUpgrade, 1500);
}

/**
 * 从容器数组更新 header 统计（运行数/总数）
 */
function updateHeaderStats(cons) {
  cons = cons.filter(c => !c.placeholder);   // 占位条目（从备份新建中/失败）不计入容器数
  const running = cons.filter(c => c.state === 'running').length;
  document.getElementById('header-stats').textContent = `${running}/${cons.length} 运行`;
}

// ═══════════ CONTAINER LIST ═══════════
let containerRequest = null, containerListLoaded = false;

async function loadContainers(silent = false) {
  if (silent && containerRequest) return;
  containerRequest?.abort();
  const request = new AbortController();
  containerRequest = request;
  const button = document.getElementById('refresh-containers-btn');
  const loading = document.getElementById('loading-containers');
  button.disabled = true;
  if (!containerListLoaded && !silent) {
    loading.style.display = '';
    document.getElementById('empty-containers').hidden = true;
  }
  try {
    const r = await api('GET', `${API}/list`, undefined, request.signal);
    if (request !== containerRequest) return;
    const data = r.data || [];
    const changed = !containerListLoaded || containers.length !== data.length || data.some((c, i) => {
      const old = containers[i];
      return old.name !== c.name || old.state !== c.state || old.webui_url !== c.webui_url ||
        old.backend_type !== c.backend_type || String(old.ipv4) !== String(c.ipv4) || String(old.ipv6) !== String(c.ipv6) ||
        taskKey(old) !== taskKey(c);
    });
    containers = data;
    containerListLoaded = true;
    // 恢复中 / 占位条目不可勾选（批量启动/停止/删除）
    const names = new Set(data.filter(c => !containerLocked(c)).map(c => c.name));
    for (const name of selected) if (!names.has(name)) selected.delete(name);
    if (changed) renderContainers();
    else updateContainerCards();
    if (detailOpen) {
      const current = data.find(c => c.name === currentContainer);
      if (current && taskKey(current) !== taskKey(detailContainer)) {
        const wasBusy = containerBusy(detailContainer);
        updateDetailSummary(current);
        if (wasBusy && !containerBusy(current)) showDetailTab(activeDetailTab);   // 恢复结束，解除各 Tab 的锁定
      }
    }
    syncTaskRefresh();
    const count = document.getElementById('container-count-badge');
    count.textContent = data.length;
    count.hidden = data.length === 0;
    updateHeaderStats(data);
    syncMetricsContainers();
    return true;
  } catch (e) {
    if (request === containerRequest && !silent && e.name !== 'AbortError') {
      toast('加载容器列表失败: ' + e.message, 'error');
    }
  } finally {
    if (request === containerRequest) {
      containerRequest = null;
      button.disabled = false;
      loading.style.display = 'none';
    }
  }
}

async function refreshContainerPage() {
  if (await loadContainers()) toast('容器列表已刷新', 'success');
}

// ═══════════ Live performance ═══════════

const METRICS_INTERVAL = 1000;
const METRICS_WINDOW = 300000;                       // 5 分钟
const METRICS_MAX_POINTS = METRICS_WINDOW / METRICS_INTERVAL + 1;
const METRIC_CHARTS = [
  { title: 'CPU 使用率', format: n => n.toFixed(1) + '%', max: 100, lines: [['cpu', '当前']] },
  { title: '内存用量', format: fmtBytes, min: 1024**2, lines: [['memory', '当前']] },
  { title: '网络实时状态', format: fmtRate, min: 1024, wide: true, lines: [['tx', '↑ 上传'], ['rx', '↓ 下载']] },
  { title: '存储读写', format: fmtRate, min: 1024, wide: true, lines: [['read', '读取'], ['write', '写入']] }
];
// 按容器分缓冲：name → { samples, previous, state, updated }。
// 只有「关闭监控」（且详情页没在看监控）或页面卸载才清空；切容器 / 切页面只切换渲染哪一份。
const metricsBuffers = new Map();
let metricsStates = new Map();                        // 最近一次批量采样里全部容器的状态
let metricsTimer = null, metricsRequest = null, metricsError = false;

function metricsEnabled() {
  return !document.getElementById('container-metrics').hidden;
}

function detailMetricsPanel() {
  return detailOpen ? document.getElementById('detail-metrics') : null;
}

// 采样循环是否需要运行：仪表盘开了监控，或详情页正停在「信息监控」
function metricsWanted() {
  return metricsEnabled() || Boolean(detailMetricsPanel());
}

// 当前可见、需要重绘的面板（后台标签页 / 终端打开时不画，但照常采样）
function activeMetricsPanel() {
  if (document.hidden || document.getElementById('terminal-modal').classList.contains('active')) return null;
  if (detailOpen) return detailMetricsPanel();
  const panel = document.getElementById('container-metrics');
  return metricsEnabled() && document.getElementById('tab-dashboard').classList.contains('active') ? panel : null;
}

function toggleContainerMetrics() {
  const panel = document.getElementById('container-metrics');
  const button = document.getElementById('metrics-toggle');
  panel.hidden = !panel.hidden;
  button.setAttribute('aria-expanded', String(!panel.hidden));
  button.querySelector('span').textContent = panel.hidden ? '开启监控' : '关闭监控';
  if (panel.hidden) clearMetricsData();
  syncMetricsView();
  if (!panel.hidden && !containerListLoaded) loadContainers(true);
}

function metricsContainerNames() {
  const names = containerListLoaded ? containers.filter(c => !c.placeholder).map(c => c.name) : [];
  for (const name of metricsStates.keys()) if (!names.includes(name)) names.push(name);
  return names;
}

function syncMetricsContainers() {
  // 列表里已消失、最近一次采样也没有的容器 = 已删除，丢掉它的缓冲
  if (containerListLoaded) {
    const listed = new Set(containers.map(c => c.name));
    for (const name of metricsBuffers.keys()) if (!listed.has(name) && !metricsStates.has(name)) metricsBuffers.delete(name);
  }
  const select = document.getElementById('metrics-container');
  const previous = select.value;
  const names = metricsContainerNames();
  if (names.length !== select.options.length || names.some((name, i) => name !== select.options[i].value)) {
    select.replaceChildren(...names.map(name => new Option(name, name)));
    const running = name => (containers.find(c => c.name === name)?.state || metricsStates.get(name)) === 'running';
    select.value = names.includes(previous) ? previous : (names.find(running) || names[0] || '');
  }
  if (select.value !== previous) renderActiveMetrics();
}

function clearMetricsData() {
  metricsBuffers.clear();
  metricsStates = new Map();
  metricsError = false;
}

function stopMetricsLoop() {
  clearTimeout(metricsTimer);
  metricsTimer = null;
  metricsRequest?.abort();
  metricsRequest = null;
}

// 统一入口：按需启动/停止唯一的采样循环，并重绘当前可见面板。
// 循环只有两种“在跑”的状态：有一个请求在途（metricsRequest），或已排好下一次（metricsTimer），二者互斥。
function syncMetricsView() {
  if (!metricsWanted()) {
    stopMetricsLoop();
    // 监控已关，仅为详情页临时采的数据也随之丢弃
    clearMetricsData();
  } else if (!metricsTimer && !metricsRequest) {
    sampleAllMetrics();
  }
  renderActiveMetrics();
}

function ingestMetrics(data) {
  const time = Date.now();
  const states = new Map(Object.entries(data.states || {}));
  const samples = data.containers || {};
  for (const name of metricsBuffers.keys()) if (!states.has(name)) metricsBuffers.delete(name);   // 已删除
  for (const [name, state] of states) {
    const sample = samples[name];
    let buffer = metricsBuffers.get(name);
    if (!sample) {
      // 停止的容器：保留历史，不再出点；下次启动 pid 变化，速率会从第二个点重新算
      if (buffer) { buffer.state = state; buffer.previous = null; }
      continue;
    }
    if (!buffer) metricsBuffers.set(name, buffer = { samples: [], previous: null, state, updated: 0 });
    const previous = buffer.previous;
    const elapsed = sample.sampled_at - previous?.sampled_at;
    const rate = key => {
      if (!sample.pid || previous?.pid !== sample.pid || elapsed <= 0 || elapsed > 3 ||
          !Number.isFinite(sample[key]) || !Number.isFinite(previous?.[key]) || sample[key] < previous[key]) return null;
      return (sample[key] - previous[key]) / elapsed;
    };
    const cpu = rate('cpu_usec');
    buffer.samples.push({ time, cpu: cpu === null ? null : Math.min(100, cpu / (sample.cpu_cores || 1) / 10000),
      memory: sample.memory, rx: rate('rx'), tx: rate('tx'), read: rate('read'), write: rate('write') });
    const start = buffer.samples.findIndex(point => point.time >= time - METRICS_WINDOW);
    if (start > 0) buffer.samples.splice(0, start);
    if (buffer.samples.length > METRICS_MAX_POINTS) buffer.samples.splice(0, buffer.samples.length - METRICS_MAX_POINTS);
    buffer.previous = sample;
    buffer.state = sample.state;
    buffer.updated = time;
  }
  metricsStates = states;
}

async function sampleAllMetrics() {
  metricsTimer = null;
  if (!metricsWanted()) return;
  const request = new AbortController();
  const started = performance.now();
  metricsRequest = request;
  try {
    const { data } = await api('GET', `${API}/metrics`, undefined, request.signal);
    if (request !== metricsRequest) return;
    ingestMetrics(data || {});
    metricsError = false;
    syncMetricsContainers();
  } catch (e) {
    if (request !== metricsRequest || e.name === 'AbortError') return;
    metricsError = true;
    for (const buffer of metricsBuffers.values()) buffer.previous = null;
  } finally {
    if (request === metricsRequest) {
      metricsRequest = null;
      // 关闭监控时 stopMetricsLoop 已把 metricsRequest 置空，走不到这里，不会再排下一次
      if (metricsWanted()) metricsTimer = setTimeout(sampleAllMetrics, Math.max(0, METRICS_INTERVAL - (performance.now() - started)));
      renderActiveMetrics();
    }
  }
}

function renderActiveMetrics() {
  const panel = activeMetricsPanel();
  if (!panel) return;
  const name = panel.id === 'detail-metrics' ? currentContainer : document.getElementById('metrics-container').value;
  const buffer = name ? metricsBuffers.get(name) : null;
  const state = buffer?.state || metricsStates.get(name) || (panel.id === 'detail-metrics' ? detailContainer?.state : '');
  const status = panel.querySelector('.metrics-status');
  if (!name) status.textContent = containerListLoaded || metricsStates.size ? '暂无可监控的容器' : '正在读取容器…';
  else if (metricsError) status.textContent = '采样失败，正在重试';
  else if (state && !['running', 'frozen'].includes(state)) status.textContent = '容器未运行，等待启动';
  else if (buffer?.updated) status.textContent = `实时 · ${new Date(buffer.updated).toLocaleTimeString('zh-CN', { hour12: false })} 更新`;
  else status.textContent = '正在采样…';
  if (panel.id === 'detail-metrics' && state && detailContainer && detailContainer.state !== state) {
    updateDetailSummary({ ...detailContainer, state });
  }
  renderMetricCharts(panel, buffer?.samples || []);
}

function renderMetricCharts(panel, samples) {
  const latest = samples.at(-1);
  const end = latest?.time ?? Date.now();
  // 横轴按 30 秒取整：30、60 … 300 秒前
  const range = Math.min(METRICS_WINDOW, Math.max(30000, Math.ceil((end - (samples[0]?.time ?? end)) / 30000) * 30000));
  const formatValue = (value, format) => {
    if (!Number.isFinite(value)) return '—';
    if (value === 0 && format === fmtRate) return '0 B/s';
    if (value === 0 && format === fmtBytes) return '0 B';
    return format(value);
  };
  panel.querySelector('.metrics-grid').innerHTML = METRIC_CHARTS.map(chart => {
    const max = chart.max || Math.max(chart.min, ...samples.flatMap(p => chart.lines.map(([key]) => p[key] || 0)));
    const legends = chart.lines.map(([key, label], i) =>
      `<span class="metric-tone-${i}"><i></i>${label} <strong>${formatValue(latest?.[key], chart.format)}</strong></span>`).join('');
    const traces = chart.lines.map(([key], i) => {
      const segments = [];
      let points = [], previousTime = null;
      for (const sample of samples) {
        if (!Number.isFinite(sample[key]) || (previousTime !== null && sample.time - previousTime > 3000)) {
          if (points.length) segments.push(points);
          points = [];
        }
        if (Number.isFinite(sample[key])) {
          const x = 318 - ((end - sample.time) / range) * 316;
          const y = 72 - (sample[key] / max) * 68;
          points.push([x.toFixed(1), y.toFixed(1)]);
        }
        previousTime = sample.time;
      }
      if (points.length) segments.push(points);
      return segments.map(path => {
        const first = path[0], last = path.at(-1);
        if (path.length === 1) return `<circle cx="${first[0]}" cy="${first[1]}" r="1.35" class="metric-tone-${i} metric-fill"/>`;
        const coords = path.map(p => p.join(',')).join(' ');
        return `<polygon points="${first[0]},72 ${coords} ${last[0]},72" class="metric-tone-${i} metric-area"/>
          <polyline points="${coords}" class="metric-tone-${i} metric-line"/>`;
      }).join('');
    }).join('');
    return `<div class="metric-card ${chart.wide ? 'metric-wide' : ''}">
      <div class="metric-head"><h4>${chart.title}</h4><div class="metric-legend">${legends}</div></div>
      <div class="metric-plot"><span class="metric-y"><span>${chart.format(max)}</span><span>${chart.format(max / 2)}</span><span>0</span></span>
        <svg viewBox="0 0 320 77" preserveAspectRatio="none" aria-hidden="true">
          <path d="M2 4H318 M2 38H318 M2 72H318 M2 4V72" class="metric-guide"/>${traces}
        </svg>
      </div>
      <div class="metric-axis"><span>${range / 1000} 秒前</span><span>现在</span></div>
    </div>`;
  }).join('');
}

// 后台标签页继续采样（浏览器会节流定时器，图上出现断口由 >3s 断段逻辑处理）；回到前台时立即重绘
document.addEventListener('visibilitychange', syncMetricsView);
window.addEventListener('pagehide', () => { stopMetricsLoop(); clearMetricsData(); });
window.addEventListener('pageshow', e => { if (e.persisted) syncMetricsView(); });   // 从 bfcache 恢复

function updateContainerCards() {
  const byName = new Map(containers.map(c => [c.name, c]));
  document.querySelectorAll('.container-card').forEach(card => {
    const c = byName.get(card.dataset.name);
    if (!c) return;
    for (const [key, value] of Object.entries(containerLabels(c))) {
      const cell = card.querySelector(`[data-value="${key}"]`);
      if (cell && cell.textContent !== value) cell.textContent = value;
    }
  });
}

function escAttr(s) { return s.replace(/"/g, '&quot;'); }

// ═══════════ 恢复 / 从备份创建任务（/list 返回的 task 字段）═══════════
function containerBusy(c) { return c?.task?.status === 'running'; }
function containerLocked(c) { return Boolean(c?.placeholder) || containerBusy(c); }
function taskKey(c) { const t = c?.task; return t ? `${t.mode}|${t.status}|${t.pct}|${t.msg}` : ''; }
function taskLabel(t) {
  const create = t.mode === 'create';
  if (t.status === 'error') {
    const label = create ? '创建失败' : '恢复失败';
    // 后端消息可能自带“恢复失败: ”前缀，避免重复显示
    const msg = String(t.msg || '未知错误').replace(/^(恢复|创建)失败[:：]\s*/, '');
    return `${label}：${msg}`;
  }
  const pct = Number(t.pct);
  const progress = Number.isFinite(pct) && pct >= 0 ? ` ${Math.min(100, Math.round(pct))}%` : '';
  return create ? `正在从备份创建…${progress}` : `恢复中${progress || '…'}`;
}
function taskBadge(c) {
  const t = c?.task;
  if (!t) return '';
  const cls = t.status === 'error' ? 'task-error' : `task-running${Number(t.pct) >= 0 ? '' : ' is-indeterminate'}`;
  return `<span class="row-state ${cls}" title="${escAttr(esc(t.msg || ''))}">${esc(taskLabel(t))}</span>`;
}
async function clearContainerTask(name) {
  try {
    await lxc(`/${encodeURIComponent(name)}/task`, 'DELETE');
  } catch (e) { toast('清除失败: ' + e.message, 'error'); }
  loadContainers();
}
function filterContainers() { renderContainers(); }
function setFilter(state) {
  filterState = state;
  document.querySelectorAll('.filter-tab').forEach(button => {
    const current = button.dataset.filter === state;
    button.classList.toggle('active', current);
    button.setAttribute('aria-pressed', String(current));
  });
  renderContainers();
}
function gotoContainers(state) { setFilter(state); switchTab('containers'); }

function containerLabels(c) {
  return {
    cpu: Number(c.cpu_usage || 0).toFixed(1) + '%',
    memory: fmtBytes(c.memory_used),
    disk: fmtDisk(c.disk_used),
    tx: c.network_tx_rate > 0 ? fmtRate(c.network_tx_rate) : '0 B/s',
    rx: c.network_rx_rate > 0 ? fmtRate(c.network_rx_rate) : '0 B/s'
  };
}

// "Debian GNU/Linux 13 (trixie)" → "Debian 13"；仅用于列表展示
function shortOsName(os, release) {
  let s = String(os || '').replace(/GNU\/Linux/i, '').replace(/\s*\(.*?\)\s*/g, ' ').replace(/\s+LTS\b/i, ' LTS').replace(/\s+/g, ' ').trim();
  if (!s) return '—';
  if (release && !s.includes(release)) s += ' ' + release;
  return s;
}

function containerGlyph(state) {
  return `<span class="container-glyph ${stateClass(state)}">${iconMarkup('container')}<i aria-hidden="true"></i></span>`;
}

function containerActions(c) {
  const key = jsEscape(c.name);
  const ack = c.task?.status === 'error'
    ? `<button type="button" class="btn btn-sm btn-secondary" title="清除失败提示" onclick="clearContainerTask('${key}')">知道了</button>` : '';
  if (c.placeholder) return ack;   // 占位条目（容器还不存在）：没有电源/更多操作
  const busy = containerBusy(c);
  const running = c.state === 'running';
  const power = running ? ['stop', '停止', 'power'] : c.state === 'frozen' ? ['unfreeze', '解冻', 'play'] : ['start', '启动', 'power'];
  let link = '';
  if (c.webui_url) {
    try {
      const url = new URL(c.webui_url);
      if (['http:', 'https:'].includes(url.protocol)) {
        link = `<a href="${escAttr(esc(url.href))}" target="_blank" rel="noopener noreferrer" class="icon-btn" title="打开 Web 界面" aria-label="打开 Web 界面">${iconMarkup('link')}</a>`;
      }
    } catch (_) {}
  }
  return `${ack}${link}
    <button type="button" class="icon-btn container-power is-${stateClass(c.state)}" title="${busy ? '恢复进行中' : power[1]}" aria-label="${power[1]} ${esc(c.name)}" ${busy ? 'disabled' : ''} onclick="act('${key}','${power[0]}')">${iconMarkup(power[2])}</button>
    <button type="button" class="icon-btn container-more" aria-expanded="false" title="更多操作" aria-label="${esc(c.name)} 的更多操作" onclick="openContainerMenu(this,'${key}')">${iconMarkup('more')}</button>`;
}

let menuTrigger = null;
function closeContainerMenu(restoreFocus = false) {
  const menu = document.getElementById('container-actions-menu');
  if (!menu || !menuTrigger) return;
  menu.hidden = true;
  menuTrigger.setAttribute('aria-expanded', 'false');
  if (restoreFocus) menuTrigger.focus();
  menuTrigger = null;
}

function openContainerMenu(trigger, name) {
  const wasOpen = trigger === menuTrigger;
  closeContainerMenu();
  if (wasOpen) return;
  const container = containers.find(c => c.name === name) ||
    (detailOpen && name === currentContainer ? detailContainer : null);
  if (!container || container.placeholder) return;
  const menu = document.getElementById('container-actions-menu');
  const busy = containerBusy(container);
  const actions = busy ? [['overview', 'container', '查看详情']] : [
    ['overview', 'container', '查看详情'], ['monitor', 'monitor', '信息监控'],
    ['snapshots', 'images', '快照'], ['backups', 'log', '备份'],
  ];
  if (!busy && container.state === 'running') actions.push(['restart', 'refresh', '重启'], ['freeze', 'pause', '冻结'], ['stop', 'stop', '停止'], ['terminal', 'terminal', '终端']);
  if (!busy && container.state !== 'running') actions.push(['delete', 'trash', '删除']);
  menu.innerHTML = actions.map(([action, icon, label]) =>
    `<button type="button" data-action="${action}" class="${action === 'delete' ? 'menu-danger' : ''}">${iconMarkup(icon)}${label}</button>`).join('');
  menu.onclick = e => {
    const action = e.target.closest('button')?.dataset.action;
    if (!action) return;
    closeContainerMenu(true);
    if (action === 'terminal') openTerminal(name);
    else if (action === 'delete') delContainer(name);
    else if (['restart', 'freeze', 'stop'].includes(action)) act(name, action);
    else if (detailOpen && currentContainer === name) showDetailTab(action === 'overview' ? 'info' : action);
    else openDetail(name, action === 'overview' ? 'info' : action);
  };
  menuTrigger = trigger;
  trigger.setAttribute('aria-expanded', 'true');
  const box = trigger.getBoundingClientRect();
  menu.hidden = false;
  menu.style.left = `${Math.max(8, Math.min(box.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 8))}px`;
  const below = box.bottom + 6;
  menu.style.top = `${below + menu.offsetHeight > window.innerHeight - 8 ? Math.max(8, box.top - 6 - menu.offsetHeight) : below}px`;
  menu.querySelector('button')?.focus({ preventScroll: true });
}

document.addEventListener('pointerdown', e => {
  if (menuTrigger && !menuTrigger.contains(e.target) && !document.getElementById('container-actions-menu').contains(e.target)) closeContainerMenu();
});
document.addEventListener('scroll', () => closeContainerMenu(), true);
window.addEventListener('resize', () => closeContainerMenu());

function renderContainers() {
  closeContainerMenu();
  const grid = document.getElementById('container-grid');
  const empty = document.getElementById('empty-containers');
  const q = (document.getElementById('search-containers').value || '').trim().toLowerCase();
  const filtered = containers.filter(c => (!filterState || c.state === filterState) && c.name.toLowerCase().includes(q));
  empty.hidden = Boolean(filtered.length) || !containerListLoaded;
  if (!filtered.length && containerListLoaded) {
    empty.querySelector('h3').textContent = containers.length ? '没有匹配的容器' : '暂无容器';
    empty.querySelector('p').textContent = containers.length ? '试试其他关键词或筛选条件。' : '点击「添加容器」来创建第一个 LXC 容器。';
  }
  document.getElementById('container-count').textContent = filtered.length === containers.length ?
    `共 ${containers.length} 个容器` : `显示 ${filtered.length} / ${containers.length} 个容器`;
  grid.innerHTML = filtered.map(c => {
    const labels = containerLabels(c);
    const key = jsEscape(c.name);
    const ip = (c.ipv4 || []).find(ip => ip !== '127.0.0.1') || (c.ipv6 || [])[0] || '';
    const locked = containerLocked(c);
    if (c.placeholder) {
      // 容器还不存在（从备份新建中 / 失败）：只展示任务状态，不能进入详情
      return `<article class="container-card is-placeholder" data-name="${escAttr(esc(c.name))}">
      <label class="row-check"><input type="checkbox" aria-label="选择 ${esc(c.name)}" disabled></label>
      <div class="container-entry" aria-disabled="true">
        ${containerGlyph(c.state)}
        <span class="row-content">
          <span class="row-primary"><strong>${esc(c.name)}</strong>${taskBadge(c)}</span>
          <span class="row-metrics">${c.task?.status === 'error' ? `<span class="task-error-msg">${esc(c.task.msg || '')}</span>` : '<span>容器文件尚未就位，完成后自动出现在列表中</span>'}</span>
        </span>
      </div>
      <div class="row-actions">${containerActions(c)}</div>
    </article>`;
    }
    return `<article class="container-card ${selected.has(c.name) ? 'selected' : ''}" data-name="${escAttr(esc(c.name))}">
      <label class="row-check"><input type="checkbox" aria-label="选择 ${esc(c.name)}" ${selected.has(c.name) ? 'checked' : ''} ${locked ? 'disabled' : ''} onchange="toggleSel('${key}')"></label>
      <button type="button" class="container-entry" onclick="openDetail('${key}')">
        ${containerGlyph(c.state)}
        <span class="row-content">
          <span class="row-primary"><strong>${esc(c.name)}</strong><span class="row-state ${stateClass(c.state)}">${esc(fmtState(c.state))}</span>${taskBadge(c)}</span>
          <span class="row-metrics">
            <span>系统: <b>${esc(shortOsName(c.os, c.release))}</b></span>
            ${ip ? `<span class="row-address">IP: <b>${esc(ip)}</b></span>` : ''}
            <span>内存: <b data-value="memory">${labels.memory}</b></span><span>CPU: <b data-value="cpu">${labels.cpu}</b></span>
            <span>磁盘: <b data-value="disk">${labels.disk}</b></span>
            ${c.state === 'running' ? `<span><b class="rate-up">↑</b> <b data-value="tx">${labels.tx}</b></span><span><b class="rate-down">↓</b> <b data-value="rx">${labels.rx}</b></span>` : ''}
          </span>
        </span>
      </button>
      <div class="row-actions">${containerActions(c)}</div>
    </article>`;
  }).join('');
  updateBatchUI();
}

// ═══════════ Selection & Batch ═══════════
function toggleSel(name) {
  if (containerLocked(containers.find(c => c.name === name))) return;
  if (selected.has(name)) selected.delete(name); else selected.add(name);
  renderContainers();
}
function updateBatchUI() {
  const n = selected.size;
  document.getElementById('batch-info').style.display = n ? 'inline' : 'none';
  document.getElementById('batch-info').textContent = `已选 ${n} 个`;
  ['btn-batch-start','btn-batch-stop','btn-batch-delete'].forEach(id =>
    document.getElementById(id).style.display = n ? 'inline-flex' : 'none');
}
async function batchStart() {
  for (const n of [...selected]) await act(n, 'start', true);
  selected.clear(); loadContainers();
}
async function batchStop() {
  for (const n of [...selected]) await act(n, 'stop', true);
  selected.clear(); loadContainers();
}
async function batchDelete() {
  const names = [...selected];
  confirm(`将删除选中的 ${names.length} 个容器及其容器文件。此操作无法撤销。`, async () => {
    for (const n of names) await delContainer(n, true);
    selected.clear(); loadContainers();
  }, { title: '删除容器', action: '删除' });
}

async function act(name, action, silent = false) {
  if (containerLocked(containers.find(c => c.name === name))) {
    if (!silent) toast(`${name} 正在从备份恢复，请等待完成`, 'warning');
    return;
  }
  try {
    await lxc(`/${encodeURIComponent(name)}/${action}`, 'POST');
    if (!silent) toast(`${action} ${name} 成功`, 'success');
    if (silent) return;
    const refreshed = await loadContainers();
    if (refreshed && detailOpen && name === currentContainer) {
      const c = containers.find(row => row.name === name);
      if (c) updateDetailSummary(c);
      if (activeDetailTab === 'info') showDetailTab('info');
    }
  } catch(e) { if (!silent) toast(`${action} 失败: ${e.message}`, 'error'); }
}
async function delContainer(name, silent = false) {
  if (containerLocked(containers.find(c => c.name === name))) {
    if (!silent) toast(`${name} 正在从备份恢复，请等待完成`, 'warning');
    return;
  }
  if (!silent) {
    confirm(`将删除容器「${name}」及其容器文件。此操作无法撤销。`, async () => {
      try {
        await lxc(`/${encodeURIComponent(name)}?force=true`, 'DELETE');
        toast(`${name} 已删除`, 'success');
        closeModal(); loadContainers();
      } catch(e) { toast(`删除失败: ${e.message}`, 'error'); }
    }, { title: '删除容器', action: '删除' });
    return;
  }
  try { await lxc(`/${encodeURIComponent(name)}?force=true`, 'DELETE'); }
  catch(e) {}
}

// ═══════════ MIGRATE MODAL ═══════════
let migrateCallback = null;

async function openMigrateModal(name) {
  // 获取 btrfs 存储卷列表用于填充下拉
  let pools = [];
  try {
    const r = await sys('/zfs/pools');
    pools = r.data || [];
  } catch(e) { pools = []; }

  const selPool = pools.map(p =>
    `<option value="${esc(p.name)}" data-mp="${esc(p.mountpoint || '/')}">${esc(p.mountpoint || '/')} (${esc(p.name)})</option>`
  ).join('');

  const msgDiv = document.getElementById('confirm-message');
  msgDiv.innerHTML =
    `<div style="margin-bottom:12px">迁移容器 <strong>${esc(name)}</strong> 到新存储位置</div>
    <div style="margin-bottom:8px">
      <label style="display:block;margin-bottom:4px;font-size:13px">目标存储卷</label>
      <select id="migrate-pool" style="width:100%;padding:6px;border:1px solid #ccc;border-radius:4px" onchange="onMigratePoolChange()">
        <option value="">— 不迁移（仅目录）—</option>
        ${selPool}
      </select>
    </div>
    <div>
      <label style="display:block;margin-bottom:4px;font-size:13px">目标路径</label>
      <input id="migrate-path" type="text" placeholder="/vol2/lxc" style="width:100%;padding:6px;border:1px solid #ccc;border-radius:4px;box-sizing:border-box">
    </div>`;

  document.getElementById('confirm-btn').textContent = '确认迁移';
  document.getElementById('confirm-btn').className = 'btn btn-warning';

  migrateCallback = async () => {
    const pool = document.getElementById('migrate-pool').value;
    const path = document.getElementById('migrate-path').value.trim();
    closeConfirm();
    try {
      await lxc(`/${encodeURIComponent(name)}/migrate`, 'POST', {
        target_pool: pool,
        target_path: path
      });
      toast(`容器 ${name} 迁移成功`, 'success');
      closeModal();
      loadContainers();
    } catch(e) {
      toast(`迁移失败: ${e.message}`, 'error');
    }
  };
  confirmCallback = migrateCallback;
  document.getElementById('confirm-modal').classList.add('active');
}

function onMigratePoolChange() {
  const sel = document.getElementById('migrate-pool');
  const pathInput = document.getElementById('migrate-path');
  if (!sel || !pathInput) return;
  const selected = sel.options[sel.selectedIndex];
  if (selected && selected.value) {
    const mp = selected.getAttribute('data-mp') || '/';
    // 建议路径 = mountpoint + /lxc
    const base = mp === '/' ? '' : mp;
    pathInput.placeholder = base + '/lxc';
    if (!pathInput.value) {
      pathInput.value = pathInput.placeholder;
    }
  }
}


let termInstance = null, termSocket = null, terminalName = '';

let terminalLibraries;
function loadTerminalLibraries() {
  if (terminalLibraries) return terminalLibraries;
  const base = 'https://cdn.jsdelivr.net/npm/';
  function script(path) {
    return new Promise((resolve, reject) => {
      const element = document.createElement('script');
      const stop = setTimeout(() => { element.remove(); reject(new Error('加载超时')); }, 7000);
      element.src = base + path;
      element.onload = () => { clearTimeout(stop); resolve(); };
      element.onerror = () => { clearTimeout(stop); element.remove(); reject(new Error('加载失败')); };
      document.head.append(element);
    });
  }
  const style = document.createElement('link');
  style.rel = 'stylesheet';
  style.href = base + 'xterm@5.3.0/css/xterm.min.css';
  document.head.append(style);
  terminalLibraries = (window.Terminal ? Promise.resolve() : script('xterm@5.3.0/lib/xterm.min.js'))
    .then(() => window.FitAddon ? undefined : script('xterm-addon-fit@0.8.0/lib/xterm-addon-fit.min.js'))
    .catch(error => { terminalLibraries = null; style.remove(); throw error; });
  return terminalLibraries;
}

async function openTerminal(name) {
  const terminalPanel = document.getElementById('terminal-modal');
  terminalName = name;
  document.getElementById('terminal-title').textContent = '终端: ' + name;
  terminalPanel.classList.add('active');
  // 终端打开时监控照常在后台采样，只是不重绘
  document.getElementById('webshell-output').textContent = '';
  switchTermMode('pty');
  try {
    const loading = document.getElementById('terminal-loading');
    loading.hidden = false;
    await loadTerminalLibraries();
    loading.hidden = true;
  } catch (_) {
    document.getElementById('terminal-loading').hidden = true;
    if (terminalName === name) {
      switchTermMode('webshell');
      toast('交互终端加载失败，已切换到命令模式。', 'error');
    }
    return;
  }
  if (terminalName !== name || !terminalPanel.classList.contains('active')) return;

  // 初始化 xterm
  if (!termInstance) {
    termInstance = new Terminal({
      cursorBlink: true, cursorStyle: 'block',
      fontSize: 14, fontFamily: 'Menlo, Monaco, "Courier New", monospace',
      theme: { background: '#0d1117', foreground: '#c9d1d9',
        cursor: '#58a6ff', selection: '#1f6feb',
        black: '#484f58', red: '#ff7b72', green: '#3fb950',
        yellow: '#d29922', blue: '#58a6ff', magenta: '#bc8cff',
        cyan: '#39c5cf', white: '#b1bac4',
        brightBlack: '#6e7681', brightRed: '#ffa198',
        brightGreen: '#56d364', brightYellow: '#e3b341',
        brightBlue: '#79c0ff', brightMagenta: '#d2a8ff',
        brightCyan: '#56d4dd', brightWhite: '#f0f6fc',
      },
      allowTransparency: true,
    });

    const fitAddon = new FitAddon.FitAddon();
    termInstance.loadAddon(fitAddon);

    termInstance.open(document.getElementById('terminal-container'));
    termInstance.focus();

    // 窗口大小变化时自适应 + 通知服务器
    const resizeObserver = new ResizeObserver(() => {
      try {
        fitAddon.fit();
        if (termSocket && termSocket.readyState === WebSocket.OPEN) {
          const dims = fitAddon.proposeDimensions();
          if (dims) {
            termSocket.send(JSON.stringify({ resize: [dims.cols, dims.rows] }));
          }
        }
      } catch(e) {}
    });
    resizeObserver.observe(document.getElementById('terminal-container'));

    // 键盘输入 -> WebSocket
    termInstance.onData(data => {
      if (termSocket && termSocket.readyState === WebSocket.OPEN) {
        termSocket.send(data);
      }
    });

    // 保存 fitAddon 用于窗口大小变化
    termInstance.fitAddon = fitAddon;
  } else {
    termInstance.reset();
    termInstance.focus();
    try { termInstance.fitAddon.fit(); } catch(e) {}
  }

  // 建 WebSocket 连接
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = proto + '//' + window.location.host + '/app/lxcmanager/api/lxc/' + encodeURIComponent(name) + '/terminal';
  if (termSocket) { try { termSocket.close(); } catch (e) {} }
  const ws = new WebSocket(wsUrl);
  // 用 ArrayBuffer 交给 xterm 自己做 UTF-8 解码：逐块 readAsText 会把跨块的中文字符拆坏
  ws.binaryType = 'arraybuffer';
  termSocket = ws;
  let wsOpened = false;

  termSocket.onopen = () => {
    wsOpened = true;
    // 发初始终端大小
    try {
      const dims = termInstance.fitAddon ? termInstance.fitAddon.proposeDimensions() : null;
      const cols = dims ? dims.cols : 80;
      const rows = dims ? dims.rows : 24;
      termSocket.send(JSON.stringify({ cols, rows }));
    } catch(e) {}
    termInstance.write('\r\n\u2501\u2501\u2501 \u8fde\u63a5\u5df2\u5efa\u7acb \u2501\u2501\u2501\r\n');
  };

  termSocket.onmessage = (e) => {
    if (e.data instanceof ArrayBuffer) {
      termInstance.write(new Uint8Array(e.data));
    } else if (e.data instanceof Blob) {
      const reader = new FileReader();
      reader.onload = () => termInstance.write(reader.result);
      reader.readAsText(e.data);
    } else {
      termInstance.write(e.data);
    }
  };

  termSocket.onclose = () => {
    // 旧连接的 onclose 可能晚于新连接建立才触发，不能把新连接清掉
    if (termSocket === ws) termSocket = null;
    // 浏览器拿不到 WebSocket 握手的 HTTP 状态码；已知是非管理员时给出明确原因
    if (!wsOpened && adminNoticeShown) termInstance.write('\r\n仅管理员可使用 LXC 容器管理（终端连接被拒绝）\r\n');
    termInstance.write('\r\n\u2501\u2501\u2501 \u8fde\u63a5\u5df2\u5173\u95ed \u2501\u2501\u2501\r\n');
  };

  termSocket.onerror = () => {
    termInstance.write('\r\n\u2501\u2501\u2501 \u8fde\u63a5\u9519\u8bef \u2501\u2501\u2501\r\n');
  };
}

function closeTerminal() {
  if (!terminalName) return;
  if (termSocket) {
    termSocket.close();
    termSocket = null;
  }
  document.getElementById('terminal-modal').classList.remove('active');
  terminalName = '';
  // Reset to PTY mode for next open
  currentTermMode = 'pty';
  syncMetricsView();
}

let currentTermMode = 'pty';

function switchTermMode(mode) {
  const termContainer = document.getElementById('terminal-container');
  const wsContainer = document.getElementById('webshell-container');
  const btnPty = document.getElementById('term-mode-pty');
  const btnExec = document.getElementById('term-mode-exec');
  currentTermMode = mode;
  if (mode === 'pty') {
    termContainer.style.display = '';
    wsContainer.style.display = 'none';
    btnPty.classList.add('btn-primary');
    btnExec.classList.remove('btn-primary');
    if (termInstance) { termInstance.focus(); }
  } else {
    termContainer.style.display = 'none';
    wsContainer.style.display = '';
    btnPty.classList.remove('btn-primary');
    btnExec.classList.add('btn-primary');
    document.getElementById('webshell-cmd').focus();
  }
}

async function execCommand() {
  const input = document.getElementById('webshell-cmd');
  const output = document.getElementById('webshell-output');
  const cmd = input.value.trim();
  if (!cmd) return;
  // Echo command
  output.textContent += '$ ' + cmd + '\n';
  input.value = '';
  try {
    const r = await lxc('/' + encodeURIComponent(terminalName) + '/exec', 'POST', { cmd });
    if (r.data.stdout) output.textContent += r.data.stdout + '\n';
    if (r.data.stderr) output.textContent += '\x1b[31m' + r.data.stderr + '\x1b[0m\n';
    if (r.data.exit_code !== 0 && !r.data.stdout && !r.data.stderr) {
      output.textContent += '\x1b[31m(command exited with code ' + r.data.exit_code + ')\x1b[0m\n';
    }
  } catch(e) {
    output.textContent += '\x1b[31mError: ' + e.message + '\x1b[0m\n';
  }
  // Scroll to bottom
  output.parentElement.scrollTop = output.parentElement.scrollHeight;
}

// ═══════════ CONTAINER DETAIL MODAL ═══════════

let detailOpen = false, detailContainer = null, detailFocus = null, activeDetailTab = 'info';
// 顶部 Tab（Docker 式：信息概览 / 信息监控 / … / 设置）；「设置」下再分常规、资源限制、网络、配置文件
const DETAIL_TABS = [
  ['info', '信息概览'], ['monitor', '信息监控'], ['snapshots', '快照'], ['backups', '备份'], ['meta', '设置']
];
const DETAIL_SETTINGS = [['meta', '常规'], ['limits', '资源限制'], ['network', '网络'], ['config', '配置文件']];
function detailTopTab(section) {
  return DETAIL_SETTINGS.some(([id]) => id === section) ? 'meta' : section;
}

function openDetail(name, tab = 'info') {
  if (containers.find(c => c.name === name)?.placeholder) return;   // 容器还不存在
  if (!detailOpen) detailFocus = document.activeElement;
  currentContainer = name;
  detailOpen = true;
  detailContainer = null;
  document.getElementById('modal-content').innerHTML = `
    <div class="detail-header"><h3 id="modal-title">详情</h3>
      <button type="button" class="icon-btn detail-close" onclick="closeModal()" title="关闭详情" aria-label="关闭详情">${iconMarkup('close')}</button>
    </div>
    <div class="detail-summary" id="detail-summary"></div>
    <div class="detail-tabs" role="tablist" aria-label="容器详情" onkeydown="navigateDetailTabs(event)">
      ${DETAIL_TABS.map(([id, text]) => `<button type="button" id="detail-tab-${id}" role="tab"
        aria-controls="modal-body" data-detail="${id}" class="detail-tab" onclick="showDetailTab('${id}')">${text}</button>`).join('')}
    </div>
    <div id="modal-body" class="modal-body" role="tabpanel"></div>`;
  updateDetailSummary(containers.find(c => c.name === name) || { name, state: 'unknown' });
  document.getElementById('container-modal').classList.add('active');
  showDetailTab(tab);
  document.querySelector('.detail-close').focus({ preventScroll: true });
}

function navigateDetailTabs(event) {
  const buttons = [...event.currentTarget.querySelectorAll('[role="tab"]')];
  const current = buttons.indexOf(event.target);
  if (current < 0) return;
  let index;
  switch (event.key) {
    case 'ArrowLeft': index = (current - 1 + buttons.length) % buttons.length; break;
    case 'ArrowRight': index = (current + 1) % buttons.length; break;
    case 'Home': index = 0; break;
    case 'End': index = buttons.length - 1; break;
    default: return;
  }
  event.preventDefault();
  buttons[index].focus();
  showDetailTab(buttons[index].dataset.detail);
}

function updateDetailSummary(c) {
  const summary = document.getElementById('detail-summary');
  if (!detailOpen || !summary) return;
  // task 只以容器列表为准（/info 不带 task），任务结束后随列表刷新消失
  const listed = containers.find(row => row.name === currentContainer);
  detailContainer = { ...detailContainer, ...c, name: currentContainer, task: listed ? listed.task : c.task };
  summary.innerHTML = `${containerGlyph(detailContainer.state)}
    <div class="detail-summary-label"><strong>${esc(currentContainer)}</strong><small>${esc(fmtState(detailContainer.state) || '状态未知')}</small>${taskBadge(detailContainer)}</div>
    <div class="row-actions">${containerActions(detailContainer)}</div>`;
}

// 容器创建/恢复完成后轮询直到拿到 IPv4，再刷新列表显示
async function _pollContainerIp(name, attempt = 0) {
  const MAX_ATTEMPTS = 20;   // 最多 20 次
  const INTERVAL = 2000;     // 每 2 秒
  if (attempt >= MAX_ATTEMPTS) {
    // 超时了，直接刷新列表
    loadContainers();
    showDetailTab('backups');
    return;
  }
  try {
    const r = await lxc('/' + encodeURIComponent(name));
    const c = r.data;
    // 找到了该容器且有 IPv4
    if (c && c.ipv4 && c.ipv4.length > 0) {
      loadContainers();
      showDetailTab('backups');
      return;
    }
  } catch(e) {}
  // 还没 IP，继续轮询
  setTimeout(() => _pollContainerIp(name, attempt + 1), INTERVAL);
}


async function showDetailTab(section) {
  const current = document.getElementById('modal-body');
  if (!detailOpen || !current) return;
  activeDetailTab = section;
  const top = detailTopTab(section);
  document.querySelectorAll('#container-modal .detail-tab').forEach(button => {
    const isCurrent = button.dataset.detail === top;
    button.classList.toggle('active', isCurrent);
    button.setAttribute('aria-selected', String(isCurrent));
    button.tabIndex = isCurrent ? 0 : -1;
  });
  const panel = current.cloneNode(false);
  panel.setAttribute('aria-labelledby', 'detail-tab-' + top);
  current.replaceWith(panel);
  if (section === 'monitor') {
    panel.innerHTML = '<section class="metrics-panel" id="detail-metrics"><div class="metrics-toolbar"><p class="metrics-status">等待采样</p></div><div class="metrics-grid"></div></section>';
    syncMetricsView();
    return;
  }
  syncMetricsView();
  // 「设置」分组：上方二级切换，内容渲染进 pane（各 render 函数照旧整块写 innerHTML）
  let pane = panel;
  if (top === 'meta') {
    panel.innerHTML = `<div class="detail-subnav" role="group" aria-label="设置分类">${DETAIL_SETTINGS.map(([id, text]) =>
      `<button type="button" class="${id === section ? 'active' : ''}" aria-pressed="${id === section}" onclick="showDetailTab('${id}')">${text}</button>`).join('')}</div><div class="detail-pane"></div>`;
    pane = panel.querySelector('.detail-pane');
  }
  if (section !== 'info' && containerBusy(detailContainer)) {
    pane.innerHTML = `<div class="empty-state"><h3>${esc(taskLabel(detailContainer.task))}</h3><p>恢复完成前暂不可操作，完成后自动刷新。</p></div>`;
    return;
  }
  pane.innerHTML = '<div class="loading-state"><div class="spinner"></div><p>正在加载…</p></div>';
  try {
    switch (section) {
      case 'info': await renderDetailInfo(pane); break;
      case 'meta': await renderDetailMeta(pane); break;
      case 'config': await renderDetailConfig(pane); break;
      case 'snapshots': await renderDetailSnapshots(pane); break;
      case 'backups': await renderDetailBackups(pane); break;
      case 'network': await renderDetailNetwork(pane); break;
      case 'limits': await renderDetailLimits(pane); break;
    }
  } catch (e) {
    pane.innerHTML = `<div class="empty-state"><h3>加载失败</h3><p>${esc(e.message)}</p></div>`;
  }
}

// Docker 式分组表格：每 4 个字段一张表，表头浅灰（字段名）+ 一行值
function detailFields(fields, perRow = 4) {
  const tables = [];
  for (let i = 0; i < fields.length; i += perRow) {
    const chunk = fields.slice(i, i + perRow);
    while (chunk.length < perRow) chunk.push(['', '']);
    tables.push(`<table class="kv-table">
      <thead><tr>${chunk.map(([label]) => `<th scope="col">${esc(label)}</th>`).join('')}</tr></thead>
      <tbody><tr>${chunk.map(([label, value]) => `<td>${label ? esc(value ?? '—') : ''}</td>`).join('')}</tr></tbody>
    </table>`);
  }
  return `<div class="kv-table-wrap">${tables.join('')}</div>`;
}

async function renderDetailInfo(panel) {
  const name = currentContainer;
  const { data: c } = await lxc(`/${encodeURIComponent(name)}/info`);
  if (!panel.isConnected || name !== currentContainer || !detailOpen) return;
  updateDetailSummary(c);
  const created = /^\d+$/.test(c.created_at || '') ? fmtDate(Number(c.created_at) * 1000) : c.created_at || '—';
  panel.innerHTML = `
    <section class="detail-block">
      <h4>基本信息</h4>
      ${detailFields([
        ['容器名称', name], ['操作系统', [c.os, c.release].filter(Boolean).join(' ') || '—'],
        ['权限模式', c.privileged ? '特权' : '无特权'], ['自动启动', c.autostart ? '开启' : '关闭'],
        ['架构', c.arch || '—'], ['运行时长', c.uptime || '—'], ['创建时间', created], ['PID', c.pid || '—']
      ])}
      ${c.description ? `<p class="detail-description"><span>描述</span>${esc(c.description)}</p>` : ''}
    </section>
    <section class="detail-block">
      <h4>网络</h4>
      ${detailFields([
        ['IPv4 地址', (c.ipv4 || []).join(' · ') || '—'], ['IPv6 地址', (c.ipv6 || []).join(' · ') || '—'],
        ['MAC 地址', c.mac || '—']
      ], 3)}
    </section>
    <section class="detail-block">
      <h4>存储</h4>
      ${detailFields([
        ['磁盘占用', fmtDisk(c.disk_used)], ['存储后端', c.backend_type === 'btrfs' ? 'btrfs' : '目录'],
        ['快照', String(c.snapshots || 0)], ['备份', String(c.backups || 0)]
      ])}
    </section>`;
}

async function renderDetailMeta(body) {
  const r = await lxc(`/${encodeURIComponent(currentContainer)}/info`);
  const c = r.data;
  body.innerHTML = `
    <div class="detail-section">
      <h4>元数据</h4>
      <div class="meta-edit-group">
        <div class="meta-edit-row">
          <label>描述</label>
          <input type="text" id="meta-desc" value="${escAttr(esc(c.description || ''))}" placeholder="容器描述">
          <button class="btn btn-sm btn-primary" onclick="saveMetaDesc()">保存</button>
          ${c.description ? `<button class="btn btn-sm btn-danger" onclick="delMetaDesc()">×</button>` : ''}
        </div>
        <div class="meta-edit-row">
          <label>自启动</label>
          <label class="toggle"><input type="checkbox" id="meta-autostart" ${c.autostart ? 'checked' : ''} onchange="saveMetaAutostart()"><span class="toggle-slider"></span></label>
        </div>
        <div class="meta-edit-row">
          <label>MAC 地址</label>
          <input type="text" id="meta-mac" value="${esc(c.mac || '')}" placeholder="00:16:3e:xx:xx:xx">
          <button class="btn btn-sm btn-primary" onclick="saveMetaMac()">保存</button>
        </div>
        <div class="meta-edit-row">
          <label>排序号</label>
          <input type="number" id="meta-order" value="${c.container_order || 0}" min="0" style="width:100px">
          <button class="btn btn-sm btn-primary" onclick="saveMetaOrder()">保存</button>
        </div>
      </div>
    </div>
    <div class="detail-section">
      <h4>设备与兼容</h4>
      <div id="meta-devices" class="meta-edit-group"><div class="help-text">正在检测宿主设备…</div></div>
    </div>`;
  renderDeviceOptions('meta-devices', 'md', c.devices || {}, true, c.nesting || {});
}

// 「设备与兼容」每一项下方的小字提示 + ⓘ 可展开说明。
function optionNoteHtml(id, note, tipHtml, warn = true) {
  return `
      <div class="option-note">
        <span class="${warn ? 'option-warn' : ''}">${note}</span>
        <button type="button" class="info-tip-btn" aria-label="说明" aria-expanded="false" aria-controls="${id}-tip" onclick="toggleInfoTip(this)">i</button>
      </div>
      <div class="info-tip" id="${id}-tip" hidden>${tipHtml}</div>`;
}
function toggleInfoTip(btn) {
  const tip = document.getElementById(btn.getAttribute('aria-controls'));
  if (!tip) return;
  tip.hidden = !tip.hidden;
  btn.setAttribute('aria-expanded', String(!tip.hidden));
  btn.classList.toggle('active', !tip.hidden);
}

const RESTART_TIP = '<p>修改后点下方「保存」，运行中的容器需<b>重启</b>才会生效。</p>';
const DEVICE_TIPS = {
  gpu: {
    note: '改变可能导致硬件转码 / 加速不可用',
    tip: `
        <p><b>这个选项控制什么：</b>把宿主核显的渲染节点（如 <code>/dev/dri/renderD128</code>）共享给容器，宿主自己照常可用，多个容器也可以同时共享。应用会自动在宿主上给容器的 render 组授权。</p>
        <p><b>用途：</b>ffmpeg / Jellyfin / Emby 的 VAAPI、QSV 硬件编解码，浏览器和 OpenGL 加速，OpenVINO、OpenCL 等轻量计算。</p>
        <p><b>不直通会怎样：</b></p>
        <ul>
          <li>容器里没有 <code>/dev/dri</code>，转码只能用 CPU 软解，占用高、速度慢；<code>vainfo</code> 报 <code>failed to initialize display</code>。</li>
          <li>直通后仍需让容器里运行程序的用户加入 <code>render</code> 组，否则会报 <code>permission denied</code>。</li>
        </ul>
        <p><b>代价：</b>容器能直接调用宿主的显卡驱动接口，攻击面略增；只共享渲染节点，不含显示输出。</p>`
  },
  tun: {
    note: '改变可能导致 VPN / Tailscale 无法联网',
    tip: `
        <p><b>这个选项控制什么：</b>把 <code>/dev/net/tun</code> 交给容器，让程序能创建自己的虚拟网卡。</p>
        <p><b>用途：</b>Tailscale、ZeroTier、OpenVPN、WireGuard（wireguard-go）、Clash / mihomo 的 TUN 模式。</p>
        <p><b>关闭后会怎样：</b></p>
        <ul>
          <li>这些程序启动失败，常见报错是 <code>/dev/net/tun: no such file or directory</code> 或 <code>cannot open TUN</code>。</li>
          <li>Tailscale 只能退回 <code>--tun=userspace-networking</code>，变成 SOCKS5 代理，不能透明路由、不能当出口节点。</li>
        </ul>
        <p><b>代价：</b>虚拟网卡只存在于容器自己的网络命名空间里，影响不到宿主网络；风险很小。</p>`
  },
  fuse: {
    note: '改变可能导致 rclone、sshfs 等挂载失败',
    tip: `
        <p><b>这个选项控制什么：</b>把 <code>/dev/fuse</code> 交给容器，允许用户态程序在容器里挂载文件系统。</p>
        <p><b>用途：</b><code>rclone mount</code>、sshfs、s3fs、直接运行 AppImage；旧内核上 Podman / Docker 的 fuse-overlayfs 存储也靠它（飞牛内核较新，Docker 一般不需要）。</p>
        <p><b>关闭后会怎样：</b></p>
        <ul>
          <li>挂载时报 <code>fuse: device not found</code> 或 <code>failed to open /dev/fuse</code>。</li>
          <li>AppImage 需要加 <code>--appimage-extract-and-run</code> 才能运行。</li>
        </ul>
        <p><b>代价：</b>挂载只在容器内可见；容器能调用宿主内核的 FUSE 接口，攻击面略增。</p>`
  },
  nesting: {
    note: '改变可能导致 Docker 运行异常',
    tip: `
        <p><b>这个开关控制什么：</b>LXC 的 <code>lxc.apparmor.allow_nesting</code>。开启后，AppArmor 允许容器里再挂载 proc、sysfs、建立新的命名空间——这正是 Docker、Podman、容器内 LXC 启动它们自己的容器时要做的事。</p>
        <p><b>关闭后会怎样：</b></p>
        <ul>
          <li>容器里的 Docker / Podman 无法启动容器，常见报错是 <code>permission denied</code>、<code>can't mount proc</code>、<code>failed to create shim task</code>；docker compose 同样不可用。</li>
          <li>systemd 256 及以上的系统（如 Debian 13、Ubuntu 24.10+）的服务沙箱也依赖它：journald 可能以 <code>243/CREDENTIALS</code> 退出，部分带 PrivateTmp 等隔离选项的服务启动失败。</li>
        </ul>
        <p><b>为什么还提供关闭：</b>开启时容器内能做的挂载更多，攻击面略大。无特权容器里的 root 不是宿主 root，开启的风险很小；容器里不跑 Docker、系统也较旧时，可以关闭以收紧限制。</p>`
  }
};

// Docker 兼容（嵌套容器）开关。state = {nesting: bool, configurable: bool}；
// configurable=false 为特权容器（AppArmor unconfined，始终可嵌套）。
function nestingRowHtml(id, state) {
  const configurable = state.configurable !== false;
  const checked = state.nesting !== false;
  const t = DEVICE_TIPS.nesting;
  return `
    <div class="meta-edit-row">
      <label for="${id}">Docker 兼容（嵌套容器）</label>
      <label class="toggle"><input type="checkbox" id="${id}" ${checked ? 'checked' : ''} ${configurable ? '' : 'disabled'}><span class="toggle-slider"></span></label>
      ${configurable
        ? optionNoteHtml(id, t.note, t.tip + RESTART_TIP)
        : optionNoteHtml(id, '特权容器不受 AppArmor 限制，始终支持 Docker', t.tip, false)}
    </div>`;
}
function syncCreateNesting() {
  const unpriv = document.getElementById('cl-unprivileged');
  const box = document.getElementById('cl-nesting-box');
  if (!unpriv || !box) return;
  const prev = document.getElementById('cl-nesting');
  const state = unpriv.checked
    ? { nesting: prev && !prev.disabled ? prev.checked : true, configurable: true }
    : { nesting: true, configurable: false };
  box.innerHTML = nestingRowHtml('cl-nesting', state);
}

// 「设备与兼容」：核显 / TUN / FUSE / Docker 兼容，详情页与创建表单共用。prefix 区分两处的元素 id。
let hostDevicesCache = null;
async function loadHostDevices() {
  if (!hostDevicesCache) {
    const r = await sys('/system/devices');
    hostDevicesCache = r.data;
  }
  return hostDevicesCache;
}
async function renderDeviceOptions(boxId, prefix, current, withSave, nesting) {
  const box = document.getElementById(boxId);
  if (!box) return;
  let d;
  try { d = await loadHostDevices(); }
  catch (e) { box.innerHTML = `<div class="help-text">检测宿主设备失败：${esc(e.message)}</div>`; return; }
  const restart = withSave ? RESTART_TIP : '';
  const gpus = d.gpus || [];
  const gpuOpts = ['<option value="">不直通</option>']
    .concat(gpus.map(g => `<option value="${escAttr(g.node)}" ${current.gpu === g.node ? 'selected' : ''}>${esc([g.vendor, g.driver, g.node].filter(Boolean).join(' · '))}</option>`))
    .join('');
  const fixedRows = (d.fixed || []).map(f => {
    const t = DEVICE_TIPS[f.key];
    const id = `${prefix}-dev-${escAttr(f.key)}`;
    return `
    <div class="meta-edit-row">
      <label for="${id}">${esc(f.label)}</label>
      <label class="toggle"><input type="checkbox" id="${id}" ${current[f.key] ? 'checked' : ''} ${f.available ? '' : 'disabled'}><span class="toggle-slider"></span></label>
      ${!f.available ? optionNoteHtml(id, '宿主上没有该设备', t ? t.tip : '', false)
        : t ? optionNoteHtml(id, t.note, t.tip + restart) : ''}
    </div>`;
  }).join('');
  const nestingState = nesting || { nesting: true, configurable: true };
  box.innerHTML = `
    <div class="meta-edit-row">
      <label for="${prefix}-dev-gpu">核显（渲染节点）</label>
      <select id="${prefix}-dev-gpu" ${gpus.length ? '' : 'disabled'}>${gpuOpts}</select>
      ${gpus.length
        ? optionNoteHtml(`${prefix}-dev-gpu`, DEVICE_TIPS.gpu.note, DEVICE_TIPS.gpu.tip + restart)
        : optionNoteHtml(`${prefix}-dev-gpu`, '宿主上没有检测到核显', DEVICE_TIPS.gpu.tip, false)}
    </div>
    ${fixedRows}
    <div id="${prefix}-nesting-box" class="option-slot">${nestingRowHtml(`${prefix}-nesting`, nestingState)}</div>
    ${withSave ? `<div class="meta-edit-row"><button class="btn btn-sm btn-primary" onclick="saveDevices()">保存</button><span class="field-hint">运行中的容器需重启后生效</span></div>` : ''}`;
  if (prefix === 'cl') syncCreateNesting();
}
function readDeviceOptions(prefix) {
  const g = id => document.getElementById(`${prefix}-dev-${id}`);
  return {
    gpu: g('gpu') ? g('gpu').value : '',
    tun: !!(g('tun') && g('tun').checked),
    fuse: !!(g('fuse') && g('fuse').checked)
  };
}
let savingDevices = false;
async function saveDevices() {
  if (savingDevices) return;
  savingDevices = true;
  const name = currentContainer;
  const nest = document.getElementById('md-nesting');
  try {
    const r = await lxc(`/${encodeURIComponent(name)}/devices`, 'PUT', readDeviceOptions('md'));
    let msg = r.message || '已保存';
    if (nest && !nest.disabled) {
      const n = await lxc(`/${encodeURIComponent(name)}/nesting`, 'PUT', { nesting: nest.checked });
      if (n.restart_needed && !/重启/.test(msg)) msg += '，重启容器后生效';
    }
    toast(msg, 'success');
  } catch (e) { toast('保存失败: ' + e.message, 'error'); }
  finally { savingDevices = false; }
}

async function saveMetaDesc() {
  const v = document.getElementById('meta-desc').value;
  try { await lxc(`/${encodeURIComponent(currentContainer)}/description`, 'PUT', { description: v }); toast('描述已更新', 'success'); }
  catch(e) { toast('更新失败: ' + e.message, 'error'); }
}
async function delMetaDesc() {
  try { await lxc(`/${encodeURIComponent(currentContainer)}/description`, 'DELETE'); toast('描述已删除', 'success'); showDetailTab('meta'); }
  catch(e) { toast('删除失败: ' + e.message, 'error'); }
}
async function saveMetaAutostart() {
  const v = document.getElementById('meta-autostart').checked ? 1 : 0;
  try { await lxc(`/${encodeURIComponent(currentContainer)}/autostart`, 'PUT', { autostart: v }); toast(`自启动已${v ? '开启' : '关闭'}`, 'success'); }
  catch(e) { toast('更新失败: ' + e.message, 'error'); }
}
async function saveMetaMac() {
  const v = document.getElementById('meta-mac').value;
  try { await lxc(`/${encodeURIComponent(currentContainer)}/mac`, 'PUT', { mac: v }); toast('MAC 已更新', 'success'); }
  catch(e) { toast('更新失败: ' + e.message, 'error'); }
}
async function saveMetaOrder() {
  const v = parseInt(document.getElementById('meta-order').value) || 0;
  try { await lxc(`/${encodeURIComponent(currentContainer)}/order`, 'PUT', { order: v }); toast('排序已更新', 'success'); }
  catch(e) { toast('更新失败: ' + e.message, 'error'); }
}

async function renderDetailConfig(body) {
  const r = await lxc(`/${encodeURIComponent(currentContainer)}/config`);
  const lines = r.data || [];
  configEditorOriginal = lines.join('\n');
  body.innerHTML = `
    <p class="info-text">编辑容器配置文件。保存后将重启容器生效。</p>
    <textarea id="config-editor" class="config-editor" spellcheck="false">${esc(lines.join('\n'))}</textarea>
    <div class="form-actions" style="margin-top:12px">
      <button class="btn btn-primary" onclick="saveConfig()">保存配置</button>
    </div>`;
}

let configEditorOriginal = '';

// 解析成 [key, value] 列表（保留同一键的多行，跳过注释和空行）
function parseConfigPairs(text) {
  const pairs = [];
  text.split('\n').forEach(line => {
    const m = line.match(/^\s*(\w[\w.]*)\s*=\s*(.*?)\s*$/);
    if (m) pairs.push([m[1], m[2]]);
  });
  return pairs;
}

// 编辑前后做差：同一键前后都只有一行且值变了 → updates；其余新增行 → adds，被删除的行 → removes
function diffConfig(before, after) {
  const count = (pairs, key) => pairs.filter(p => p[0] === key).length;
  const left = [...before], added = [];
  for (const p of after) {
    const i = left.findIndex(q => q[0] === p[0] && q[1] === p[1]);
    if (i >= 0) left.splice(i, 1); else added.push(p);
  }
  const updates = {}, adds = [], removes = [];
  for (const [k, v] of added) {
    if (count(before, k) === 1 && count(after, k) === 1 && left.some(q => q[0] === k)) updates[k] = v;
    else adds.push({ key: k, value: v });
  }
  for (const [k, v] of left) if (!(k in updates)) removes.push({ key: k, value: v });
  return { updates, adds, removes };
}

async function saveConfig() {
  const v = document.getElementById('config-editor').value;
  const diff = diffConfig(parseConfigPairs(configEditorOriginal), parseConfigPairs(v));
  if (!Object.keys(diff.updates).length && !diff.adds.length && !diff.removes.length) {
    toast('配置没有变化', 'info');
    return;
  }
  if (diff.adds.some(a => !a.value)) { toast('新增的配置行缺少值', 'error'); return; }
  try {
    const r = await lxc(`/${encodeURIComponent(currentContainer)}/config`, 'PUT', diff);
    configEditorOriginal = v;
    toast(r.message || '配置已保存', 'success');
  } catch(e) { toast('保存失败: ' + e.message, 'error'); }
}

async function renderDetailSnapshots(body) {
  const r = await lxc(`/${encodeURIComponent(currentContainer)}/snapshots`);
  const snaps = r.data || [];
  body.innerHTML = `
    <div class="detail-section">
      <div class="section-header">
        <h4>快照列表 (${snaps.length})</h4>
        <button class="btn btn-sm btn-primary" onclick="createSnapshot()">创建快照</button>
      </div>
      ${snaps.length === 0 ? '<p class="info-text">暂无快照</p>' : snaps.map(s => `
        <div class="list-item">
          <div class="list-item-info">
            <strong>${esc(s.name)}</strong>
            ${s.created_at ? `<span class="text-muted">${fmtDate(s.created_at)}</span>` : ''}
          </div>
          <div class="list-item-actions">
            <button class="btn btn-sm btn-success" onclick="restoreSnapshot('${jsEscape(s.name)}')">恢复</button>
            <button class="btn btn-sm btn-danger" onclick="deleteSnapshot('${jsEscape(s.name)}')">删除</button>
            <button class="btn btn-sm btn-secondary" onclick="cloneFromSnapshot('${jsEscape(s.name)}')">克隆</button>
          </div>
        </div>`).join('')}
    </div>`;
}

async function createSnapshot() {
  promptInput('创建快照', '输入快照名称（留空自动命名）：', 'snap-时间戳', async (name) => {
    try {
      const body = name ? { snapshot_name: name } : {};
      await lxc(`/${encodeURIComponent(currentContainer)}/snapshot`, 'POST', body);
      toast('快照创建成功', 'success');
      showDetailTab('snapshots');
    } catch(e) { toast('创建失败: ' + e.message, 'error'); }
  });
}
async function restoreSnapshot(name) {
  confirm(`确定要从快照 "${name}" 恢复容器 ${currentContainer} 吗？`, async () => {
    try {
      await lxc(`/${encodeURIComponent(currentContainer)}/snapshot/${encodeURIComponent(name)}/restore`, 'POST');
      toast('快照已恢复', 'success');
      showDetailTab('snapshots');
    } catch(e) { toast('恢复失败: ' + e.message, 'error'); }
  });
}
async function deleteSnapshot(name) {
  confirm(`确定要删除快照 "${name}" 吗？`, async () => {
    try {
      await lxc(`/${encodeURIComponent(currentContainer)}/snapshot/${encodeURIComponent(name)}`, 'DELETE');
      toast('快照已删除', 'success');
      showDetailTab('snapshots');
    } catch(e) { toast('删除失败: ' + e.message, 'error'); }
  });
}
function cloneFromSnapshot(name) {
  closeModal();
  switchTab('create');
  switchCreateTab('snapshot');
  document.getElementById('snap-source').value = currentContainer;
  loadSnapshotList().then(() => { document.getElementById('snap-select').value = name; });
  document.getElementById('snap-new-name').value = currentContainer + '-' + name;
}

async function renderDetailBackups(body) {
  const r = await lxc(`/${encodeURIComponent(currentContainer)}/backups`);
  const backups = r.data || [];
  body.innerHTML = `
    <div class="detail-section">
      <div class="section-header">
        <h4>备份列表 (${backups.length})</h4>
        <button class="btn btn-sm btn-primary" onclick="createBackup()">创建备份</button>
      </div>
      ${backups.length === 0 ? '<p class="info-text">暂无备份</p>' : backups.map(b => `
        <div class="list-item">
          <div class="list-item-info">
            <strong>${esc(b.filename)}</strong>
            <span class="text-muted">${fmtBytes(b.size)} · ${fmtDate(b.created_at)}</span>
          </div>
          <div class="list-item-actions">
            <button class="btn btn-sm btn-success" onclick="restoreBackup('${jsEscape(b.filename)}')">恢复</button>
            <button class="btn btn-sm btn-danger" onclick="deleteBackup('${jsEscape(b.filename)}')">删除</button>
          </div>
        </div>`).join('')}
    </div>`;
}

// ═══════════ NETWORK ═══════════
async function renderDetailNetwork(body) {
  const info = await lxc('/' + encodeURIComponent(currentContainer) + '/info');
  const c = info.data;
  const config = await lxc('/' + encodeURIComponent(currentContainer) + '/config');
  const cfgLines = config.data || [];

  let netType = 'veth', netLink = 'lxcbr0', netHwaddr = '', netFlags = 'up';
  for (const line of cfgLines) {
    if (line.startsWith('lxc.net.0.type =')) netType = line.split('=')[1].trim();
    if (line.startsWith('lxc.net.0.link =')) netLink = line.split('=')[1].trim();
    if (line.startsWith('lxc.net.0.hwaddr =')) netHwaddr = line.split('=')[1].trim();
    if (line.startsWith('lxc.net.0.flags =')) netFlags = line.split('=')[1].trim();
  }

  body.innerHTML =
    '<div class="detail-section">' +
      '<h4>网络配置 (lxc.net.0)</h4>' +
      '<div class="info-card">' +
        '<table class="info-table">' +
          '<tr><td>当前模式</td><td><code>' + esc(netType) + '</code></td></tr>' +
          '<tr><td>桥接/链路</td><td><code>' + esc(netLink) + '</code></td></tr>' +
          '<tr><td>MAC 地址</td><td>' + (netHwaddr ? '<code>' + esc(netHwaddr) + '</code>' : '-') + '</td></tr>' +
          '<tr><td>容器 IP</td><td>' + (c.ip && c.ip.length ? c.ip.join(', ') : '-') + '</td></tr>' +
        '</table>' +
      '</div>' +
    '</div>' +
    '<div class="detail-section">' +
      '<h4>切换网络模式</h4>' +
      '<div class="info-card">' +
        '<div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;">' +
          '<div style="flex:1;min-width:180px;">' +
            '<label style="font-size:12px;color:var(--text-muted);display:block;margin-bottom:6px;">目标网络模式</label>' +
            '<select id="nw-mode-select" style="width:100%;padding:8px 12px;border-radius:6px;border:1px solid var(--border);background:var(--bg-secondary);color:var(--text);font-size:14px;">' +
              '<option value="bridge"' + (netType === 'veth' && netLink !== 'lxcbr0' ? ' selected' : '') + '>桥接 — 与宿主同网段（LXC 原生 OVS）</option>' +
              '<option value="nat"' + (netType === 'veth' && netLink === 'lxcbr0' ? ' selected' : '') + '>NAT (lxcbr0) — 10.0.3.x 子网</option>' +
            '</select>' +
          '</div>' +
          '<div style="padding-top:20px;">' +
            '<button id="nw-apply-btn" class="btn btn-sm btn-primary" onclick="applyNetworkMode(\'' + jsEscape(currentContainer) + '\')">应用</button>' +
          '</div>' +
        '</div>' +
        '<p class="info-text" style="margin-top:10px;font-size:12px;color:var(--text-dim);">' +
          '切换后需重启容器生效。桥接模式由路由器直接分配 IPv4/IPv6（与宿主机同网段）。' +
        '</p>' +
      '</div>' +
    '</div>';
}

async function applyNetworkMode(name) {
  const sel = document.getElementById('nw-mode-select');
  const mode = sel ? sel.value : 'lxcbr0';
  const btn = document.getElementById('nw-apply-btn');
  if (btn) { btn.disabled = true; btn.textContent = '应用中...'; }
  try {
    await setNetworkMode(name, mode);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '应用'; }
  }
}

async function setNetworkMode(name, mode) {
  try {
    if (mode === 'nat') {
      await lxc('/' + encodeURIComponent(name) + '/config', 'PUT', { updates: {
        'lxc.net.0.type': 'veth',
        'lxc.net.0.link': 'lxcbr0',
        'lxc.net.0.flags': 'up',
      }});
    } else {
      // bridge：优先 OVS 桥（LXC 原生识别并自动 add-port），否则物理网卡
      const ifaces = await sys('/interfaces');
      const all = ifaces.data || [];
      const ovsBridge = all.find(i => i.is_ovs);
      const physical = all.find(i =>
        !i.is_ovs &&
        !i.name.startsWith('lo') &&
        !i.name.startsWith('virbr') &&
        !i.name.startsWith('lxcbr') &&
        !i.name.startsWith('docker') &&
        !i.name.startsWith('veth') &&
        i.type === 'eth'
      );
      const hostIface = ovsBridge ? ovsBridge.name : (physical ? physical.name : 'enp4s0');
      await lxc('/' + encodeURIComponent(name) + '/config', 'PUT', { updates: {
        'lxc.net.0.type': 'veth',
        'lxc.net.0.link': hostIface,
        'lxc.net.0.flags': 'up',
      }});
    }
    toast('网络配置已更新，请重启容器生效', 'success');
    showDetailTab('network');
  } catch(e) {
    toast('网络配置失败: ' + e.message, 'error');
  }
}

// ── Resource Limits ──
async function renderDetailLimits(body) {
  const r = await lxc(`/${encodeURIComponent(currentContainer)}/info`);
  const c = r.data;
  // 显示 config 里真正配置的值；没有配置就是「不限」，不要拿默认值冒充
  const cpuSet = c.cpu_cores || 0;
  const memCfg = c.memory_limit_config || 0;
  const memSetMB = memCfg ? Math.round(memCfg / 1048576) : 0;
  const memUsedMB = c.memory_used ? Math.round(c.memory_used / 1048576) : 0;
  const memMax = Math.max(32768, memSetMB);
  body.innerHTML = `
    <div class="detail-section">
      <h4>资源限制</h4>
      <p class="info-text">当前：CPU ${cpuSet ? cpuSet + ' 核' : '不限'}，内存上限 ${memSetMB ? fmtMB(memSetMB) : '不限'}${c.state === 'running' && memUsedMB ? `（已用 ${fmtMB(memUsedMB)}）` : ''}。运行中的容器保存后立即生效。</p>
      <div class="limits-form">
        <div class="form-group">
          <label>CPU 核心数: <strong id="limits-cpu-val">${cpuSet || '不限'}</strong>
            <label class="inline-check"><input type="checkbox" id="limits-cpu-unl" ${cpuSet ? '' : 'checked'} onchange="syncLimitInputs()"> 不限</label></label>
          <input type="range" id="limits-cpu" min="1" max="16" step="1" value="${cpuSet || 4}" oninput="syncLimitInputs()">
          <div class="range-labels"><span>1</span><span>16</span></div>
        </div>
        <div class="form-group">
          <label>内存上限: <strong id="limits-mem-val">${memSetMB ? fmtMB(memSetMB) : '不限'}</strong>
            <label class="inline-check"><input type="checkbox" id="limits-mem-unl" ${memSetMB ? '' : 'checked'} onchange="syncLimitInputs()"> 不限</label></label>
          <input type="range" id="limits-mem" min="256" max="${memMax}" step="256" value="${memSetMB || 4096}" oninput="syncLimitInputs()">
          <div class="range-labels"><span>256 MB</span><span>${fmtMB(memMax)}</span></div>
          <div class="help-text">内存上限包含容器里的文件缓存；超出时内核先回收缓存，仍不够才会结束容器里的进程。</div>
        </div>
        <div style="margin-top:20px;display:flex;gap:10px;">
          <button class="btn btn-primary" onclick="saveLimits()">保存限制</button>
          <button class="btn btn-secondary" onclick="showDetailTab('info')">取消</button>
        </div>
      </div>
    </div>`;
  syncLimitInputs();
}
function fmtMB(mb) { return mb >= 1024 && mb % 1024 === 0 ? `${mb / 1024} GB` : mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`; }
function syncLimitInputs() {
  const g = id => document.getElementById(id);
  if (!g('limits-cpu')) return;
  const cpuUnl = g('limits-cpu-unl').checked, memUnl = g('limits-mem-unl').checked;
  g('limits-cpu').disabled = cpuUnl;
  g('limits-mem').disabled = memUnl;
  g('limits-cpu-val').textContent = cpuUnl ? '不限' : g('limits-cpu').value;
  g('limits-mem-val').textContent = memUnl ? '不限' : fmtMB(parseInt(g('limits-mem').value));
}

async function saveLimits() {
  const g = id => document.getElementById(id);
  const cpu = g('limits-cpu-unl').checked ? 0 : parseInt(g('limits-cpu').value);
  const memMB = g('limits-mem-unl').checked ? 0 : parseInt(g('limits-mem').value);
  try {
    const r = await lxc(`/${encodeURIComponent(currentContainer)}/limits`, 'PUT', { cpu_limit: cpu, memory_limit: memMB * 1024 * 1024 });
    toast(r.message || '资源限制已更新', r.data && r.data.live_error ? 'warning' : 'success');
    showDetailTab('info');
  } catch(e) {
    toast('保存失败: ' + e.message, 'error');
  }
}

// ═══════════ BACKUP PROGRESS ═══════════
let backupPollTimer = null;
function showBackupProgressModal(name) {
  // 动态创建进度模态框
  let modal = document.getElementById('backup-progress-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'backup-progress-modal';
    modal.className = 'modal';
    modal.innerHTML = `
      <div class="modal-content" style="max-width:480px">
        <div class="modal-header">
          <h3>备份中…</h3>
        </div>
        <div class="modal-body">
          <div class="backup-progress-info">
            <div class="progress-label">
              <span id="bprog-status">正在备份</span>
              <span id="bprog-pct">0%</span>
            </div>
            <div class="progress-bar-container">
              <div id="bprog-bar" class="progress-bar" style="width:0%"></div>
            </div>
            <div class="progress-details">
              <span id="bprog-size">0 MB</span>
              <span id="bprog-elapsed">0s</span>
            </div>
            <div class="progress-details secondary">
              <span id="bprog-msg">正在准备...</span>
            </div>
          </div>
        </div>
        <div class="modal-footer">
          <button class="btn btn-secondary" onclick="closeBackupProgress()">后台运行</button>
        </div>
      </div>`;
    document.body.appendChild(modal);
  }
  modal.dataset.name = name;
  modal.classList.add('active');
  startBackupPoll(name);
}
function closeBackupProgress() {
  const modal = document.getElementById('backup-progress-modal');
  if (modal) modal.classList.remove('active');
  if (backupPollTimer) { clearTimeout(backupPollTimer); backupPollTimer = null; }
}
function startBackupPoll(name) {
  const poll = () => {
    lxc('/' + encodeURIComponent(name) + '/backup/progress').then(r => {
      const d = r.data || {};
      const bar = document.getElementById('bprog-bar');
      const pctEl = document.getElementById('bprog-pct');
      const sizeEl = document.getElementById('bprog-size');
      const elapsedEl = document.getElementById('bprog-elapsed');
      const msgEl = document.getElementById('bprog-msg');
      const statusEl = document.getElementById('bprog-status');

      if (d.status === 'done') {
        const size = d.size || d.current_size || 0;
        sizeEl.textContent = fmtBytes(size);
        elapsedEl.textContent = d.elapsed + 's';
        bar.style.width = '100%';
        pctEl.textContent = '100%';
        statusEl.textContent = '✅ 备份完成';
        msgEl.textContent = '文件: ' + (d.output_file || '').split('/').pop();
        closeBackupProgress();
        toast('备份完成 (' + fmtBytes(size) + ')', 'success');
        loadBackupList();   // 刷新从备份恢复列表
        showDetailTab('backups');
        return;
      }
      if (d.status === 'error') {
        statusEl.textContent = '❌ 备份失败';
        msgEl.textContent = d.error || '未知错误';
        bar.style.width = '0%';
        pctEl.textContent = '失败';
        closeBackupProgress();
        toast('备份失败: ' + (d.error || '未知错误'), 'error');
        showDetailTab('backups');
        return;
      }
      // running
      const cur = d.current_size || 0;
      const total = d.total_size || 1;
      const pct = Math.min(95, Math.round((cur / total) * 100));
      bar.style.width = Math.max(2, pct) + '%';
      pctEl.textContent = pct + '%';
      sizeEl.textContent = fmtBytes(cur) + ' / ' + fmtBytes(total);
      elapsedEl.textContent = d.elapsed + 's';
      if (cur > 0) {
        msgEl.textContent = '已压缩 ' + fmtBytes(cur);
      } else if (d.rootfs_size > 0) {
        msgEl.textContent = '正在压缩 (原始: ' + fmtBytes(d.rootfs_size) + ')';
      } else {
        msgEl.textContent = '正在准备...';
      }
      statusEl.textContent = '⏳ 备份中';
      backupPollTimer = setTimeout(poll, 2000);
    }).catch(() => {
      backupPollTimer = setTimeout(poll, 2000);
    });
  };
  backupPollTimer = setTimeout(poll, 1500);
}

async function createBackup() {
  const name = currentContainer;
  if (!name) { toast('请先选择容器', 'warning'); return; }
  showBackupProgressModal(name);
  try {
    await lxc('/' + encodeURIComponent(name) + '/backup', 'POST');
  } catch(e) {
    closeBackupProgress();
    toast('备份启动失败: ' + e.message, 'error');
  }
}

let restorePollTimer = null;
let restoreFailCount = 0;

function showRestoreProgressModal(file, newname, mode) {
  if (restorePollTimer) { clearTimeout(restorePollTimer); restorePollTimer = null; }
  restoreFailCount = 0;
  let modal = document.getElementById('backup-progress-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'backup-progress-modal';
    modal.className = 'modal';
    modal.innerHTML = `
      <div class="modal-content" style="max-width:480px">
        <div class="modal-header">
          <h3 id="bprog-title">恢复中…</h3>
        </div>
        <div class="modal-body">
          <div class="backup-progress-info">
            <div class="progress-label">
              <span id="bprog-status">准备中...</span>
              <span id="bprog-pct">—</span>
            </div>
            <div class="progress-bar-container">
              <div id="bprog-bar" class="progress-bar" style="width:0%"></div>
            </div>
            <div class="progress-details">
              <span id="bprog-size">—</span>
              <span id="bprog-elapsed"></span>
            </div>
            <div class="progress-details secondary">
              <span id="bprog-msg"></span>
            </div>
          </div>
        </div>
        <div class="modal-footer">
          <button class="btn btn-secondary" onclick="closeRestoreProgress()">后台运行</button>
        </div>
      </div>`;
    document.body.appendChild(modal);
  }
  const titleEl = document.getElementById('bprog-title');
  if (titleEl) {
    titleEl.textContent = mode === 'create'
      ? `从 ${esc(file)} 创建容器…`
      : `从 ${esc(file)} 恢复中…`;
  }
  modal.dataset.name = newname;
  modal.dataset.file = file;
  modal.dataset.mode = mode;
  modal.classList.add('active');
  startRestorePoll(newname, file, mode);
}

function closeRestoreProgress() {
  const modal = document.getElementById('backup-progress-modal');
  if (modal) modal.classList.remove('active');
  if (restorePollTimer) { clearTimeout(restorePollTimer); restorePollTimer = null; }
}

function startRestorePoll(newname, file, mode) {
  const url = mode === 'create'
    ? '/create/' + encodeURIComponent(newname) + '/progress'
    : '/' + encodeURIComponent(currentContainer) + '/restore/' + encodeURIComponent(newname) + '/progress';

  const poll = () => {
    lxc(url).then(r => {
      restoreFailCount = 0;
      const d = r.data || {};
      console.log('[进度调试]', mode, newname, url, r);
      const bar = document.getElementById('bprog-bar');
      const pctEl = document.getElementById('bprog-pct');
      const sizeEl = document.getElementById('bprog-size');
      const msgEl = document.getElementById('bprog-msg');
      const statusEl = document.getElementById('bprog-status');

      if (d.status === 'done') {
        if (sizeEl) sizeEl.textContent = fmtBytes(d.total_size || 0);
        if (bar) { bar.style.width = '100%'; bar.style.background = '#52c41a'; }
        if (pctEl) pctEl.textContent = '100%';
        if (statusEl) statusEl.textContent = '✅ 完成';
        if (msgEl) msgEl.textContent = mode === 'create' ? '容器已创建' : '恢复完成';
        toast((mode === 'create' ? '容器 ' : '恢复 ') + newname + ' 完成', 'success');
        closeRestoreProgress();
        // 等容器完全启动 DHCP 拿到 IP，持续轮询直到拿到 IPv4
        _pollContainerIp(newname);
        return;
      }
      if (d.status === 'error') {
        if (statusEl) statusEl.textContent = '❌ ' + (d.msg || '操作失败');
        if (msgEl) msgEl.textContent = d.msg || '';
        if (bar) { bar.style.width = '0%'; bar.style.background = '#ff4d4f'; }
        if (pctEl) pctEl.textContent = '失败';
        toast((mode === 'create' ? '创建' : '恢复') + '失败: ' + (d.msg || ''), 'error');
        closeRestoreProgress();
        return;
      }
      // running (pct=-1 表示 indeterminate spinner)
      if (d.pct === -1 || d.pct == null) {
        if (bar) { bar.style.width = '100%'; bar.style.opacity = '0.3'; bar.style.background = '#1890ff'; }
        if (pctEl) pctEl.textContent = '—';
        if (statusEl) statusEl.textContent = '⏳ ' + (d.msg || '处理中...');
        if (msgEl) msgEl.textContent = '请稍候';
      } else {
        if (bar) { bar.style.width = Math.max(2, d.pct) + '%'; bar.style.opacity = '1'; bar.style.background = '#1890ff'; }
        if (pctEl) pctEl.textContent = d.pct + '%';
        if (statusEl) statusEl.textContent = '⏳ ' + (d.msg || '处理中...');
        if (msgEl) msgEl.textContent = d.msg || '';
      }
      restorePollTimer = setTimeout(poll, 2000);
    }).catch(e => {
      // 后端任务完成后删除文件，轮询返回 success:false 被 api() 抛出
      // HTTP 404 或错误消息含"没有进行中"都视为任务已完成
      if ((e && e.status === 404) || (e && String(e.message || '').includes('没有进行中'))) {
        const statusEl = document.getElementById('bprog-status');
        const msgEl = document.getElementById('bprog-msg');
        if (statusEl) statusEl.textContent = '✅ 完成';
        if (msgEl) msgEl.textContent = mode === 'create' ? '容器已创建' : '恢复完成';
        toast((mode === 'create' ? '容器 ' : '恢复 ') + newname + ' 完成', 'success');
        closeRestoreProgress();
        loadContainers();
        return;
      }
      restoreFailCount++;
      if (restoreFailCount >= 10) {
        const statusEl = document.getElementById('bprog-status');
        const msgEl = document.getElementById('bprog-msg');
        if (statusEl) statusEl.textContent = '⚠ 任务已过期';
        if (msgEl) msgEl.textContent = '任务已完成或已失效';
        if (bar) bar.style.width = '0%';
        if (pctEl) pctEl.textContent = '—';
        closeRestoreProgress();
        return;
      }
      restorePollTimer = setTimeout(poll, 2000);
    });
  };
  restorePollTimer = setTimeout(poll, 1000);
}

async function restoreBackup(file) {
  promptInput('从备份恢复', `从 ${esc(file)} 恢复到哪个容器名？`, currentContainer + '-restored', async (newname) => {
    if (!newname) { toast('请输入容器名', 'warning'); return; }
    showRestoreProgressModal(file, newname, 'restore');
    try {
      await lxc('/' + encodeURIComponent(currentContainer) + '/backup/' + encodeURIComponent(file) + '/restore', 'POST', { newname });
      // 轮询由 showRestoreProgressModal 启动，后端返回 202 后才开始；列表立即显示“恢复中”
      loadContainers(true);
    } catch(e) {
      closeRestoreProgress();
      toast('恢复失败: ' + e.message, 'error');
    }
  });
}
async function deleteBackup(file) {
  confirm(`确定要删除备份 ${esc(file)} 吗？`, async () => {
    try {
      await lxc(`/${encodeURIComponent(currentContainer)}/backup/${encodeURIComponent(file)}`, 'DELETE');
      toast('备份已删除', 'success');
      showDetailTab('backups');
    } catch(e) { toast('删除失败: ' + e.message, 'error'); }
  });
}

function closeModal() {
  if (!detailOpen) return;
  closeContainerMenu();
  document.getElementById('container-modal').classList.remove('active');
  document.getElementById('modal-content').replaceChildren();
  detailOpen = false;
  currentContainer = '';
  detailContainer = null;
  if (detailFocus?.isConnected) detailFocus.focus({ preventScroll: true });
  detailFocus = null;
  syncMetricsView();
}

// ═══════════ CREATE CONTAINER ═══════════
async function switchCreateTab(tab) {
  activeCreateTab = tab;
  document.querySelectorAll('.create-tab').forEach(b => b.classList.toggle('active', b.dataset.createTab === tab));
  document.querySelectorAll('.create-section').forEach(s => s.classList.toggle('active', s.id === `create-${tab}`));
  if (tab === 'clone') await refreshCloneSelects();
  else if (tab === 'snapshot') await refreshSnapshotSelects();
  else if (tab === 'backup') await refreshBackupSelects();
  else if (tab === 'template') await refreshTemplateSelect();
  else if (tab === 'local') await refreshLocalTemplateSelect();
}

async function refreshCreateSelects() { refreshTemplateSelect(); }

async function refreshTemplateSelect() {
  try {
    const r = await lxc('/templates');
    const sel = document.getElementById('ct-template');
    const tpls = r.data || [];
    sel.innerHTML = '<option value="">选择模板...</option>' +
      tpls.map(t => {
        const note = t.note ? ' ' + t.note : '';
        const available = t.available !== false;
        return `<option value="${esc(t.name)}" ${!available ? 'disabled style="color:#999"' : ''}>${esc(t.os)} ${esc(t.release || '')}${note}</option>`;
      }).join('');
    document.getElementById('ct-release').innerHTML = '<option value="">— 先选发行版 —</option>';
  } catch(e) {}
}
async function refreshCloneSelects() {
  try {
    const sel = document.getElementById('clone-source');
    sel.innerHTML = '<option value="">选择容器...</option>' +
      containers.map(c => `<option value="${esc(c.name)}">${esc(c.name)} (${fmtState(c.state)})</option>`).join('');
  } catch(e) {}
}
async function refreshSnapshotSelects() {
  try {
    const sel = document.getElementById('snap-source');
    sel.innerHTML = '<option value="">选择容器...</option>' +
      containers.filter(c => c.snapshots > 0).map(c => `<option value="${esc(c.name)}">${esc(c.name)} (${c.snapshots} 快照)</option>`).join('');
  } catch(e) {}
}
async function refreshBackupSelects() {
  await loadBackupList();
}

async function loadSnapshotList() {
  const src = document.getElementById('snap-source').value;
  const sel = document.getElementById('snap-select');
  if (!src) { sel.innerHTML = '<option value="">先选择容器...</option>'; return; }
  try {
    const r = await lxc(`/${encodeURIComponent(src)}/snapshots`);
    sel.innerHTML = (r.data || []).length === 0
      ? '<option value="">该容器无快照</option>'
      : (r.data || []).map(s => `<option value="${esc(s.name)}">${esc(s.name)}</option>`).join('');
  } catch(e) { sel.innerHTML = '<option value="">加载失败</option>'; }
}
async function loadBackupList() {
  const sel = document.getElementById('backup-select');
  const info = document.getElementById('backup-info');
  try {
    const r = await sys('/backups');
    const backups = r.data || [];
    if (backups.length === 0) {
      sel.innerHTML = '<option value="">无备份文件</option>';
      info.textContent = '';
      return;
    }
    sel.innerHTML = backups.map(b => {
      const label = `${b.filename} (${fmtBytes(b.size)}) — 来自 ${b.container}`;
      return `<option value="${esc(b.filename)}" data-container="${esc(b.container)}">${esc(label)}</option>`;
    }).join('');
    // 自动填入建议的恢复名（从第一个备份解析）
    if (backups.length > 0) {
      const first = backups[0];
      const suggested = first.container + '-restored';
      document.getElementById('backup-new-name').value = suggested;
      info.textContent = `来自容器: ${first.container} | 时间: ${first.created_at}`;
    }
  } catch(e) {
    sel.innerHTML = '<option value="">加载失败</option>';
    info.textContent = '';
  }
}

async function handleCreateFromTemplate(e) {
  e.preventDefault();
  const data = {
    name: document.getElementById('ct-name').value.trim(),
    template: document.getElementById('ct-template').value,
    release: document.getElementById('ct-release').value.trim(),
    arch: document.getElementById('ct-arch').value,
    autostart: document.getElementById('ct-autostart').checked,
    container_order: parseInt(document.getElementById('ct-order').value) || 0,
    network_type: document.getElementById('ct-network_type').value,
    ipv4_address: (document.getElementById('ct-ipv4')?.value || '').trim(),
    ipv4_gateway: (document.getElementById('ct-gateway')?.value || '').trim(),
    ipv6_address: (document.getElementById('ct-ipv6')?.value || '').trim(),
    ipv6_gateway: (document.getElementById('ct-ipv6_gw')?.value || '').trim(),
  };
  if (!data.name) { toast('请输入容器名称', 'warning'); return; }
  if (!data.template) { toast('请选择模板', 'warning'); return; }
  toast('正在创建容器...', 'info');
  try {
    await lxc('/create', 'POST', data);
    toast(`容器 ${data.name} 创建成功`, 'success');
    switchTab('containers');
    pollContainerIP(data.name);
    document.getElementById('ct-name').value = '';
  } catch(e) { toast('创建失败: ' + e.message, 'error'); }
}

async function handleClone(e) {
  e.preventDefault();
  const source = document.getElementById('clone-source').value;
  const name = document.getElementById('clone-name').value.trim();
  if (!source || !name) { toast('请填写完整信息', 'warning'); return; }
  toast('正在克隆容器...', 'info');
  try {
    await lxc('/create/copy', 'POST', { name, source, network_type: document.getElementById('clone-network_type').value });
    toast(`容器 ${source} 已克隆为 ${name}`, 'success');
    switchTab('containers');
    pollContainerIP(name);
  } catch(e) { toast('克隆失败: ' + e.message, 'error'); }
}

async function handleCreateFromSnapshot(e) {
  e.preventDefault();
  const source = document.getElementById('snap-source').value;
  const snapshot = document.getElementById('snap-select').value;
  const name = document.getElementById('snap-new-name').value.trim();
  if (!source || !snapshot || !name) { toast('请填写完整信息', 'warning'); return; }
  toast('正在从快照创建容器...', 'info');
  try {
    await lxc('/create/from-snapshot', 'POST', { name, source, snapshot, network_type: document.getElementById('snap-network_type').value });
    toast(`已从 ${source}/${snapshot} 创建 ${name}`, 'success');
    switchTab('containers');
    pollContainerIP(name);
  } catch(e) { toast('创建失败: ' + e.message, 'error'); }
}

async function handleCreateFromBackup(e) {
  e.preventDefault();
  const backup_name = document.getElementById('backup-select').value;
  const name = document.getElementById('backup-new-name').value.trim();
  if (!backup_name || !name) { toast('请选择备份并填写新容器名', 'warning'); return; }
  if (!/^[a-zA-Z0-9][-a-zA-Z0-9_.]*$/.test(name)) { toast('容器名称只能包含字母、数字、点、减号、下划线，且以字母或数字开头', 'warning'); return; }
  showRestoreProgressModal(backup_name, name, 'create');
  try {
    await lxc('/create/from-backup', 'POST', { name, backup_name, network_type: document.getElementById('backup-network_type').value });
    // 轮询由 showRestoreProgressModal 启动，后端返回 202 后才开始；列表立即显示占位条目
    loadContainers(true);
  } catch(e) {
    closeRestoreProgress();
    toast('创建失败: ' + e.message, 'error');
  }
}

// ═══════════ TEMPLATES ═══════════
async function loadTemplates() {
  const grid = document.getElementById('template-grid');
  try {
    const r = await lxc('/templates');
    const tpls = r.data || [];
    if (tpls.length === 0) {
      grid.innerHTML = '<div class="empty-state"><p>未找到可用模板</p></div>'; return;
    }
    // Group by distro
    const distros = [...new Set(tpls.map(t => t.name.split('/')[0]))];
    grid.innerHTML = distros.map(distro => `
      <div class="template-card">
        <div class="template-name">${esc(distro)}</div>
        <div class="template-info">点击选择版本</div>
        <button class="btn btn-sm btn-primary" onclick="openVersionsModal('${jsEscape(distro)}')">版本</button>
      </div>`).join('');
  } catch(e) {
    grid.innerHTML = `<div class="empty-state"><p>加载失败: ${esc(e.message)}</p></div>`;
  }
}

async function handleTemplateChange(distro) {
  const releaseSel = document.getElementById('ct-release');
  releaseSel.innerHTML = '<option value="">加载中...</option>';
  if (!distro) {
    releaseSel.innerHTML = '<option value="">— 先选发行版 —</option>';
    return;
  }
  try {
    const r = await lxc(`/templates/${encodeURIComponent(distro)}/versions`);
    const versions = r.data || [];
    const releases = [...new Set(versions.map(v => v.release))];
    releaseSel.innerHTML = '<option value="">选择版本...</option>' +
      releases.map(rel => `<option value="${esc(rel)}">${esc(rel)}</option>`).join('');
  } catch(e) {
    releaseSel.innerHTML = '<option value="">加载失败</option>';
  }
}

async function openVersionsModal(distro) {
  document.getElementById('versions-title').textContent = `${distro} — 选择版本`;
  document.getElementById('versions-list').innerHTML = '';
  document.getElementById('versions-loading').style.display = 'block';
  document.getElementById('versions-modal').classList.add('active');
  try {
    const r = await lxc(`/templates/${encodeURIComponent(distro)}/versions`);
    const versions = r.data || [];
    document.getElementById('versions-loading').style.display = 'none';
    if (versions.length === 0) {
      document.getElementById('versions-list').innerHTML = '<p class="info-text">未找到可用版本</p>';
      return;
    }
    document.getElementById('versions-list').innerHTML = versions.map(v => {
      const cached = v.cached;
      const date = v.build_date ? new Date(v.build_date).toLocaleDateString('zh-CN') : '-';
      const variant = v.variant !== 'default' ? v.variant : '';
      const releaseLabel = variant ? `${v.release} (${variant})` : v.release;
      return `<div class="version-item">
        <div class="version-info">
          <div class="version-release">${esc(releaseLabel)}</div>
          <div class="version-meta">架构: ${esc(v.arch)} · 构建: ${esc(date)}</div>
        </div>
        <div class="version-actions">
          ${cached
            ? `<button class="btn btn-sm btn-success" onclick="createFromVersion('${jsEscape(distro)}','${jsEscape(v.release)}','${jsEscape(v.arch)}','${jsEscape(variant)}')">创建容器</button>`
            : `<button class="btn btn-sm btn-primary" onclick="downloadVersion('${jsEscape(distro)}','${jsEscape(v.release)}','${jsEscape(v.arch)}','${jsEscape(variant)}')">下载</button>`
          }
        </div>
      </div>`;
    }).join('');
  } catch(e) {
    document.getElementById('versions-loading').style.display = 'none';
    document.getElementById('versions-list').innerHTML = `<p class="error-text">加载失败: ${esc(e.message)}</p>`;
  }
}

function closeVersionsModal() {
  document.getElementById('versions-modal').classList.remove('active');
}

function createFromVersion(distro, release, arch, variant) {
  closeVersionsModal();
  switchTab('create');
  // lxc-download 创建已废弃，跳转到本地模板 tab 并提示用户
  switchCreateTab('local');
  toast(`已选择发行版: ${distro}/${release} (${arch})，请使用本地模板或工具栏创建`, 'info');
}

async function downloadVersion(distro, release, arch, variant) {
  toast(`正在下载 ${distro}/${release}/${arch}...`, 'info');
  try {
    await lxc('/cache/fetch', 'POST', { distro, release, arch });
    toast(`下载成功: ${distro}/${release}/${arch}`, 'success');
    // Refresh the versions modal
    openVersionsModal(distro);
  } catch(e) { toast(`下载失败: ${e.message}`, 'error'); }
}

function selectTemplate(name) {
  switchTab('create');
  switchCreateTab('local');
  const sel = document.getElementById('ct-template');
  if ([...sel.options].some(o => o.value === name)) sel.value = name;
  toast(`已选择模板: ${name}`, 'info');
}

// ═══════════ SETTINGS ═══════════
async function loadSettings() {
  document.getElementById('settings-loading').style.display = 'block';
  document.getElementById('settings-form').style.display = 'none';
  try {
    // 分别请求各接口，避免单个接口失败阻塞整个设置页加载
    let s = {}, ifacesData = [], zfsPoolsData = [];
    try { const r = await sys('/settings'); s = r.data || {}; loadedSettings = s; } catch(e) { console.warn('加载设置失败:', e); }
    try { const r = await sys('/interfaces'); ifacesData = r.data || []; } catch(e) { console.warn('加载网卡列表失败:', e); }
    try { const r = await sys('/zfs/pools'); zfsPoolsData = r.data || []; } catch(e) { console.warn('加载存储卷列表失败:', e); }

    document.getElementById('stg-lxc-mirror').value = s.lxc_mirror || 'https://images.linuxcontainers.org';
    document.getElementById('stg-backup-keep').value = s.backup_keep || 7;
    document.getElementById('stg-backup-compression').value = s.backup_compression || 6;
    document.getElementById('stg-backup-threads').value = s.backup_threads || 4;
    document.getElementById('stg-backup-snapshot').checked = s.backup_use_snapshot === 'true';
    configureStoragePicker('stg', zfsPoolsData, s);
    document.getElementById('settings-loading').style.display = 'none';
    document.getElementById('settings-form').style.display = 'block';
    refreshMigrateResumeBanner();
  } catch(e) {
    document.getElementById('settings-loading').innerHTML = `<p>加载设置失败: ${esc(e.message)}</p>`;
  }
}

function defaultStoragePaths(mountpoint) {
  const lxc_path = mountpoint.replace(/\/+$/, '') + '/1000/lxc';
  return { lxc_path, backup_path: lxc_path + '/bak', cache_dir: lxc_path + '/template' };
}

function configureStoragePicker(prefix, pools, saved = {}) {
  const sel = document.getElementById(prefix + '-zfs-pool');
  const fields = {
    lxc_path: document.getElementById(prefix + '-path'),
    backup_path: document.getElementById(prefix + '-backup-path'),
    cache_dir: document.getElementById(prefix + '-cache'),
  };
  const wizardSave = prefix === 'wiz' ? document.getElementById('wiz-save-btn') : null;
  const volumes = new Map(pools.map(p => [p.name, p]));
  const savedPath = saved.lxc_path || saved.default_path;
  const savedPool = saved.zfs_pool || pools.find(p => savedPath?.startsWith(p.mountpoint.replace(/\/+$/, '') + '/'))?.name || '';
  const options = pools.map(p => new Option(`${p.mountpoint} · ${p.name} · ${p.size}`, p.name));
  if (savedPool && !volumes.has(savedPool)) options.unshift(new Option(`${savedPool}（当前配置，未检测到）`, savedPool));
  if (!savedPool) options.unshift(new Option(pools.length ? '请选择存储卷' : '未检测到 btrfs 存储卷', ''));
  sel.replaceChildren(...options);
  sel.value = savedPool || (wizardSave && pools.length === 1 ? pools[0].name : '');

  const pathsFor = pool => volumes.has(pool) ? defaultStoragePaths(volumes.get(pool).mountpoint) : {};
  let selectedPool = sel.value;
  const fill = values => {
    for (const [key, input] of Object.entries(fields)) input.value = values[key] || '';
    if (wizardSave) wizardSave.disabled = !volumes.has(sel.value);
  };
  const configured = Object.fromEntries(Object.keys(fields).map(k => [k, saved[k]]).filter(([, v]) => v));
  if (savedPath) configured.lxc_path = savedPath;
  fill({ ...pathsFor(selectedPool), ...configured });

  sel.onchange = () => {
    // 旧默认值按当前 LXC 容器路径推导（与后端 <lxc_path>/bak 一致）；
    // 备份/模板路径只有仍是旧默认值（或为空）时才换成新存储卷的默认值，用户改过的保留
    const oldLxc = normPath(fields.lxc_path.value);
    const oldDefaults = oldLxc ? { backup_path: oldLxc + '/bak', cache_dir: oldLxc + '/template' } : {};
    const next = pathsFor(sel.value);
    const values = { lxc_path: next.lxc_path || '' };
    for (const key of ['backup_path', 'cache_dir']) {
      const cur = normPath(fields[key].value);
      values[key] = (!cur || cur === oldDefaults[key]) ? (next[key] || '') : fields[key].value;
    }
    selectedPool = sel.value;
    fill(values);
  };
}

// 去掉首尾空白、重复斜杠与末尾斜杠，用于比较路径
function normPath(p) {
  const s = String(p || '').trim().replace(/\/{2,}/g, '/');
  return s.length > 1 ? s.replace(/\/+$/, '') : s;
}

async function handleSaveSettings(e) {
  e.preventDefault();
  const data = {
    lxc_path: document.getElementById('stg-path').value,
    cache_dir: document.getElementById('stg-cache').value.trim(),
    zfs_pool: document.getElementById('stg-zfs-pool').value,
    lxc_mirror: document.getElementById('stg-lxc-mirror').value,
    backup_path: document.getElementById('stg-backup-path').value.trim(),
    backup_keep: document.getElementById('stg-backup-keep').value,
    backup_compression: document.getElementById('stg-backup-compression').value,
    backup_threads: document.getElementById('stg-backup-threads').value,
    backup_use_snapshot: document.getElementById('stg-backup-snapshot').checked ? 'true' : 'false',
  };
  const oldBackup = normPath(loadedSettings && loadedSettings.backup_path);
  const save = async () => {
    try {
      const r = await sys('/settings', 'PUT', data);
      toast('设置已保存', 'success');
      loadSettings();
      return r.data || {};
    } catch(e) { toast('保存失败: ' + e.message, 'error'); return null; }
  };
  if (!oldBackup || oldBackup === normPath(data.backup_path)) { await save(); return; }

  // 备份路径变了：旧路径下有备份时询问是否迁移
  let summary = null;
  try { summary = (await sys('/backups/summary?path=' + encodeURIComponent(oldBackup))).data; }
  catch(e) { console.warn('统计旧备份失败:', e); }
  if (!summary || !summary.count) { await save(); return; }
  confirm(`旧备份路径 ${oldBackup} 下有 ${summary.count} 份备份（${fmtBytes(summary.size)}）。是否迁移到新路径 ${normPath(data.backup_path)}？`
    + '选择“不迁移”则旧备份留在原处，界面将看不到它们。', async () => {
    const saved = await save();
    if (!saved) return;
    startBackupMigration(oldBackup, saved.backup_path || data.backup_path);
  }, {
    title: '迁移旧备份', action: '迁移', danger: false,
    extra: { label: '不迁移', cb: () => { save(); } },
  });
}

// ═══════════ BACKUP MIGRATION ═══════════
let backupMigrateTimer = null;
let interruptedMigration = null;  // 上次被后端重启中断的迁移记录（来自 /backups/migrate/progress）

// 设置页：存在被中断的迁移且旧路径下仍有备份时，显示「继续迁移 / 忽略」提示条
async function refreshMigrateResumeBanner() {
  const box = document.getElementById('stg-migrate-resume');
  if (!box) return;
  let t = null;
  try { t = (await sys('/backups/migrate/progress')).data || {}; } catch(e) { console.warn('读取迁移记录失败:', e); }
  interruptedMigration = (t && t.status === 'interrupted' && t.from && (t.remaining || 0) > 0) ? t : null;
  box.hidden = !interruptedMigration;
  if (!interruptedMigration) return;
  document.getElementById('stg-migrate-resume-text').textContent =
    `上次备份迁移未完成：${t.from} → ${t.to || '（未知）'}，剩余 ${t.remaining} 份`;
}

function resumeBackupMigration() {
  const t = interruptedMigration;
  if (!t) return;
  const current = normPath(t.current_backup_path || (loadedSettings && loadedSettings.backup_path));
  if (!current) { toast('当前没有设置备份路径', 'error'); return; }
  if (normPath(t.to) === current) { startBackupMigration(t.from, current); return; }
  confirm(`上次迁移的目标是 ${t.to || '（未知）'}，但当前备份路径已改为 ${current}。`
    + `继续迁移将把 ${t.from} 下剩余的 ${t.remaining} 份备份迁移到当前路径 ${current}。是否以当前路径为准继续？`,
    () => startBackupMigration(t.from, current),
    { title: '继续迁移备份', action: '以当前路径为准继续', danger: false });
}

async function dismissBackupMigration() {
  try {
    await sys('/backups/migrate', 'DELETE');
    toast('已忽略未完成的迁移记录（旧备份仍保留在原处）', 'info');
  } catch(e) { toast('操作失败: ' + e.message, 'error'); }
  refreshMigrateResumeBanner();
}
async function startBackupMigration(from, to) {
  try {
    await sys('/backups/migrate', 'POST', { from, to });
  } catch(e) {
    // 409：已有迁移在跑，直接打开进度看；其他错误不打开
    if (!/进行中/.test(e.message)) { toast('迁移启动失败: ' + e.message, 'error'); return; }
    toast(e.message, 'warning');
  }
  refreshMigrateResumeBanner();
  openBackupMigrateModal();
}

function openBackupMigrateModal() {
  let m = document.getElementById('backup-migrate-modal');
  if (!m) {
    m = document.createElement('div');
    m.id = 'backup-migrate-modal';
    m.className = 'modal';
    m.innerHTML = `
      <div class="modal-content" style="max-width:520px" role="dialog" aria-modal="true" aria-labelledby="bmig-title">
        <div class="modal-header">
          <h3 id="bmig-title">迁移备份…</h3>
          <button type="button" class="modal-close" aria-label="关闭" onclick="closeBackupMigrateModal()">×</button>
        </div>
        <div class="modal-body">
          <div class="backup-progress-info">
            <div class="progress-label">
              <span id="bmig-status">正在准备...</span>
              <span id="bmig-pct">0%</span>
            </div>
            <div class="progress-bar-container">
              <div id="bmig-bar" class="progress-bar" style="width:0%"></div>
            </div>
            <div class="progress-details">
              <span id="bmig-count">0 / 0</span>
              <span id="bmig-bytes">—</span>
            </div>
            <div class="progress-details secondary">
              <span id="bmig-current"></span>
            </div>
            <div id="bmig-report" class="help-text" style="margin-top:10px;max-height:30vh;overflow:auto"></div>
          </div>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn btn-secondary" id="bmig-close" onclick="closeBackupMigrateModal()">后台运行</button>
        </div>
      </div>`;
    document.body.appendChild(m);
  }
  document.getElementById('bmig-title').textContent = '迁移备份…';
  document.getElementById('bmig-report').innerHTML = '';
  document.getElementById('bmig-close').textContent = '后台运行';
  m.classList.add('active');
  if (backupMigrateTimer) clearTimeout(backupMigrateTimer);
  pollBackupMigrate();
}

function closeBackupMigrateModal() {
  if (backupMigrateTimer) { clearTimeout(backupMigrateTimer); backupMigrateTimer = null; }
  const m = document.getElementById('backup-migrate-modal');
  if (m) m.classList.remove('active');
}

async function pollBackupMigrate() {
  backupMigrateTimer = null;
  const m = document.getElementById('backup-migrate-modal');
  if (!m || !m.classList.contains('active')) return;
  let t = null;
  try { t = (await sys('/backups/migrate/progress')).data || {}; }
  catch(e) { document.getElementById('bmig-status').textContent = '读取进度失败: ' + e.message + '（稍后重试）'; }
  if (t) {
    const total = t.total || 0, done = t.done || 0;
    const tb = t.total_bytes || 0, db = t.done_bytes || 0;
    const pct = tb > 0 ? Math.min(100, Math.round(db / tb * 100)) : (total > 0 ? Math.round(done / total * 100) : 0);
    document.getElementById('bmig-bar').style.width = pct + '%';
    document.getElementById('bmig-pct').textContent = pct + '%';
    document.getElementById('bmig-count').textContent = `${done} / ${total} 份`;
    document.getElementById('bmig-bytes').textContent = `${fmtBytes(db)} / ${fmtBytes(tb)}`;
    document.getElementById('bmig-current').textContent = t.current ? '当前：' + t.current : '';
    document.getElementById('bmig-status').textContent = t.msg || t.status || '';
    if (t.status === 'done' || t.status === 'error' || t.status === 'idle' || t.status === 'interrupted') {
      document.getElementById('bmig-title').textContent = t.status === 'idle' ? '迁移备份' : '迁移结束';
      document.getElementById('bmig-close').textContent = '关闭';
      const skipped = t.skipped || [], failed = t.failed || [];
      const lines = [];
      if (t.status !== 'idle' && (t.total !== undefined)) {
        lines.push(`<div>成功 ${esc(String(t.moved || 0))}、跳过 ${esc(String(skipped.length))}、失败 ${esc(String(failed.length))}</div>`);
      }
      for (const f of failed) lines.push(`<div>✗ ${esc(f.file || '')}：${esc(f.reason || '')}（源文件已保留）</div>`);
      for (const f of skipped) lines.push(`<div>– ${esc(f.file || '')}：${esc(f.reason || '')}（旧文件仍在 ${esc(t.from || '旧路径')}）</div>`);
      document.getElementById('bmig-report').innerHTML = lines.join('');
      if (t.status === 'done') toast(t.msg || '备份迁移完成', 'success');
      else if (t.status === 'error' || t.status === 'interrupted') toast(t.msg || '备份迁移有失败项', 'error');
      if (t.status !== 'idle') {
        if (document.getElementById('backup-select')) loadBackupList().catch(() => {});
      }
      refreshMigrateResumeBanner();
      return;
    }
  }
  backupMigrateTimer = setTimeout(pollBackupMigrate, 1000);
}

function factoryReset() {
  confirm('确定要恢复出厂设置吗？此操作将删除所有配置，刷新后进入首次运行向导。', async () => {
    try {
      await sys('/settings', 'DELETE');
      toast('已恢复出厂设置，即将重新加载...', 'success');
      // 用 pathname 跳转避免浏览器缓存直接走 cache
      setTimeout(() => { window.location.href = window.location.pathname; }, 1500);
    } catch(e) { toast('重置失败: ' + e.message, 'error'); }
  });
}

// ═══════════ SETUP WIZARD ═══════════
function showSetupWizard() {
  const wizard = document.getElementById('setup-wizard');
  if (!wizard) return;
  wizard.querySelector('#wiz-path').value = '';
  wizard.querySelector('#wiz-backup-path').value = '';
  wizard.querySelector('#wiz-cache').value = '';
  wizard.querySelector('#wiz-save-btn').disabled = true;
  wizard.querySelector('#wiz-lxc-mirror').value = 'https://mirrors.tuna.tsinghua.edu.cn/lxc-images';
  loadWizardPools();
  wizard.classList.add('active');
  wizard.querySelector('#wiz-zfs-pool').focus({ preventScroll: true });
}

async function loadWizardPools() {
  try {
    const r = await sys('/zfs/pools');
    configureStoragePicker('wiz', r.data || []);
  } catch(e) {
    const sel = document.getElementById('wiz-zfs-pool');
    if (sel) sel.innerHTML = '<option value="">加载失败</option>';
  }
}

async function handleSaveWizardSettings(e) {
  e.preventDefault();
  const btn = document.getElementById('wiz-save-btn');
  btn.disabled = true;
  btn.textContent = '保存中...';
  const data = {
    lxc_path: document.getElementById('wiz-path').value,
    cache_dir: document.getElementById('wiz-cache').value.trim(),
    zfs_pool: document.getElementById('wiz-zfs-pool').value,
    lxc_mirror: document.getElementById('wiz-lxc-mirror').value,
    backup_path: document.getElementById('wiz-backup-path').value.trim(),
    backup_keep: '7',
    backup_compression: '6',
    backup_threads: '4',
    backup_use_snapshot: 'false',
  };
  try {
    await sys('/settings', 'PUT', data);
    toast('设置已保存', 'success');
    // Close wizard
    document.getElementById('setup-wizard').classList.remove('active');
    // Now load the actual dashboard and start auto-refresh
    loadDashboard();
    startAutoRefresh();
  } catch(e) {
    toast('保存失败: ' + e.message, 'error');
    btn.disabled = false;
    btn.textContent = '保存并开始使用';
  }
}

// ═══════════ Refresh All ═══════════
function refreshAll() {
  const active = document.querySelector('.tab-content.active');
  if (active) {
    const id = active.id;
    if (id === 'tab-containers') return refreshContainerPage();
    else if (id === 'tab-dashboard') loadDashboard();
    else if (id === 'tab-templates') { loadProxmoxTemplates(); loadCachedTemplates(); }
    else if (id === 'tab-settings') loadSettings();
    else if (id === 'tab-logs') loadLogs();
  }
  toast('已刷新', 'success');
}

// ═══════════ Proxmox Template Functions ═══════════
function showProxmoxTemplates() {
  if (proxmoxLoaded && proxmoxData) {
    document.getElementById('proxmox-loading').style.display = 'none';
    renderProxmoxGrid(proxmoxData);
    return;
  }
  loadProxmoxTemplates();
}

async function loadProxmoxTemplates() {
  const grid = document.getElementById('proxmox-grid');
  const loading = document.getElementById('proxmox-loading');
  if (!grid) return;
  proxmoxLoaded = false;
  proxmoxData = null;
  loading.style.display = '';
  grid.innerHTML = '';
  try {
    const r = await sys('/templates/proxmox');
    const tpls = r.data || [];
    loading.style.display = 'none';
    proxmoxLoaded = true;
    proxmoxData = tpls;
    renderProxmoxGrid(tpls);
  } catch(e) {
    loading.style.display = 'none';
    proxmoxLoaded = true;
    proxmoxData = [];
    grid.innerHTML = `<div class="empty-state"><p>加载失败: ${esc(e.message)}</p></div>`;
  }
}

function renderProxmoxGrid(tpls) {
  const grid = document.getElementById('proxmox-grid');
  if (!grid) return;
  if (tpls.length === 0) {
    grid.innerHTML = '<div class="empty-state"><p>未获取到模板列表</p></div>'; return;
  }
  grid.innerHTML = tpls.map(t => {
    const cached = t.cached ? '<span class="badge" style="background:#2ea043">已缓存</span>' : '';
    return `<div class="template-card">
      <div class="template-name">${esc(t.package)} ${cached}</div>
      <div class="template-info">${esc(t.os)} ${t.version ? 'v'+esc(t.version) : ''} | ${esc(t.arch)}</div>
      <div class="template-info" style="font-size:12px;color:#888">${esc(t.description)}</div>
      <div class="template-actions">
        ${t.cached
          ? `<button class="btn btn-sm btn-primary" onclick="createFromProxmox('${jsEscape(t.tar_file)}')">创建容器</button>`
          : `<button class="btn btn-sm btn-primary" onclick="downloadProxmoxTemplate('${jsEscape(t.tar_url)}','${jsEscape(t.tar_file)}')">下载</button>`}
      </div>
    </div>`;
  }).join('');
}

async function downloadProxmoxTemplate(url, file) {
  toast('开始下载...', 'info');
  try {
    await sys('/templates/proxmox/download', 'POST', { url, file });
    toast('下载完成', 'success');
    proxmoxLoaded = false; proxmoxData = null;
    cacheLoaded = false; cacheData = null;
    loadProxmoxTemplates();
    loadCachedTemplates();
  } catch(e) { toast('下载失败: ' + e.message, 'error'); }
}

// ── Cached Templates ──
function showCachedTemplates() {
  if (cacheLoaded && cacheData) {
    document.getElementById('cache-loading').style.display = 'none';
    renderCachedGrid(cacheData);
    return;
  }
  loadCachedTemplates();
}

async function loadCachedTemplates() {
  const list = document.getElementById('cache-list');
  const loading = document.getElementById('cache-loading');
  if (!list) return;
  cacheLoaded = false; cacheData = null;
  loading.style.display = '';
  try {
    const r = await sys('/templates/cached');
    const items = r.data || [];
    loading.style.display = 'none';
    cacheLoaded = true; cacheData = items;
    renderCachedGrid(items);
  } catch(e) {
    loading.style.display = 'none';
    cacheLoaded = true; cacheData = [];
    list.innerHTML = `<div class="empty-state"><p>加载失败: ${esc(e.message)}</p></div>`;
  }
}

function renderCachedGrid(items) {
  const list = document.getElementById('cache-list');
  if (!list) return;
  if (items.length === 0) {
    list.innerHTML = '<div class="empty-state"><p>暂无缓存模板</p></div>'; return;
  }
  list.innerHTML = items.map(i => {
    const base = (i.file || '').replace(/\.tar\.(gz|xz|zst)$/i, '');
    return `<div class="template-card">
      <div class="template-name" title="${esc(i.file)}">${esc(base)}</div>
      <div class="template-info">${esc(i.arch || '')} | ${fmtBytes(i.size)}</div>
      <div class="template-info" style="font-size:12px;color:var(--text-dim)">${esc(i.file)}</div>
      <div class="template-actions">
        <button class="btn btn-sm btn-primary" onclick="createFromProxmox('${jsEscape(i.file)}')">创建容器</button>
      </div>
    </div>`;
  }).join('');
}

async function createFromProxmox(file) {
  switchTab('create');
  switchCreateTab('local');
  try {
    const r = await sys('/templates/cached');
    const items = r.data || [];
    const sel = document.getElementById('cl-template');
    if (sel) {
      sel.innerHTML = '<option value="">选择模板文件...</option>' +
        items.map(i => `<option value="${esc(i.file)}">${esc(i.file)} (${fmtBytes(i.size)})</option>`).join('');
      sel.value = file;
    }
  } catch(e) {
    toast('加载模板列表失败: ' + e.message, 'error');
  }
}

async function refreshLocalTemplateSelect() {
  const sel = document.getElementById('cl-template');
  if (!sel) return;
  if (!document.getElementById('cl-dev-gpu')) renderDeviceOptions('cl-devices', 'cl', {}, false);
  try {
    const r = await sys('/templates/cached');
    const items = r.data || [];
    if (items.length === 0) {
      sel.innerHTML = '<option value="">暂无缓存模板，请先在模板页下载</option>';
      return;
    }
    sel.innerHTML = '<option value="">选择模板文件...</option>' +
      items.map(i => `<option value="${esc(i.file)}">${esc(i.file)} (${fmtBytes(i.size)})</option>`).join('');
  } catch(e) {
    sel.innerHTML = '<option value="">加载失败</option>';
  }
}

async function handleCreateFromLocal(e) {
  e.preventDefault();
  const g = id => document.getElementById(id);
  const val = id => (g(id)?.value || '').trim();
  const num = id => { const v = val(id); return v === '' ? null : Number(v); };

  const name = val('cl-name');
  const tmpl = val('cl-template');
  const autostart = g('cl-autostart').checked;
  if (!name) { toast('请输入容器名称', 'warning'); return; }
  if (!tmpl) { toast('请选择模板文件', 'warning'); return; }

  const netType = val('cl-network_type') || 'bridge';
  const v4mode = val('cl-ipv4-mode') || 'dhcp';
  const v6mode = val('cl-ipv6-mode') || 'slaac';
  const ipv4 = v4mode === 'static' ? val('cl-ipv4') : '';
  const ipv6 = v6mode === 'static' ? val('cl-ipv6') : '';
  if (v4mode === 'static' && !ipv4) { toast('静态 IPv4 需要填写地址（含掩码）', 'warning'); return; }
  if (v6mode === 'static' && !ipv6) { toast('静态 IPv6 需要填写地址（含前缀长度）', 'warning'); return; }

  const pwd = val('cl-root-password');
  const pwd2 = val('cl-root-password2');
  if (pwd && pwd !== pwd2) { toast('两次输入的密码不一致', 'warning'); return; }
  if (pwd && pwd.length < 6) { toast('密码至少 6 位', 'warning'); return; }

  const payload = {
    name, template_file: tmpl, autostart,
    root_password: pwd || null,
    ssh_public_key: val('cl-ssh-key') || null,
    environment: val('cl-environment') || null,
    hostname: val('cl-hostname') || null,
    network_type: netType,
    unprivileged: !!(document.getElementById('cl-unprivileged') || {}).checked,
    nesting: !!(document.getElementById('cl-nesting') || { checked: true }).checked,
    devices: readDeviceOptions('cl'),
    ipv4_mode: v4mode,
    ipv6_mode: v6mode,
    ipv4_address: ipv4 || null,
    ipv4_gateway: val('cl-gateway') || null,
    ipv6_address: ipv6 || null,
    ipv6_gateway: val('cl-ipv6_gw') || null,
    mac: val('cl-mac') || null,
    vlan: num('cl-vlan'),
    mtu: num('cl-mtu'),
    memory: num('cl-memory'),
    swap: num('cl-swap'),
    cores: num('cl-cores'),
    cpu_limit: num('cl-cpu-limit'),
    dns_domain: val('cl-dns-domain') || null,
    dns_servers: val('cl-dns') || null
  };

  toast('正在创建容器...', 'info');
  try {
    await lxc('/create/from-proxmox', 'POST', payload);
    toast(`容器 ${name} 创建成功`, 'success');
    switchTab('containers');
    pollContainerIP(name);
  } catch(err) { toast('创建失败: ' + err.message, 'error'); }
}

/* 从本地 .pub 文件读 SSH 公钥 */
function loadSshKeyFile(input) {
  const f = input.files && input.files[0];
  if (!f) return;
  const r = new FileReader();
  r.onload = () => {
    const ta = document.getElementById('cl-ssh-key');
    if (ta) ta.value = String(r.result || '').trim();
    toast('已载入 ' + f.name, 'success');
  };
  r.onerror = () => toast('读取文件失败', 'error');
  r.readAsText(f);
  input.value = '';
}

/* 仪表盘网络接口：只列物理网卡和带地址的网桥，虚拟接口给个数量 */
function renderIfaceSummary(list) {
  const arr = Array.isArray(list) ? list : [];
  const main = arr.filter(i => ['physical', 'bond', 'bridge'].includes(i.kind)
    && (((i.ipv4 || []).length) || ((i.ipv6 || []).length)));
  const other = arr.length - main.length;
  if (!main.length) return '-';
  const rows = main.map(i => {
    const bits = [esc(i.name)];
    if ((i.ipv4 || []).length) bits.push(esc(i.ipv4[0]));
    else if ((i.ipv6 || []).length) bits.push(esc(i.ipv6[0]));
    if (i.is_ovs) bits.push('OVS');
    return `<div class="iface-line">${bits.join(' · ')}</div>`;
  });
  if (other > 0) rows.push(`<div class="iface-line iface-dim">另有 ${other} 个虚拟接口</div>`);
  return rows.join('');
}

/* 按 IPv4/IPv6 模式显隐地址行 */
function syncCreateNetworkUI() {
  const v4 = document.getElementById('cl-ipv4-mode')?.value || 'dhcp';
  const v6 = document.getElementById('cl-ipv6-mode')?.value || 'slaac';
  const r4 = document.getElementById('cl-ipv4-row');
  const r6 = document.getElementById('cl-ipv6-row');
  if (r4) r4.style.display = v4 === 'static' ? '' : 'none';
  if (r6) r6.style.display = v6 === 'static' ? '' : 'none';
}
document.addEventListener('DOMContentLoaded', syncCreateNetworkUI);
if (document.readyState !== 'loading') syncCreateNetworkUI();

// ═══════════ Auto-refresh ═══════════
const AUTO_REFRESH_MS = 15000, TASK_REFRESH_MS = 3000;   // 有恢复/创建任务进行中时缩短到 3 秒
let autoRefreshMs = 0;
function hasRunningTask() { return containers.some(containerBusy); }
function startAutoRefresh(ms = hasRunningTask() ? TASK_REFRESH_MS : AUTO_REFRESH_MS) {
  if (autoRefresh) clearInterval(autoRefresh);
  autoRefreshMs = ms;
  autoRefresh = setInterval(() => {
    const busy = hasRunningTask();
    // 不刷新如果模态框、终端打开；详情面板打开时只在有任务进行中时刷新（更新头部进度）
    const modal = document.getElementById('modal');
    const terminal = document.getElementById('terminal-modal');
    if ((modal && modal.classList.contains('active')) ||
        (terminal && terminal.classList.contains('active')) ||
        (detailOpen && !busy)) return;
    const active = document.querySelector('.tab-content.active');
    if (!document.hidden && active && (active.id === 'tab-containers' || (busy && detailOpen))) loadContainers(true);
  }, ms);
}
function syncTaskRefresh() {
  if (!autoRefresh) return;   // 首次运行向导期间尚未启动自动刷新
  const want = hasRunningTask() ? TASK_REFRESH_MS : AUTO_REFRESH_MS;
  if (want !== autoRefreshMs) startAutoRefresh(want);
}

// ═══════════ Init ═══════════
document.addEventListener('DOMContentLoaded', async () => {
  // Check first-run status first
  try {
    const r = await sys('/first-run');
    if (r.data && r.data.first_run) {
      showSetupWizard();
      return; // Don't load dashboard or start auto-refresh yet
    }
  } catch(e) {
    // If first-run check fails, proceed normally
    console.warn('First-run check failed:', e);
  }
  loadDashboard();
  startAutoRefresh();
});
document.addEventListener('keydown', e => {
  const dialog = document.querySelector('.panel-dialog.active');
  if (dialog && e.key === 'Tab') {
    const controls = [...dialog.querySelectorAll('button:not(:disabled), select:not(:disabled), input:not(:disabled)')];
    const first = controls[0], last = controls.at(-1);
    const active = document.activeElement;
    if (controls.length && (!controls.includes(active) || (e.shiftKey ? active === first : active === last))) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
    }
    return;
  }
  if (e.key !== 'Escape') return;
  if (menuTrigger) closeContainerMenu(true);
  else if (document.getElementById('prompt-modal').classList.contains('active')) closePrompt();
  else if (document.getElementById('confirm-modal').classList.contains('active')) closeConfirm();
  else if (document.getElementById('lxc-upgrade-modal')?.classList.contains('active')) closeLxcUpgradeModal();
  else if (document.getElementById('backup-migrate-modal')?.classList.contains('active')) closeBackupMigrateModal();
  else if (document.getElementById('terminal-modal').classList.contains('active')) closeTerminal();
  else closeModal();
});

// ═══════════ LOGS ═══════════
async function loadLogs() {
  document.getElementById('log-loading').style.display = 'block';
  document.getElementById('log-content').style.display = 'none';
  try {
    const r = await sys('/logs');
    const el = document.getElementById('log-content');
    if (r.data && r.data.length > 0) {
      el.textContent = r.data.join('');
    } else {
      el.textContent = r.msg || '日志为空';
    }
    document.getElementById('log-loading').style.display = 'none';
    el.style.display = 'block';
    el.scrollTop = el.scrollHeight;
  } catch(e) {
    document.getElementById('log-loading').innerHTML = '<p style="color:red;">加载失败: ' + esc(e.message) + '</p>';
  }
}

// ═══════════ 主题切换 ═══════════
const THEME_ICONS = {
  // 当前是深色 → 显示太阳，点了变亮
  dark: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  // 当前是亮色 → 显示月亮，点了变暗
  light: '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>'
};

function currentTheme() {
  return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
}

function applyThemeIcon() {
  const icon = document.getElementById('theme-icon');
  if (icon) icon.innerHTML = THEME_ICONS[currentTheme()];
}

function toggleTheme() {
  const next = currentTheme() === 'light' ? 'dark' : 'light';
  const root = document.documentElement;
  root.classList.add('theme-anim');
  root.setAttribute('data-theme', next);
  try { localStorage.setItem('fnlxc-theme', next); } catch (e) {}
  applyThemeIcon();
  setTimeout(() => root.classList.remove('theme-anim'), 220);
}

document.addEventListener('DOMContentLoaded', applyThemeIcon);
if (document.readyState !== 'loading') applyThemeIcon();
