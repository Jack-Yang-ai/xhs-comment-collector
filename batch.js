// 批量采集编排：逐个开标签页 → 等加载 → 采集 → 累积去重 → 关标签页
// 防风控：随机间隔 + 每 N 篇休息；失败自动归类整理；遇人机验证自动暂停（不关页、不续抓）

const BATCH = {
  activeTab: true,      // 前台打开每个帖子（渲染更可靠）；想后台静默可改 false
  loadWaitMs: 2500,     // 页面 complete 后再等多久让评论区渲染（基准）
  loadJitterMs: 1500,   // 上面再叠加 0~该值的随机抖动
  maxLoadMs: 60000,     // 单帖加载超时
  minGapMs: 2000,       // 帖子之间随机间隔下限
  maxGapMs: 6000,       // 帖子之间随机间隔上限
  restEvery: 30,        // 每采集多少篇休息一次
  restMs: 60000,        // 休息时长
};

const $ = (id) => document.getElementById(id);
const rand = (min, max) => Math.floor(min + Math.random() * (max - min));

// —— 运行状态（支持暂停/继续）——
let pendingUrls = [];   // 待处理队列（队首是下一个要采的）
let totalPlanned = 0;   // 本轮计划总数（用于进度）
let doneCount = 0;      // 已处理篇数（含失败，用于进度与休息计数）
let aborted = false;
let running = false;
let captchaTabId = null;
let failed = [];

function logLine(text, cls) {
  const el = $("log");
  const span = document.createElement("div");
  if (cls) span.className = cls;
  span.textContent = text;
  el.appendChild(span);
  el.scrollTop = el.scrollHeight;
}

async function refreshStat() {
  const { comments, posts } = await statCounts();
  $("nComments").textContent = comments;
  $("nPosts").textContent = posts;
}

function parseUrls(raw) {
  const seen = new Set();
  const out = [];
  for (let line of raw.split(/\r?\n/)) {
    const m = line.match(/https?:\/\/[^\s]*xiaohongshu\.com\/[^\s]+/i);
    if (!m) continue;
    const url = m[0];
    const k = postKey(url);
    if (seen.has(k)) continue; // 同一帖只跑一次
    seen.add(k);
    out.push(url);
  }
  return out;
}

async function waitTabComplete(tabId) {
  const start = Date.now();
  while (Date.now() - start < BATCH.maxLoadMs) {
    let t;
    try { t = await chrome.tabs.get(tabId); } catch { throw new Error("标签页已关闭"); }
    if (t.status === "complete") return;
    await sleep(500);
  }
  throw new Error("加载超时");
}

async function interruptibleSleep(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (aborted) return;
    await sleep(Math.min(1000, end - Date.now()));
  }
}

function classifyFailure(resp, finalUrl, wantUrl) {
  if (!resp) return "页面脚本未注入：页面没打开成功 / 不是帖子页 / 被拦截";
  const d = resp.diag || {};
  if (finalUrl && postKey(finalUrl) !== postKey(wantUrl)) {
    return `页面被重定向（跳到了 ${finalUrl.slice(0, 50)}…），多半是链接失效或需登录`;
  }
  if (d.loginWall) return "被要求登录/验证（风控拦截）";
  if (d.bodyLen != null && d.bodyLen < 200) return "页面没正常加载（内容几乎为空）";
  if (d.rawItems > 0) return `选择器失配：检测到 ${d.rawItems} 个评论项，但没提取到正文`;
  if (d.emptyState) return "该帖确实没有评论（页面显示空状态）";
  if (!d.hasContainer) return "没找到评论区：页面可能没加载完，或不是帖子详情页";
  return "评论区为空或未加载出来";
}

// 处理单个帖子。返回 { ok } | { ok:false, reason } | { captcha:true, tabId }
async function processOne(url, idx, total) {
  logLine(`[${idx}/${total}] 打开：${url.slice(0, 70)}…`);
  let tab, keepOpen = false;
  try {
    tab = await chrome.tabs.create({ url, active: BATCH.activeTab });
    await waitTabComplete(tab.id);
    await sleep(BATCH.loadWaitMs + rand(0, BATCH.loadJitterMs));

    let finalUrl = url;
    try { finalUrl = (await chrome.tabs.get(tab.id)).url || url; } catch {}

    const resp = await scrapeTab(tab.id);

    // 命中人机验证：保留标签页，交回上层暂停
    if (resp && resp.diag && resp.diag.captcha) {
      keepOpen = true;
      return { captcha: true, tabId: tab.id };
    }

    if (!resp || !resp.rows || !resp.rows.length) {
      const reason = classifyFailure(resp, finalUrl, url);
      logLine(`   ↳ ${reason}`, "log-skip");
      return { ok: false, reason };
    }
    const { added, dup } = await mergeRows(resp.rows);
    logLine(`   ↳ 采到 ${resp.rows.length} 条，新增 ${added}${dup ? `，重复 ${dup}` : ""}`, "log-ok");
    await refreshStat();
    return { ok: true };
  } catch (e) {
    const reason = String(e.message || e);
    logLine(`   ↳ 出错：${reason}`, "log-err");
    return { ok: false, reason };
  } finally {
    if (tab && !keepOpen) { try { await chrome.tabs.remove(tab.id); } catch {} }
  }
}

function setRunningUI(on) {
  running = on;
  $("start").disabled = on;
  $("stop").style.display = on ? "" : "none";
  $("resume").style.display = "none";
}

async function pauseForCaptcha(tabId) {
  running = false;
  captchaTabId = tabId;
  // 把验证页切到最前，方便你立刻处理
  try {
    const t = await chrome.tabs.get(tabId);
    await chrome.tabs.update(tabId, { active: true });
    if (t.windowId != null) await chrome.windows.update(t.windowId, { focused: true });
  } catch {}
  logLine("⚠️ 检测到人机验证，已暂停。请在弹出的标签页完成验证，然后回到这里点「验证完成，继续」。", "log-err");
  $("start").disabled = true;
  $("stop").style.display = "none";
  $("resume").style.display = "";
}

// 主循环：消费 pendingUrls，队首为下一个；遇验证码暂停（不出队，保留待重采）
async function runQueue() {
  setRunningUI(true);

  while (pendingUrls.length) {
    if (aborted) { logLine("已手动停止。", "log-skip"); break; }

    const url = pendingUrls[0];
    const idx = doneCount + 1;
    const res = await processOne(url, idx, totalPlanned);

    if (res.captcha) {
      await pauseForCaptcha(res.tabId);   // 队列保持不变，队首仍是这篇，待继续后重采
      return;
    }

    pendingUrls.shift();                   // 出队
    doneCount++;
    if (!res.ok) failed.push({ url, reason: res.reason });
    $("barFill").style.width = `${Math.round((doneCount / totalPlanned) * 100)}%`;

    if (pendingUrls.length && !aborted) {
      if (doneCount % BATCH.restEvery === 0) {
        logLine(`已采集 ${doneCount} 篇，休息 ${Math.round(BATCH.restMs / 1000)} 秒防风控…`, "log-skip");
        await interruptibleSleep(BATCH.restMs);
      } else {
        await interruptibleSleep(rand(BATCH.minGapMs, BATCH.maxGapMs));
      }
    }
  }

  await finishRun();
}

async function finishRun() {
  setRunningUI(false);
  const { comments, posts } = await statCounts();
  logLine(`完成 ✓ 累积 ${comments} 条评论 / ${posts} 篇帖子；失败 ${failed.length} 篇。`, "log-ok");
  if (failed.length) {
    const byReason = {};
    for (const f of failed) byReason[f.reason] = (byReason[f.reason] || 0) + 1;
    logLine("失败原因分布：", "log-skip");
    for (const [r, n] of Object.entries(byReason).sort((a, b) => b[1] - a[1])) {
      logLine(`   · ${n} 篇 — ${r}`, "log-skip");
    }
  }
  showFailed();
}

function showFailed() {
  if (!failed.length) { $("failBox").style.display = "none"; return; }
  $("failN").textContent = failed.length;
  $("failUrls").value = failed.map((f) => `${f.url}    # ${f.reason}`).join("\n");
  $("failBox").style.display = "";
}

$("start").addEventListener("click", async () => {
  if (running) return;
  const urls = parseUrls($("urls").value);
  if (!urls.length) { logLine("没识别到有效的小红书链接。", "log-err"); return; }

  aborted = false;
  failed = [];
  pendingUrls = urls;
  totalPlanned = urls.length;
  doneCount = 0;
  captchaTabId = null;
  $("bar").style.display = "";
  $("barFill").style.width = "0";
  $("failBox").style.display = "none";
  $("log").textContent = "";
  logLine(`共 ${urls.length} 个帖子，开始批量采集…`);
  await runQueue();
});

$("resume").addEventListener("click", async () => {
  if (running) return;
  // 关掉那个验证标签页，继续从队首（即被验证打断的那篇）重采
  if (captchaTabId != null) { try { await chrome.tabs.remove(captchaTabId); } catch {} captchaTabId = null; }
  logLine(`继续采集，剩余 ${pendingUrls.length} 篇…`, "log-ok");
  aborted = false;
  await runQueue();
});

$("stop").addEventListener("click", () => { aborted = true; logLine("正在停止（等当前这篇跑完）…", "log-skip"); });

$("retry").addEventListener("click", () => {
  if (!failed.length) return;
  $("urls").value = failed.map((f) => f.url).join("\n");
  $("failBox").style.display = "none";
  $("urls").scrollIntoView({ behavior: "smooth" });
  logLine(`已把 ${failed.length} 个失败链接填回输入框，点「开始批量采集」可重试。`, "log-skip");
});

$("export").addEventListener("click", async () => {
  const rows = await getStore();
  if (!rows.length) { logLine("还没有采集任何评论。", "log-err"); return; }
  downloadXlsx(rows);
  const { posts } = await statCounts();
  logLine(`已导出 ${rows.length} 条评论 / ${posts} 篇帖子。`, "log-ok");
});

$("clear").addEventListener("click", async () => {
  const rows = await getStore();
  if (!rows.length) { logLine("本来就是空的。"); return; }
  if (!confirm(`确定清空已累积的 ${rows.length} 条评论？此操作不可撤销。`)) return;
  await chrome.storage.local.remove("rows");
  await refreshStat();
  logLine("已清空。", "log-skip");
});

async function initMax() {
  $("maxN").value = await getMaxComments();
  $("maxN").addEventListener("change", () => setMaxComments($("maxN").value));
}

refreshStat();
initMax();
