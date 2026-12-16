// ==UserScript==
// @name         📦 Quark Unpack - 夸克网盘压缩包一键整理
// @namespace    https://github.com/liuyunss/browser-toolkit
// @version      1.0.7
// @description  批量调用夸克网页端在线解压，把压缩包里的视频平铺到当前目录，自动清理中间文件夹与杂物
// @author       liuyunss
// @match        https://pan.quark.cn/*
// @icon         https://raw.githubusercontent.com/liuyunss/browser-toolkit/main/assets/icon-128.png
// @grant        GM_addStyle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      drive-pc.quark.cn
// @connect      quark.cn
// @run-at       document-idle
// @updateURL    https://raw.githubusercontent.com/liuyunss/browser-toolkit/main/quark-unpack/quark-unpack.user.js
// @downloadURL  https://raw.githubusercontent.com/liuyunss/browser-toolkit/main/quark-unpack/quark-unpack.user.js
// @license      MIT
// ==/UserScript==

/*
 * 说明：
 * 1. 本脚本不自己实现解压算法，调用的是夸克网页端「在线解压」使用的同一个接口
 *    /1/clouddrive/archive/unarchive，因此压缩格式、会员额度、密码规则都跟网页端一致。
 * 2. 所有请求都走页面自身的登录态（fetch credentials: include），不读取、不保存 Cookie。
 * 3. 删除统一走 /1/clouddrive/file/delete（action_type: 2），进网盘回收站，可恢复。
 * 4. 若把本脚本提交到自己的 fork，请改掉 @namespace / @updateURL / @downloadURL。
 */

(function () {
  'use strict';

  // ==================== 常量 ====================
  const API_BASE = 'https://drive-pc.quark.cn/1/clouddrive';
  const PAGE_SIZE = 50;
  const BATCH_SIZE = 50;
  const MAX_CONCURRENCY = 6;        // 并发上限，避免触发夸克接口限流
  const MAX_DEPTH = 12;             // 递归扫描解压目录的最大层数，防止异常嵌套
  const WAIT_TIMEOUT_MS = 120000;  // 等待云端解压产物出现的最长时间
  const POLL_INTERVAL_MS = 2000;

  const ARCHIVE_EXT = ['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'tgz', 'tbz2', 'txz', 'cab'];
  const DEFAULT_VIDEO_EXT = [
    'mp4', 'mkv', 'avi', 'mov', 'wmv', 'flv', 'webm', 'm4v', 'mpg', 'mpeg',
    'ts', 'm2ts', 'mts', 'rmvb', 'rm', '3gp', 'vob', 'asf', 'f4v', 'divx', 'm2v'
  ];
  const SUBTITLE_EXT = ['srt', 'ass', 'ssa', 'vtt', 'sub', 'idx'];
  // 兜底清理时判断「文件夹里还有没有视频」用的宽口径，避免误删用户配置外的视频
  const SAFE_VIDEO_EXT = new Set(DEFAULT_VIDEO_EXT.concat(['m3u8', 'strm']));

  // 清理模式：default / keepArchives / keepAll
  const CLEAN_MODES = {
    default: '默认清理：中间文件夹 + 非视频杂物 + 原压缩包（全部进回收站）',
    keepArchives: '保留原压缩包：中间文件夹和非视频杂物进回收站',
    keepAll: '全保留：只把视频移出来，其余一律不动'
  };

  // ==================== 设置（持久化） ====================
  const SETTINGS_KEY = 'quarkUnpack.settings';
  const saved = (() => {
    try { return JSON.parse(GM_getValue(SETTINGS_KEY, '{}')) || {}; } catch (e) { return {}; }
  })();

  const settings = Object.assign({
    cleanMode: 'default',
    withSubtitles: false,
    dryRun: false,
    password: '',
    videoExt: DEFAULT_VIDEO_EXT.join(','),
    concurrency: 3,
    sortBy: 'name'
  }, saved);

  if (!CLEAN_MODES[settings.cleanMode]) settings.cleanMode = 'default';
  settings.concurrency = Math.min(MAX_CONCURRENCY, Math.max(1, Number(settings.concurrency) || 3));

  function saveSettings() {
    GM_setValue(SETTINGS_KEY, JSON.stringify(settings));
  }

  // ==================== 状态 ====================
  const state = {
    fid: '',
    sniffFid: '',
    sniffUrl: '',
    groups: [],
    view: [],                // 展示顺序（{g, i}），i 是 group 在 state.groups 中的稳定索引
    typeFilter: 'ALL',       // 当前「按类型选」的筛选类型，ALL 表示全部
    lastItems: [],
    autoEntered: new Set(),
    running: false,
    abort: false,
    channel: '',
    panelOpen: false,
    logStick: true,          // 日志是否跟随底部；用户往上翻时自动停止跟随
    pendingCleanup: new Set() // 本轮尝试清理过的 fid，供「复核清理」重试
  };

  // ==================== 小工具 ====================
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));

  function chunk(arr, size) {
    const out = [];
    for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
    return out;
  }

  /** 带并发上限的 map：结果按输入顺序返回；任一任务遇到「停止」会立即中断全部 */
  async function mapLimit(items, limit, worker) {
    const results = new Array(items.length);
    const n = Math.max(1, Math.min(Number(limit) || 1, items.length || 1));
    let next = 0;
    async function runner() {
      while (true) {
        checkAbort();
        const i = next++;
        if (i >= items.length) return;
        results[i] = await worker(items[i], i);
      }
    }
    await Promise.all(Array.from({ length: n }, runner));
    return results;
  }

  function concurrency() {
    return Math.min(MAX_CONCURRENCY, Math.max(1, Number(settings.concurrency) || 3));
  }

  function extOf(name) {
    const i = String(name).lastIndexOf('.');
    return i < 0 ? '' : String(name).slice(i + 1).toLowerCase();
  }

  function videoExtSet() {
    return new Set(settings.videoExt.split(/[,，\s]+/).map((s) => s.trim().toLowerCase().replace(/^\./, '')).filter(Boolean));
  }

  /** 按文件类型统计当前目录，比单纯「N 项」更有用 */
  function fileTypeStats(items) {
    const exts = videoExtSet();
    const subs = new Set(SUBTITLE_EXT);
    const out = { video: 0, archive: 0, subtitle: 0, folder: 0, other: 0 };
    items.forEach((x) => {
      if (x.dir) { out.folder++; return; }
      const e = extOf(x.file_name);
      if (ARCHIVE_EXT.includes(e)) out.archive++;
      else if (exts.has(e)) out.video++;
      else if (subs.has(e)) out.subtitle++;
      else out.other++;
    });
    return out;
  }

  /** 文件夹里是否还有视频（递归；用宽口径扩展名，防止误删） */
  async function dirHasVideo(fid, depth) {
    checkAbort();
    if (depth > MAX_DEPTH) return false;
    for (const it of await listDir(fid)) {
      if (it.dir) {
        if (await dirHasVideo(it.fid, depth + 1)) return true;
      } else if (SAFE_VIDEO_EXT.has(extOf(it.file_name))) {
        return true;
      }
    }
    return false;
  }

  /**
   * 兜底清理：当前目录里名字像解压产物、且已经没有视频的文件夹。
   * 覆盖「之前手动解压留下的文件夹」「fid 未变导致没被识别为本轮产物」的情况。
   */
  async function sweepLeftoverDirs(items, groups) {
    const stems = groups.map((g) => normKey(g.main.file_name)).filter(Boolean);
    const out = [];
    for (const d of items.filter((x) => x.dir)) {
      checkAbort();
      const name = String(d.file_name);
      const looksLikeOutput = stems.some((k) => nameMatches(k, name)) ||
        /\d|4k|1080|720|完结|全集|全\d|第.+集|\[.*\]|【.*】/i.test(name);
      if (!looksLikeOutput) continue;
      if (await dirHasVideo(d.fid, 1)) {
        log('文件夹仍有视频，保留不删：' + name, 'warn');
        continue;
      }
      out.push(d);
    }
    return out;
  }

  function fmtSize(n) {
    const v = Number(n) || 0;
    if (v < 1024) return v + ' B';
    if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB';
    if (v < 1024 * 1024 * 1024) return (v / 1024 / 1024).toFixed(1) + ' MB';
    return (v / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  }

  function log(msg, kind) {
    const el = document.getElementById('qu-log');
    if (!el) return;
    const t = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    const prefix = kind === 'ok' ? '✅' : kind === 'err' ? '❌' : kind === 'warn' ? '⚠️' : '·';
    const stick = state.logStick !== false;
    el.textContent += `[${t}] ${prefix} ${msg}\n`;
    // 限制日志长度，避免长时间运行把面板撑大 / 拖慢渲染
    const lines = el.textContent.split('\n');
    if (lines.length > 400) el.textContent = lines.slice(-400).join('\n');
    // 用户手动往上翻看历史时不再强制拉回底部
    if (stick) el.scrollTop = el.scrollHeight;
  }

  function checkAbort() {
    if (state.abort) throw new Error('__ABORT__');
  }

  // ==================== 接口层 ====================
  function isOk(data) {
    if (!data) return false;
    if (typeof data.code === 'number') return data.code === 0;
    return data.status === 200 || data.status === 0;
  }

  function gmRequest(method, url, body) {
    return new Promise((resolve, reject) => {
      const headers = {
        'Accept': 'application/json, text/plain, */*',
        'Origin': 'https://pan.quark.cn',
        'Referer': 'https://pan.quark.cn/'
      };
      if (body) headers['Content-Type'] = 'application/json;charset=UTF-8';
      GM_xmlhttpRequest({
        method,
        url,
        headers,
        data: body ? JSON.stringify(body) : undefined,
        timeout: 20000,
        onload: (r) => {
          if (r.status < 200 || r.status >= 300) { reject(new Error('HTTP ' + r.status)); return; }
          try { resolve(JSON.parse(r.responseText)); } catch (e) { reject(new Error('响应不是 JSON：' + r.responseText.slice(0, 120))); }
        },
        onerror: () => reject(new Error('网络请求失败（GM_xmlhttpRequest）')),
        ontimeout: () => reject(new Error('请求超时（GM_xmlhttpRequest）'))
      });
    });
  }

  /**
   * 优先用页面自己的 fetch（Origin = pan.quark.cn，自动带登录 Cookie），
   * 只有网络层 / HTTP 层失败才回退到 GM_xmlhttpRequest，避免 POST 被重复提交。
   */
  async function api(method, path, body, params) {
    const qs = new URLSearchParams(Object.assign({ pr: 'ucpro', fr: 'pc', uc_param_str: '' }, params || {}));
    const url = API_BASE + path + '?' + qs.toString();
    const headers = { 'Accept': 'application/json, text/plain, */*' };
    if (body) headers['Content-Type'] = 'application/json;charset=UTF-8';

    let raw;
    try {
      const w = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window;
      const res = await w.fetch(url, {
        method,
        credentials: 'include',
        headers,
        body: body ? JSON.stringify(body) : undefined
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      raw = await res.text();
      state.channel = 'fetch';
    } catch (e) {
      // POST 已经送到服务端但返回 HTTP 错误时不能重发，否则可能重复解压
      if (body && /^HTTP\s/.test(e.message)) throw e;
      raw = JSON.stringify(await gmRequest(method, url, body));
      state.channel = 'GM_xmlhttpRequest';
      log('页面 fetch 不可用，已切换到 GM_xmlhttpRequest 通道', 'warn');
    }

    let data;
    try { data = JSON.parse(raw); } catch (e) {
      throw new Error('响应不是 JSON：' + String(raw).slice(0, 120));
    }
    if (!isOk(data)) throw new Error(data.message || ('接口返回异常 code=' + data.code));
    return data;
  }

  /** 兼容不同版本 / 网页端返回的文件对象结构，统一成 { fid, file_name, dir } */
  function normFile(x) {
    if (!x || typeof x !== 'object') return null;
    const extra = (x.file && typeof x.file === 'object') ? x.file : {};
    const o = Object.assign({}, x, extra);
    const rawName = o.file_name ?? o.filename ?? o.fileName ?? o.name ?? o.file_name_re ?? '';
    const d = o.dir ?? x.dir;
    const isDir = d === true || d === 1 || d === '1' || d === 'true';
    return Object.assign({}, o, {
      fid: String(o.fid ?? ''),
      file_name: String(rawName),
      dir: isDir
    });
  }

  async function listDir(fid) {
    const all = [];
    let page = 1;
    let total = Infinity;
    while (all.length < total) {
      checkAbort();
      const d = await api('GET', '/file/sort', null, {
        pdir_fid: fid,
        _page: page,
        _size: PAGE_SIZE,
        _fetch_total: '1',
        _fetch_sub_dirs: '0',
        _sort: 'file_type:asc,updated_at:desc',
        fetch_all_file: '1',
        fetch_risk_file_name: '1'
      });
      const list = (d.data && d.data.list) || [];
      // 只在解析结果为空时留原始样本，便于定位真实返回结构
      if (page === 1 && list.length && !state.rawSample) {
        state.rawSample = list.slice(0, 3).map((x) => ({
          keys: x && typeof x === 'object' ? Object.keys(x).slice(0, 20) : [],
          file_name: x && x.file_name,
          name: x && x.name,
          dir: x && x.dir,
          dirType: x && typeof x.dir
        }));
      }
      all.push(...list.map(normFile).filter(Boolean));
      if (d.metadata && typeof d.metadata._total === 'number') total = d.metadata._total;
      if (!list.length || list.length < PAGE_SIZE) break;
      page++;
    }
    return all;
  }

  async function unarchive(fid, toPdirFid, pwd, retry) {
    const base = {
      fid,
      to_pdir_fid: toPdirFid,
      conflict_mode: 3,
      suffix_type: 0,
      pwd: pwd || ''
    };
    // 重试时换一套参数，兼容网页端「按层级解压」的表单
    const payload = retry
      ? Object.assign({}, base, { select_mode: 2, path_no_list: [1], curr_path_no: 0, remember_pwd: false })
      : Object.assign({}, base, { select_mode: 0 });
    return api('POST', '/archive/unarchive', payload);
  }

  async function pollTask(taskId) {
    for (let i = 0; i < 90; i++) {
      checkAbort();
      const d = await api('GET', '/task', null, {
        task_id: taskId,
        retry_index: i,
        __dt: Math.floor(Math.random() * 300000),
        __t: Date.now()
      });
      if (d.data && d.data.status === 2) return true;
      await sleep(1000);
    }
    return false;
  }

  async function moveFiles(fids, toPdirFid) {
    const parts = chunk(fids, BATCH_SIZE);
    await mapLimit(parts, concurrency(), async (part) => {
      checkAbort();
      await api('POST', '/file/move', {
        action_type: 1,
        filelist: part,
        to_pdir_fid: toPdirFid,
        exclude_fids: []
      });
    });
  }

  async function renameFile(fid, fileName) {
    return api('POST', '/file/rename', { fid, file_name: fileName });
  }

  async function deleteItems(fids) {
    fids.forEach((f) => state.pendingCleanup.add(f));
    for (const part of chunk(fids, BATCH_SIZE)) {
      checkAbort();
      await api('POST', '/file/delete', {
        action_type: 2,
        filelist: part,
        exclude_fids: []
      });
    }
  }

  // ==================== 当前目录 FID 探测 ====================
  /**
   * 监听网页端自己发出的 /file/sort 请求，从中拿到最真实的 pdir_fid。
   * 只读不改，返回原始 Promise / 原始 XHR 结果。
   */
  function installSniffer() {
    const w = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window;
    try {
      if (w.__quarkUnpackSnifferInstalled) return;
      w.__quarkUnpackSnifferInstalled = true;

      const capture = (url) => {
        try {
          const u = new URL(String(url), location.href);
          if (!u.pathname.includes('/clouddrive/file/sort')) return;
          const fid = u.searchParams.get('pdir_fid');
          if (fid) {
            state.sniffFid = fid;
            state.sniffUrl = location.href;
            const input = document.getElementById('qu-fid');
            if (input && state.panelOpen && !input.value) input.value = fid;
          }
        } catch (e) { /* ignore */ }
      };

      const origOpen = w.XMLHttpRequest.prototype.open;
      w.XMLHttpRequest.prototype.open = function (method, url) {
        try { this.__quUrl = String(url); } catch (e) { /* ignore */ }
        return origOpen.apply(this, arguments);
      };
      const origSend = w.XMLHttpRequest.prototype.send;
      w.XMLHttpRequest.prototype.send = function () {
        try {
          this.addEventListener('load', () => capture(this.__quUrl || this.responseURL));
        } catch (e) { /* ignore */ }
        return origSend.apply(this, arguments);
      };

      const origFetch = w.fetch;
      w.fetch = function (input) {
        const url = typeof input === 'string' ? input : (input && input.url);
        const p = origFetch.apply(this, arguments);
        if (url && String(url).includes('/clouddrive/file/sort')) {
          try { capture(url); } catch (e) { /* ignore */ }
        }
        return p;
      };
    } catch (e) {
      log('列表请求监听安装失败（可手动填 FID）：' + e.message, 'warn');
    }
  }

  /** 从页面面包屑读当前目录名，用于纠正「嗅探到父目录 FID」的情况 */
  function pageDirName() {
    try {
      const sels = ['[class*="breadcrumb"]', '[class*="crumb"]', '[class*="bread"]', '[class*="nav-path"]'];
      for (const sel of sels) {
        const roots = document.querySelectorAll(sel);
        for (const r of roots) {
          const leaves = Array.from(r.querySelectorAll('*')).filter((n) => !n.children.length && String(n.textContent || '').trim());
          for (let i = leaves.length - 1; i >= 0; i--) {
            const t = String(leaves[i].textContent).trim();
            if (t && t.length <= 80 && !/^[\/›>]+$/.test(t)) return t;
          }
        }
      }
    } catch (e) { /* ignore */ }
    return '';
  }

  function detectFid() {
    if (state.sniffFid && state.sniffUrl === location.href) return state.sniffFid;
    const s = location.href;
    const m = s.match(/\/([0-9a-f]{32})(?:[/?#&\-]|$)/i);
    if (m) return m[1];
    if (/\/list\/all\/?(?:[?#]|$)/i.test(s)) return '0';
    return '';
  }

  /**
   * 若嗅探到的是父目录（列出来的第一项正好是页面面包屑上的目录名），自动进入该子目录。
   * 避免用户打开了 deeper 目录，脚本却停在上一层扫出 0 组。
   */
  function autoEnterCurrentDir(items) {
    if (state.groups.length || state.autoEntered.has(state.fid)) return false;
    const name = pageDirName();
    if (!name) return false;
    const hit = items.find((x) => x && x.dir === true && String(x.file_name) === name);
    if (!hit || !hit.fid || hit.fid === state.fid) return false;
    state.autoEntered.add(hit.fid);
    log('检测到页面位于「' + name + '」，自动进入该目录', 'ok');
    enterFolder(hit.fid, name);
    return true;
  }

  // ==================== 压缩包 / 视频识别 ====================
  /** 返回分卷信息：key=去序号后的组名，main=是否是该组应当发起解压的主包 */
  function volumeInfo(name) {
    const lower = String(name).toLowerCase();
    let m = lower.match(/^(.*)\.part(\d+)\.rar$/);
    if (m) return { key: m[1], idx: parseInt(m[2], 10), main: parseInt(m[2], 10) === 1 };
    m = lower.match(/^(.*)\.(\d{3})$/);
    if (m) return { key: m[1], idx: parseInt(m[2], 10), main: parseInt(m[2], 10) === 1 };
    m = lower.match(/^(.*)\.(r|z)(\d{2})$/);
    if (m) return { key: m[1], idx: parseInt(m[3], 10) + 10, main: false };
    const ext = extOf(lower);
    if (ARCHIVE_EXT.includes(ext)) {
      return { key: lower.replace(/\.[^.]+$/, ''), idx: 0, main: true, plain: true };
    }
    return null;
  }

  function groupArchives(items) {
    const map = new Map();
    for (const f of items) {
      if (f.dir) continue;
      const v = volumeInfo(f.file_name);
      if (!v) continue;
      if (!map.has(v.key)) map.set(v.key, { key: v.key, main: null, parts: [] });
      const g = map.get(v.key);
      g.parts.push(f);
      if (v.main && !g.main) g.main = f;
    }
    for (const g of map.values()) {
      g.parts.sort((a, b) => (volumeInfo(a.file_name).idx || 0) - (volumeInfo(b.file_name).idx || 0));
      if (!g.main) g.main = g.parts[0];
      g.isVolume = g.parts.length > 1;
    }
    return Array.from(map.values());
  }

  /** 一个压缩包组的主类型（扩展名大写，如 ZIP / RAR / 7Z） */
  function groupType(g) {
    return (extOf(g.main.file_name) || 'FILE').toUpperCase();
  }

  const SORT_LABELS = { name: '名称', type: '类型', size: '大小' };

  /** 按当前排序方式生成展示顺序；不改动 state.groups 本身，勾选索引保持稳定 */
  function buildView() {
    const arr = state.groups.map((g, i) => ({ g, i }));
    const by = SORT_LABELS[settings.sortBy] ? settings.sortBy : 'name';
    if (by === 'type') {
      // 先按类型（扩展名）分组，同类型内按名称
      arr.sort((a, b) => {
        const ta = groupType(a.g), tb = groupType(b.g);
        if (ta !== tb) return ta.localeCompare(tb);
        return String(a.g.main.file_name).localeCompare(String(b.g.main.file_name), 'zh-CN');
      });
    } else if (by === 'size') {
      arr.sort((a, b) => (Number(b.g.main.size) || 0) - (Number(a.g.main.size) || 0));
    } else {
      arr.sort((a, b) => String(a.g.main.file_name).localeCompare(String(b.g.main.file_name), 'zh-CN'));
    }
    state.view = arr;
  }

  function isTargetFile(name, exts, withSubs) {
    const e = extOf(name);
    return exts.has(e) || (withSubs && SUBTITLE_EXT.includes(e));
  }

  /** 归一化名字用于匹配「压缩包名 ↔ 解压产物文件夹名」 */
  function normKey(s) {
    return String(s).toLowerCase()
      .replace(/\.(zip|rar|7z|tar|gz|bz2|xz|tgz|tbz2|txz|cab)$/, '')
      .replace(/\.part\d+$/, '')
      .replace(/\.\d{3}$/, '')
      .replace(/[（(]\d+[）)]$/, '')
      .trim();
  }

  /** 名字是否算「同一个包」：精确相等，或有足够长的公共前缀 */
  function nameMatches(a, b) {
    const k = normKey(a);
    const n = normKey(b);
    if (!k || !n) return false;
    if (k === n) return true;
    const short = k.length < n.length ? k : n;
    const long = k.length < n.length ? n : k;
    return short.length >= 4 && long.startsWith(short);
  }

  /** 递归扫描解压出来的文件夹，收集目标文件 / 杂物 / 各级文件夹 */
  async function walk(fid, ctx, depth) {
    checkAbort();
    if (depth > MAX_DEPTH) { ctx.tooDeep = true; return; }
    const items = await listDir(fid);
    const dirs = items.filter((it) => it.dir);
    // 先按层记录文件夹，保证父目录排在子目录前面（清理时倒序删除才安全）
    ctx.folders.push(...dirs);
    for (const it of items) {
      if (it.dir) continue;
      if (isTargetFile(it.file_name, ctx.exts, ctx.withSubs)) ctx.targets.push(it);
      else ctx.others.push(it);
    }
    if (dirs.length) await mapLimit(dirs, concurrency(), (d) => walk(d.fid, ctx, depth + 1));
  }

  function uniqueName(name, taken) {
    if (!taken.has(name.toLowerCase())) return name;
    const dot = name.lastIndexOf('.');
    const base = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    let i = 1;
    let candidate;
    do {
      candidate = base + ' (' + i + ')' + ext;
      i++;
    } while (taken.has(candidate.toLowerCase()) && i < 1000);
    return candidate;
  }

  /** 先同步分配好所有新文件名，再并发改名，避免并发下拿到同一个名字 */
  function planMove(targets, taken) {
    const movable = [];
    const renames = [];
    for (const v of targets) {
      checkAbort();
      const lower = String(v.file_name).toLowerCase();
      if (taken.has(lower)) {
        const n = uniqueName(v.file_name, taken);
        renames.push({ fid: v.fid, from: v.file_name, to: n });
        taken.add(n.toLowerCase());
        movable.push(Object.assign({}, v, { file_name: n }));
      } else {
        taken.add(lower);
        movable.push(v);
      }
    }
    return { movable, renames };
  }

  async function applyRenames(renames) {
    const failed = new Set();
    await mapLimit(renames, concurrency(), async (r) => {
      checkAbort();
      try {
        await renameFile(r.fid, r.to);
        log('重名改名：' + r.from + ' → ' + r.to);
      } catch (e) {
        failed.add(r.fid);
        log('改名失败，跳过：' + r.from + ' → ' + e.message, 'err');
      }
    });
    return failed;
  }

  /** 递归生成产物签名：只比对 fid 和结构，包含子目录内容，避免云端还在写入时误判为稳定 */
  async function treeSig(items, depth) {
    let s = items.map((x) => x.fid + (x.dir ? 'd' : 'f')).join(',');
    if (depth <= 0) return s;
    for (const it of items) {
      if (!it.dir) continue;
      checkAbort();
      const sub = await listDir(it.fid);
      s += '|' + it.fid + ':[' + (await treeSig(sub, depth - 1)) + ']';
    }
    return s;
  }

  /**
   * 等待并识别解压产物。
   * 不能只靠「顶层新增 fid」：夸克解压时常复用同名文件夹（fid 不变），或任务完成后
   * 顶层先出现文件夹、内容异步写入。因此双轨识别：
   *   ① fid 新增的项；② 名字与已成功解压的包匹配的文件夹（含 fid 未变的）。
   * 同时递归探测候选文件夹里是否已有目标文件，连续两轮一致才判定稳定。
   * 返回 { after, dirs, files, targets, timeout }。
   */
  async function waitForOutput(beforeFids, groups, exts, withSubs) {
    const deadline = Date.now() + WAIT_TIMEOUT_MS;
    let lastSig = '';
    let stable = 0;
    let best = null;
    while (Date.now() < deadline) {
      checkAbort();
      const after = await listDir(state.fid);
      const newItems = after.filter((x) => !beforeFids.has(x.fid));
      // 双轨：新增项 + 与成功包名匹配的文件夹（兼容 fid 复用）
      const matchedDirs = after.filter((x) => x.dir && groups.some((g) => nameMatches(g.main.file_name, x.file_name)));
      const dirsDedup = new Map();
      newItems.filter((x) => x.dir).forEach((x) => dirsDedup.set(x.fid, x));
      matchedDirs.forEach((x) => dirsDedup.set(x.fid, x));
      const dirs = Array.from(dirsDedup.values());
      const files = newItems.filter((x) => !x.dir);

      // 递归探测这些文件夹里现有哪些目标文件，作为稳定性签名
      const probe = { exts, withSubs, targets: [], others: [], folders: [], tooDeep: false };
      probe.folders.push(...dirs);
      await mapLimit(dirs, concurrency(), (d) => walk(d.fid, probe, 1));
      for (const f of files) {
        if (isTargetFile(f.file_name, exts, withSubs)) probe.targets.push(f);
        else probe.others.push(f);
      }
      const sig = dirs.map((d) => d.fid).sort().join(',') + '|' +
        probe.targets.map((t) => t.fid + ':' + t.size).sort().join(',');
      best = { after, dirs, files, probe };
      if (dirs.length || files.length) {
        if (sig === lastSig) {
          stable++;
          if (stable >= 2) return Object.assign(best, { timeout: false });
        } else {
          stable = 0;
        }
        lastSig = sig;
      }
      await sleep(POLL_INTERVAL_MS);
    }
    return best
      ? Object.assign(best, { timeout: true })
      : { after: await listDir(state.fid), dirs: [], files: [], probe: null, timeout: true };
  }

  // ==================== 主流程 ====================
  /** 用一批目录项更新面板：分组、排序、列表、目录导航、类型统计 */
  function renderScanResult(items) {
    state.lastItems = items;
    state.groups = groupArchives(items);
    buildView();
    renderList();
    renderTypeBar();
    renderNav();
    const st = fileTypeStats(items);
    document.getElementById('qu-summary').textContent =
      '文件类型：视频 ' + st.video + '｜压缩包 ' + st.archive + ' 个 / ' + state.groups.length + ' 组' +
      (state.groups.some((g) => g.isVolume) ? '（含分卷）' : '') +
      '｜字幕 ' + st.subtitle + '｜文件夹 ' + st.folder + '｜其他 ' + st.other;
  }

  /** 整理完成后自动重扫当前目录，让界面显示最新状态（不整页刷新、不丢失面板） */
  async function autoRefreshView(label) {
    if (!state.fid) return;
    const input = document.getElementById('qu-fid');
    const before = state.groups.length;
    try {
      const items = await listDir(state.fid);
      renderScanResult(items);
      const after = state.groups.length;
      log(label + '界面已自动刷新：压缩包 ' + before + ' → ' + after + ' 组', 'ok');
    } catch (e) {
      log(label + '自动刷新失败（可点「重新扫描」）：' + e.message, 'warn');
    }
  }

  async function scan() {
    checkAbort();
    const input = document.getElementById('qu-fid');
    const fid = (input.value || '').trim() || detectFid();
    if (!fid) {
      log('无法识别当前目录 FID，请在上方手动填写，或先打开一次「我的文件」列表', 'err');
      return false;
    }
    state.fid = fid;
    input.value = fid;
    state.rawSample = null;
    const items = await listDir(fid);
    renderScanResult(items);
    log('扫描完成：' + state.groups.length + ' 组压缩包，请求通道 ' + (state.channel || 'fetch'));
    if (!state.groups.length && autoEnterCurrentDir(items)) return true;
    if (!state.groups.length) {
      log('诊断·列表原始样本：' + JSON.stringify(state.rawSample || []).slice(0, 700), 'warn');
      log('没有找到 zip / rar / 7z / tar 等压缩包；若当前在子文件夹，请在上方「目录」里点进去再扫描', 'warn');
    }
    return true;
  }

  async function run() {
    if (state.running) return;
    // 只有「还没扫描」或「手动改过 FID」时才重新扫描；
    // 否则会重置列表勾选状态，把用户取消勾选的包又选回来。
    const fidInput = document.getElementById('qu-fid');
    const wantedFid = ((fidInput && fidInput.value) || '').trim() || detectFid();
    if (!state.groups.length || (wantedFid && wantedFid !== state.fid)) {
      if (!(await scan())) return;
    }

    const selected = [];
    document.querySelectorAll('#qu-list input[type=checkbox]').forEach((box) => {
      if (box.checked) selected.push(state.groups[Number(box.dataset.i)]);
    });
    if (!selected.length) { log('没有勾选任何压缩包', 'warn'); return; }

    const mode = settings.cleanMode;
    log('──────── 开始整理 ────────');
    log('清理模式：' + (CLEAN_MODES[mode] || mode));
    log('并发数：' + concurrency() + '（同时在处理的压缩包 / 目录数）');
    log('视频扩展名：' + settings.videoExt);
    if (settings.withSubtitles) log('字幕一并保留');
    if (settings.dryRun) log('仅预览模式：不会发起任何解压 / 移动 / 删除请求', 'warn');

    if (settings.dryRun) {
      selected.forEach((g) => log('将解压：' + g.main.file_name + (g.isVolume ? '（共 ' + g.parts.length + ' 卷）' : '')));
      log('预览结束，未做任何改动', 'ok');
      return;
    }

    state.running = true;
    state.abort = false;
    state.pendingCleanup.clear(); // 本轮清理清单重新开始，供事后复核
    setRunning(true);
    try {
      const before = await listDir(state.fid);
      const beforeFids = new Set(before.map((x) => x.fid));
      const taken = new Set(before.map((x) => String(x.file_name).toLowerCase()));

      // --- 1. 并发发起在线解压（结果按输入顺序汇总，日志按完成先后输出） ---
      const results = await mapLimit(selected, concurrency(), async (g, i) => {
        // 轻微错峰，避免同一瞬间集中提交请求触发限流
        if (i) await sleep(100 * (i % concurrency()));
        let done = false;
        let lastErr = '';
        for (let retry = 0; retry < 2 && !done; retry++) {
          try {
            const res = await unarchive(g.main.fid, state.fid, settings.password, retry === 1);
            const taskId = res.data && (res.data.task_id || res.data.taskId);
            if (taskId) await pollTask(taskId);
            done = true;
          } catch (e) {
            if (e.message === '__ABORT__') throw e;
            lastErr = e.message;
          }
        }
        if (done) log('提交解压：' + g.main.file_name + (g.isVolume ? '（' + g.parts.length + ' 卷）' : ''), 'ok');
        else log('解压失败：' + g.main.file_name + ' → ' + lastErr, 'err');
        return { g, done, lastErr };
      });
      const okGroups = results.filter((r) => r.done).map((r) => r.g);
      const failed = results.filter((r) => !r.done).map((r) => ({ name: r.g.main.file_name, reason: r.lastErr }));

      if (!okGroups.length) {
        log('没有任何压缩包解压成功，已停止，原文件全部保留', 'err');
        return;
      }

      // --- 2. 等待云端产物出现（自动轮询，无需手动刷新） ---
      const exts = videoExtSet();
      log('检测解压产物中（自动轮询，最多 ' + (WAIT_TIMEOUT_MS / 1000) + ' 秒，无需手动操作）…');
      const { dirs: freshDirs, files: freshFiles, probe, timeout } =
        await waitForOutput(beforeFids, okGroups, exts, settings.withSubtitles);
      if (timeout && !freshDirs.length && !freshFiles.length) {
        log('超时且未检测到任何产物，已停止整理，原压缩包全部保留', 'err');
        return;
      }
      if (timeout) log('等待超时，按当前已出现的产物继续整理', 'warn');

      // --- 3. 收集视频 / 杂物 / 中间文件夹 ---
      const ctx = probe || {
        exts, withSubs: settings.withSubtitles, targets: [], others: [], folders: [], tooDeep: false
      };
      // 直接落在当前目录的新视频：加入 taken 避免后面被重命名
      for (const f of freshFiles) {
        if (isTargetFile(f.file_name, exts, settings.withSubtitles)) {
          taken.add(String(f.file_name).toLowerCase());
          log('直接落在当前目录：' + f.file_name + '（无需移动）');
        } else if (!ctx.others.some((o) => o.fid === f.fid)) {
          ctx.others.push(f);
        }
      }
      if (ctx.tooDeep) log('存在超过 ' + MAX_DEPTH + ' 层的嵌套目录，深层内容未处理', 'warn');
      log('扫描产物：目标文件 ' + ctx.targets.length + ' 个，杂物 ' + ctx.others.length + ' 个，中间文件夹 ' + ctx.folders.length + ' 个');
      if (!ctx.targets.length) {
        log('解压完成但暂未发现视频：可能云端仍在写入，或视频扩展名不在列表里。可稍后点「重新检测」再试，原包暂不删除', 'warn');
      }

      // --- 4. 平铺：先同步分配新名字，再并发改名，最后批量移动 ---
      const plan = planMove(ctx.targets, taken);
      const failedRename = await applyRenames(plan.renames);
      const movable = plan.movable.filter((v) => !failedRename.has(v.fid));
      if (movable.length) {
        await moveFiles(movable.map((x) => x.fid), state.fid);
        log('已平铺到当前目录：' + movable.length + ' 个文件', 'ok');
      } else if (ctx.targets.length) {
        log('没有可移动的视频文件', 'warn');
      }

      // --- 5. 判断哪些组确实解压成功 ---
      // 文件夹名可能被夸克截断 / 加后缀，不能只看顶层新增项；只要产物文件夹
      // 或已平铺出来的视频能对应到包名就算确认。只有一组且已有视频时，归属明确。
      const allDirNames = ctx.folders.map((d) => d.file_name);
      const confirmed = okGroups.filter((g) =>
        freshDirs.some((d) => nameMatches(g.main.file_name, d.file_name)) ||
        allDirNames.some((n) => nameMatches(g.main.file_name, n))
      );
      if (!confirmed.length && okGroups.length === 1 && movable.length) {
        confirmed.push(okGroups[0]);
        log('产物文件夹名与包名不一致，但只有一组且已成功平铺，按该组确认', 'warn');
      }

      // --- 6. 清理（全部进回收站，可恢复） ---
      if (mode !== 'keepAll') {
        // 兜底清理：之前手动解压留下的、或 fid 未变没被识别为本轮产物的文件夹
        const swept = await sweepLeftoverDirs(before, okGroups);
        const folderMap = new Map();
        ctx.folders.forEach((d) => folderMap.set(d.fid, d));
        swept.forEach((d) => folderMap.set(d.fid, d));
        const foldersToDelete = Array.from(folderMap.values()).reverse().map((x) => x.fid);
        const othersToDelete = ctx.others.map((x) => x.fid);
        const toDelete = othersToDelete.concat(foldersToDelete);
        if (toDelete.length) {
          await deleteItems(toDelete);
          log('中间文件夹与杂物已移入回收站：' + toDelete.length + ' 项', 'ok');
        } else {
          log('本次没有识别到需要清理的文件夹或杂物');
        }
      } else {
        log('全保留模式：中间文件夹和原压缩包都不会删');
      }

      if (mode === 'default') {
        const directVideos = freshFiles.filter((f) => isTargetFile(f.file_name, exts, settings.withSubtitles)).length;
        const hasFlattenedVideo = movable.length + directVideos > 0;
        // 只要本次确实平铺出了视频，就删除本次成功解压的全部原包，不再依赖文件夹名匹配
        const archiveGroups = hasFlattenedVideo ? okGroups : confirmed;
        if (archiveGroups.length) {
          const archiveFids = [];
          archiveGroups.forEach((g) => g.parts.forEach((p) => archiveFids.push(p.fid)));
          await deleteItems(archiveFids);
          log('原压缩包已移入回收站：' + archiveFids.length + ' 个（' +
            (hasFlattenedVideo ? '本次已成功平铺视频' : '产物已确认') + '）', 'ok');
        } else {
          log('未能确认产物，原包全部保留', 'warn');
        }
      }
      const unconfirmed = mode === 'default' && (movable.length ||
        freshFiles.some((f) => isTargetFile(f.file_name, exts, settings.withSubtitles)))
        ? [] : okGroups.filter((g) => !confirmed.includes(g));
      if (unconfirmed.length) {
        unconfirmed.forEach((g) => log('未能确认产物，原包保留：' + g.main.file_name, 'warn'));
      }
      await verifyCleanup('整理');

      // --- 7. 汇总 ---
      log('──────── 整理完成 ────────');
      log('平铺视频 ' + movable.length + ' 个；解压失败 ' + failed.length + ' 个；请求通道 ' + (state.channel || 'fetch'), 'ok');
      if (failed.length) failed.forEach((f) => log('失败明细：' + f.name + ' → ' + f.reason, 'err'));
      log('误删可在网盘回收站恢复', 'warn');
      await autoRefreshView('整理完成，');
    } catch (e) {
      if (e.message === '__ABORT__') log('已手动停止；已完成的操作不会回滚，原包保留策略仍生效', 'warn');
      else log('中断：' + e.message, 'err');
    } finally {
      state.running = false;
      state.abort = false;
      setRunning(false);
    }
  }

  /**
   * 补救入口：只把当前目录里「已解压出来的文件夹」中的视频平铺出来，不再重新解压。
   * 原压缩包按清理模式处理：默认档会删掉与产物文件夹对应的原包，其余档保留。
   * 用于解压已完成但自动整理没生效的场景。
   */
  async function redetect() {
    if (state.running) return;
    state.running = true;
    state.abort = false;
    state.pendingCleanup.clear();
    setRunning(true);
    try {
      const exts = videoExtSet();
      log('──────── 重新检测产物 ────────');
      const items = await listDir(state.fid);
      const taken = new Set(items.map((x) => String(x.file_name).toLowerCase()));
      // 候选产物文件夹：名字含压缩包词干，或名字像「xxx 完结/全xx集/4K」等解压产物
      const archiveStems = state.groups.map((g) => normKey(g.key)).filter(Boolean);
      let dirs = items.filter((x) => x.dir && (
        archiveStems.some((k) => nameMatches(k, x.file_name)) ||
        /\d|4k|1080|720|完结|全集|全\d|第.+集|\[.*\]|【.*】/i.test(String(x.file_name))
      ));
      log('发现候选解压文件夹 ' + dirs.length + ' 个');
      if (!dirs.length) {
        // 名字认不出时不再直接放弃：把当前目录所有文件夹都扫一遍
        log('按名称没识别到产物文件夹，改为扫描当前目录全部文件夹', 'warn');
        dirs = items.filter((x) => x.dir);
      }
      if (!dirs.length) {
        log('当前目录没有文件夹，无法重新检测', 'warn');
        return;
      }
      const ctx = { exts, withSubs: settings.withSubtitles, targets: [], others: [], folders: [], tooDeep: false };
      ctx.folders.push(...dirs);
      await mapLimit(dirs, concurrency(), (d) => walk(d.fid, ctx, 1));
      log('找到视频 ' + ctx.targets.length + ' 个');
      if (!ctx.targets.length) {
        log('这些文件夹里没有识别到视频，请检查「视频扩展名」设置', 'warn');
        return;
      }
      if (settings.dryRun) {
        ctx.targets.forEach((v) => log('[预览] 将移动：' + v.file_name));
        log('预览结束，未做任何改动', 'ok');
        return;
      }
      const plan = planMove(ctx.targets, taken);
      const failedRename = await applyRenames(plan.renames);
      const movable = plan.movable.filter((v) => !failedRename.has(v.fid));
      if (movable.length) {
        await moveFiles(movable.map((x) => x.fid), state.fid);
        log('已平铺到当前目录：' + movable.length + ' 个', 'ok');
      }
      const groups = groupArchives(items);
      if (settings.cleanMode !== 'keepAll') {
        const swept = await sweepLeftoverDirs(items, groups);
        const folderMap = new Map();
        ctx.folders.forEach((d) => folderMap.set(d.fid, d));
        swept.forEach((d) => folderMap.set(d.fid, d));
        const toDelete = ctx.others.map((x) => x.fid)
          .concat(Array.from(folderMap.values()).reverse().map((x) => x.fid));
        if (toDelete.length) {
          await deleteItems(toDelete);
          log('中间文件夹与杂物已移入回收站：' + toDelete.length + ' 项', 'ok');
        } else {
          log('本次没有识别到需要清理的文件夹或杂物');
        }
      }
      // 已成功平铺视频时，默认档删除当前目录的全部原压缩包
      if (settings.cleanMode === 'default') {
        const archiveFids = groups.reduce((a, g) => a.concat(g.parts.map((p) => p.fid)), []);
        if (movable.length && archiveFids.length) {
          await deleteItems(archiveFids);
          log('原压缩包已移入回收站：' + archiveFids.length + ' 个（本次已成功平铺视频）', 'ok');
        } else {
          log('本次没有可平铺的视频，原包保留', 'warn');
        }
      } else if (settings.cleanMode === 'keepArchives') {
        log('保留原压缩包模式：原包不动');
      }
      await verifyCleanup('重新检测');
      log('检测完成，误删可在回收站恢复', 'ok');
      await autoRefreshView('检测完成，');
    } catch (e) {
      if (e.message === '__ABORT__') log('已手动停止，已完成的操作不会回滚', 'warn');
      else log('重新检测中断：' + e.message, 'err');
    } finally {
      state.running = false;
      state.abort = false;
      setRunning(false);
    }
  }

  /** 清理后复核：真实列一次目录，确认待清理项确实不在了 */
  async function verifyCleanup(label) {
    if (!state.pendingCleanup.size) return;
    const now = new Map((await listDir(state.fid)).map((x) => [x.fid, x]));
    const left = Array.from(state.pendingCleanup).filter((f) => now.has(f));
    if (!left.length) {
      log(label + '复核：待清理项已全部移入回收站', 'ok');
    } else {
      log(label + '复核：仍有 ' + left.length + ' 项在当前目录（可能接口延迟，点「复核清理」重试）', 'warn');
    }
  }

  /** 用户手动复核：把还没真正消失的项再删一次 */
  async function recheckCleanup() {
    if (state.running) return;
    if (!state.pendingCleanup.size) { log('没有待复核的清理项'); return; }
    state.running = true;
    state.abort = false;
    setRunning(true);
    try {
      const now = new Map((await listDir(state.fid)).map((x) => [x.fid, x]));
      const left = Array.from(state.pendingCleanup).filter((f) => now.has(f));
      if (!left.length) {
        log('复核：待清理项都已不在当前目录', 'ok');
      } else {
        await deleteItems(left);
        log('复核清理：又移入回收站 ' + left.length + ' 项', 'ok');
      }
      state.pendingCleanup.clear();
      await autoRefreshView('复核清理后，');
    } catch (e) {
      log('复核清理中断：' + e.message, 'err');
    } finally {
      state.running = false;
      state.abort = false;
      setRunning(false);
    }
  }

  function setRunning(on) {
    const b = document.getElementById('qu-run');
    const s = document.getElementById('qu-stop');
    const r = document.getElementById('qu-rescan');
    const rd = document.getElementById('qu-redetect');
    const rc = document.getElementById('qu-recheck');
    if (b) { b.disabled = on; b.textContent = on ? '整理中…' : '开始整理'; }
    if (s) s.disabled = !on;
    if (r) r.disabled = on;
    if (rd) rd.disabled = on;
    if (rc) rc.disabled = on;
  }

  // ==================== UI ====================
  /** 目录导航：列出当前层子文件夹，点一下进入；失败时也能手动点对目录 */
  function renderNav() {
    const box = document.getElementById('qu-nav');
    if (!box) return;
    const dirs = state.lastItems.filter((x) => x && x.dir === true);
    const parentFid = state.lastItems.find((x) => x && x.pdir_fid)?.pdir_fid;
    if (!dirs.length && !parentFid) {
      box.innerHTML = '<span class="qu-nav-hint">（当前层没有子文件夹）</span>';
      return;
    }
    const parts = [];
    if (parentFid && parentFid !== state.fid) {
      parts.push('<button type="button" class="qu-nav-btn qu-nav-up" data-fid="' + esc(parentFid) + '">↑ 上级</button>');
    }
    dirs.forEach((d) => {
      parts.push('<button type="button" class="qu-nav-btn" data-fid="' + esc(d.fid) + '" title="' + esc(d.file_name) + '">📁 ' + esc(d.file_name) + '</button>');
    });
    box.innerHTML = parts.join('');
  }

  function enterFolder(fid, name) {
    if (!fid) return;
    state.fid = fid;
    state.groups = [];
    const input = document.getElementById('qu-fid');
    if (input) input.value = fid;
    log('进入目录：' + (name || fid), 'ok');
    scan().catch((e) => log(e.message, 'err'));
  }

  function renderList() {
    const box = document.getElementById('qu-list');
    if (!state.groups.length) {
      box.innerHTML = '<div class="qu-empty">当前目录没有识别到压缩包</div>';
      return;
    }
    box.innerHTML = state.view.map((v) => {
      const g = v.g;
      const extra = g.isVolume
        ? '<span class="qu-tag">分卷 ' + g.parts.length + ' 个</span>'
        : '';
      return '<label class="qu-item">' +
        '<input type="checkbox" data-i="' + v.i + '" data-type="' + esc(groupType(g)) + '" checked>' +
        '<span class="qu-type-tag">' + esc(groupType(g)) + '</span>' +
        '<span class="qu-name" title="' + esc(g.main.file_name) + '">' + esc(g.main.file_name) + '</span>' +
        extra +
        '<span class="qu-size">' + fmtSize(g.main.size) + '</span>' +
        '</label>';
    }).join('');
  }

  /** 按当前目录实际出现的类型生成「按类型选」按钮 */
  function renderTypeBar() {
    const bar = document.getElementById('qu-typerow');
    if (!bar) return;
    const counts = new Map();
    state.groups.forEach((g) => {
      const t = groupType(g);
      counts.set(t, (counts.get(t) || 0) + 1);
    });
    const active = state.typeFilter || 'ALL';
    let html = '<span>按类型选</span>' +
      '<button type="button" class="qu-type-btn' + (active === 'ALL' ? ' qu-active' : '') +
      '" data-type="ALL">全部 ' + state.groups.length + '</button>';
    Array.from(counts.keys()).sort().forEach((t) => {
      html += '<button type="button" class="qu-type-btn' + (active === t ? ' qu-active' : '') +
        '" data-type="' + esc(t) + '">' + esc(t) + ' ' + counts.get(t) + '</button>';
    });
    bar.innerHTML = html;
  }

  /** 选中某个类型的所有包（ALL=全选），并高亮按钮 */
  function selectType(type) {
    state.typeFilter = type;
    document.querySelectorAll('#qu-list input[type=checkbox]').forEach((b) => {
      b.checked = type === 'ALL' || b.dataset.type === type;
    });
    renderTypeBar();
  }

  function buildUI() {
    GM_addStyle(`
      .qu-fab{position:fixed;right:24px;bottom:24px;z-index:2147483000;width:52px;height:52px;border-radius:16px;background:linear-gradient(135deg,#2563eb,#3b82f6);color:#fff;font-size:24px;display:flex;align-items:center;justify-content:center;cursor:pointer;box-shadow:0 6px 20px rgba(37,99,235,.32);user-select:none;transition:transform .15s,box-shadow .15s}
      .qu-fab:hover{transform:translateY(-2px);box-shadow:0 10px 26px rgba(37,99,235,.4)}
      .qu-panel{position:fixed;right:24px;bottom:88px;z-index:2147483000;width:430px;max-width:calc(100vw - 32px);max-height:78vh;background:#fff;border:1px solid #e2e8f0;border-radius:14px;color:#334155;box-shadow:0 12px 40px rgba(0,0,0,.14),0 4px 12px rgba(0,0,0,.06);display:none;flex-direction:column;font-size:13px;overflow:hidden}
      .qu-panel.qu-show{display:flex}
      .qu-hd{display:flex;align-items:center;gap:8px;padding:14px 16px;border-bottom:1px solid #f1f5f9;flex-shrink:0}
      .qu-title{font-size:14px;font-weight:600;color:#1e293b;flex:1}
      .qu-x{width:28px;height:28px;border:0;background:none;color:#94a3b8;font-size:20px;line-height:1;cursor:pointer;border-radius:8px}
      .qu-x:hover{background:#f1f5f9;color:#475569}
      .qu-body{padding:14px 16px;overflow-y:auto;flex:1;display:flex;flex-direction:column;gap:10px}
      .qu-row{display:flex;align-items:center;gap:8px}
      .qu-row label{color:#64748b;font-size:12px;white-space:nowrap}
      .qu-row input{flex:1;min-width:0;padding:6px 9px;border:1px solid #e2e8f0;border-radius:8px;font-size:12px;color:#334155;outline:none}
      .qu-row input:focus{border-color:#3b82f6}
      .qu-btn{padding:6px 12px;border:1px solid #e2e8f0;background:#fff;color:#475569;border-radius:8px;font-size:12px;cursor:pointer;white-space:nowrap}
      .qu-btn:hover{background:#f8fafc}
      .qu-btn:disabled{opacity:.5;cursor:not-allowed}
      .qu-primary{background:#2563eb;border-color:#2563eb;color:#fff;font-weight:600}
      .qu-primary:hover{background:#1d4ed8}
      .qu-summary{background:#f8fafc;border:1px solid #f1f5f9;border-radius:9px;padding:8px 10px;color:#64748b;font-size:12px}
      .qu-nav{display:flex;flex-wrap:wrap;gap:6px;max-height:76px;overflow-y:auto;padding:2px 0}
      .qu-nav-btn{max-width:100%;padding:4px 9px;border:1px solid #e2e8f0;background:#fff;color:#475569;border-radius:14px;font-size:11px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .qu-nav-btn:hover{background:#eff6ff;border-color:#bfdbfe;color:#1d4ed8}
      .qu-nav-up{background:#f1f5f9}
      .qu-nav-hint{color:#94a3b8;font-size:11px}
      .qu-selrow{display:flex;align-items:center;gap:6px;color:#64748b;font-size:11px}
      .qu-selrow span{flex:1}
      .qu-typerow{display:flex;align-items:center;flex-wrap:wrap;gap:5px;color:#94a3b8;font-size:11px}
      .qu-type-btn{padding:2px 8px;font-size:11px;border-radius:10px;border:1px solid #e2e8f0;background:#fff;color:#475569;cursor:pointer}
      .qu-type-btn:hover{background:#eff6ff;border-color:#bfdbfe;color:#1d4ed8}
      .qu-type-btn.qu-active{background:#2563eb;border-color:#2563eb;color:#fff}
      .qu-mini{padding:2px 8px;font-size:11px;border-radius:6px}
      .qu-list{max-height:180px;overflow-y:auto;border:1px solid #f1f5f9;border-radius:9px;background:#f8fafc}
      .qu-type-tag{background:#f1f5f9;color:#64748b;border-radius:5px;padding:1px 5px;font-size:10px;font-weight:600;white-space:nowrap}
      .qu-item{display:flex;align-items:center;gap:8px;padding:7px 10px;border-bottom:1px solid #f1f5f9;cursor:pointer}
      .qu-item:last-child{border-bottom:0}
      .qu-item:hover{background:#f1f5f9}
      .qu-name{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#334155}
      .qu-tag{background:#dbeafe;color:#2563eb;border-radius:10px;padding:1px 7px;font-size:11px;white-space:nowrap}
      .qu-size{color:#94a3b8;font-size:11px;white-space:nowrap}
      .qu-empty{padding:24px;text-align:center;color:#94a3b8}
      .qu-adv{border:1px solid #f1f5f9;border-radius:9px;padding:8px 10px;background:#fff}
      .qu-adv summary{cursor:pointer;color:#475569;font-size:12px;font-weight:600;user-select:none}
      .qu-opts{display:flex;flex-direction:column;gap:7px;margin-top:9px}
      .qu-opts label{display:flex;align-items:center;gap:7px;color:#475569;font-size:12px}
      .qu-opts select,.qu-opts input[type=text],.qu-opts input[type=password]{width:100%;padding:5px 8px;border:1px solid #e2e8f0;border-radius:7px;font-size:12px;color:#334155;outline:none}
      .qu-hint{color:#94a3b8;font-size:11px;line-height:1.5;margin:0}
      .qu-actions{display:flex;gap:8px}
      .qu-log{margin:0;background:#0f172a;color:#cbd5e1;border-radius:9px;padding:10px;font:11px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;height:150px;flex:0 0 150px;min-height:0;overflow:auto;white-space:pre-wrap;word-break:break-all}
    `.trim());

    const fab = document.createElement('div');
    fab.className = 'qu-fab';
    fab.textContent = '📦';
    fab.title = '夸克压缩包一键整理';
    document.body.appendChild(fab);

    const panel = document.createElement('div');
    panel.className = 'qu-panel';
    panel.id = 'qu-panel';
    panel.innerHTML = `
      <div class="qu-hd">
        <div class="qu-title">📦 夸克压缩包一键整理</div>
        <button class="qu-x" id="qu-x" title="关闭">×</button>
      </div>
      <div class="qu-body">
        <div class="qu-row">
          <label>目录 FID</label>
          <input id="qu-fid" type="text" placeholder="自动识别，也可手动填写" />
          <button class="qu-btn" id="qu-rescan">重新扫描</button>
        </div>
        <div class="qu-summary" id="qu-summary">点击「重新扫描」开始</div>
        <div class="qu-nav" id="qu-nav"></div>
        <div class="qu-selrow">
          <span>压缩包（勾选来自本面板扫描，与网页上勾选无关）</span>
          <button type="button" class="qu-btn qu-mini" id="qu-selall">全选</button>
          <button type="button" class="qu-btn qu-mini" id="qu-selnone">全不选</button>
        </div>
        <div class="qu-typerow" id="qu-typerow"><span>按类型选</span></div>
        <div class="qu-list" id="qu-list"><div class="qu-empty">尚未扫描</div></div>
        <details class="qu-adv">
          <summary>选项</summary>
          <div class="qu-opts">
            <label>清理模式
              <select id="qu-mode">
                <option value="default">默认：全部清理（原压缩包也删）</option>
                <option value="keepArchives">只保留原压缩包</option>
                <option value="keepAll">全保留（只把视频移出来）</option>
              </select>
            </label>
            <label>并发数（越大越快，过高可能触发限流）
              <select id="qu-conc">
                <option value="1">1（最稳）</option>
                <option value="2">2</option>
                <option value="3">3（默认）</option>
                <option value="4">4</option>
                <option value="5">5</option>
                <option value="6">6（最快）</option>
              </select>
            </label>
            <label>列表排序
              <select id="qu-sort">
                <option value="name">按名称</option>
                <option value="type">按类型（同类型排一起）</option>
                <option value="size">按大小</option>
              </select>
            </label>
            <label><input type="checkbox" id="qu-sub" /> 字幕一并移出来（srt/ass/ssa 等）</label>
            <label><input type="checkbox" id="qu-dry" /> 仅预览，不做任何改动</label>
            <label>统一解压密码
              <input id="qu-pwd" type="password" placeholder="留空表示无密码；多个包密码不同请分开处理" />
            </label>
            <label>视频扩展名（逗号分隔）
              <input id="qu-ext" type="text" />
            </label>
            <p class="qu-hint">解压走网页端自带的在线解压接口；删除统一进网盘回收站，可恢复。执行期间请不要在当前目录手动增删文件。<br>「重新检测」也按上面的清理模式处理原包；日志框可往上翻，翻看时不会自动拉回底部。</p>
          </div>
        </details>
        <div class="qu-actions">
          <button class="qu-btn qu-primary" id="qu-run">开始整理</button>
          <button class="qu-btn" id="qu-redetect" title="解压已完成但视频没移出来时，点这里只做整理">重新检测</button>
          <button class="qu-btn" id="qu-recheck" title="清理后复核，删除仍未消失的残留项">复核清理</button>
          <button class="qu-btn" id="qu-stop" disabled>停止</button>
        </div>
        <pre class="qu-log" id="qu-log"></pre>
      </div>`;
    document.body.appendChild(panel);

    // 回填设置
    document.getElementById('qu-mode').value = CLEAN_MODES[settings.cleanMode] ? settings.cleanMode : 'default';
    document.getElementById('qu-conc').value = String(concurrency());
    document.getElementById('qu-sort').value = SORT_LABELS[settings.sortBy] ? settings.sortBy : 'name';
    document.getElementById('qu-sub').checked = !!settings.withSubtitles;
    document.getElementById('qu-dry').checked = !!settings.dryRun;
    document.getElementById('qu-pwd').value = settings.password || '';
    document.getElementById('qu-ext').value = settings.videoExt || DEFAULT_VIDEO_EXT.join(',');

    const bind = (id, key, read) => {
      document.getElementById(id).addEventListener('change', (e) => {
        settings[key] = read(e.target);
        saveSettings();
      });
    };
    bind('qu-mode', 'cleanMode', (t) => t.value);
    bind('qu-conc', 'concurrency', (t) => Math.min(MAX_CONCURRENCY, Math.max(1, Number(t.value) || 3)));
    document.getElementById('qu-sort').addEventListener('change', (e) => {
      settings.sortBy = e.target.value;
      saveSettings();
      buildView();
      renderList();
      renderTypeBar();
      log('列表已按' + (SORT_LABELS[settings.sortBy] || '名称') + '排序');
    });
    bind('qu-sub', 'withSubtitles', (t) => t.checked);
    bind('qu-dry', 'dryRun', (t) => t.checked);
    bind('qu-pwd', 'password', (t) => t.value);
    bind('qu-ext', 'videoExt', (t) => t.value);

    const logEl = document.getElementById('qu-log');
    logEl.addEventListener('scroll', () => {
      state.logStick = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 40;
    });

    fab.addEventListener('click', () => togglePanel());
    document.getElementById('qu-x').addEventListener('click', () => togglePanel(false));
    document.getElementById('qu-rescan').addEventListener('click', () => scan().catch((e) => log(e.message, 'err')));
    document.getElementById('qu-nav').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-fid]');
      if (btn) enterFolder(btn.dataset.fid, btn.textContent.replace(/^📁\s*/, ''));
    });
    document.getElementById('qu-run').addEventListener('click', () => run().catch((e) => log(e.message, 'err')));
    document.getElementById('qu-redetect').addEventListener('click', () => redetect().catch((e) => log(e.message, 'err')));
    document.getElementById('qu-recheck').addEventListener('click', () => recheckCleanup().catch((e) => log(e.message, 'err')));
    document.getElementById('qu-selall').addEventListener('click', () => selectType('ALL'));
    document.getElementById('qu-selnone').addEventListener('click', () => {
      state.typeFilter = '';
      document.querySelectorAll('#qu-list input[type=checkbox]').forEach((b) => { b.checked = false; });
      renderTypeBar();
    });
    document.getElementById('qu-typerow').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-type]');
      if (btn) selectType(btn.dataset.type);
    });
    document.getElementById('qu-stop').addEventListener('click', () => { state.abort = true; log('正在停止…', 'warn'); });
  }

  function togglePanel(force) {
    const p = document.getElementById('qu-panel');
    const show = typeof force === 'boolean' ? force : !p.classList.contains('qu-show');
    p.classList.toggle('qu-show', show);
    state.panelOpen = show;
    if (show) {
      const input = document.getElementById('qu-fid');
      input.value = detectFid();
      if (input.value) scan().catch((e) => log(e.message, 'err'));
      else log('没识别出当前目录，请在「我的文件」列表页使用，或手动填写目录 FID', 'warn');
    }
  }

  // ==================== 初始化 ====================
  installSniffer();
  buildUI();
  GM_registerMenuCommand('📦 打开压缩包整理面板', () => togglePanel(true));

  // SPA 路由变化后清空旧的嗅探结果，避免把上一个目录的 FID 用错
  let lastUrl = location.href;
  setInterval(() => {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      state.sniffFid = '';
      if (state.panelOpen && !state.running) {
        const input = document.getElementById('qu-fid');
        input.value = detectFid();
        scan().catch((e) => log(e.message, 'err'));
      }
    }
  }, 1200);

  log('脚本已加载。进入「我的文件」目录后点右下角 📦 打开面板');
})();
