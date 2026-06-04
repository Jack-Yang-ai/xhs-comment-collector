const $ = (id) => document.getElementById(id);
const statusEl = $("status");
const setStatus = (t, cls) => { statusEl.textContent = t; statusEl.className = cls || ""; };

async function refreshStat() {
  const { comments, posts } = await statCounts();
  $("nComments").textContent = comments;
  $("nPosts").textContent = posts;
}

async function initMax() {
  $("maxN").value = await getMaxComments();
  $("maxN").addEventListener("change", () => setMaxComments($("maxN").value));
}

$("collect").addEventListener("click", async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !/^https:\/\/www\.xiaohongshu\.com\//.test(tab.url || "")) {
    setStatus("请先打开小红书帖子页面再采集。", "err");
    return;
  }
  $("collect").disabled = true;
  setStatus("正在滚动加载并采集本帖评论，请稍候…");
  const resp = await scrapeTab(tab.id);
  $("collect").disabled = false;

  if (!resp || !resp.rows || !resp.rows.length) {
    setStatus("本帖未采到评论。确认评论区已展开，或刷新页面后重试。", "err");
    return;
  }
  const { added, dup } = await mergeRows(resp.rows);
  await refreshStat();
  setStatus(`本帖采到 ${resp.rows.length} 条，新增 ${added} 条${dup ? `（${dup} 条已存在）` : ""} ✓`, "ok");
});

$("batch").addEventListener("click", () => {
  chrome.tabs.create({ url: chrome.runtime.getURL("batch.html") });
});

$("export").addEventListener("click", async () => {
  const rows = await getStore();
  if (!rows.length) { setStatus("还没有采集任何评论。", "err"); return; }
  downloadXlsx(rows);
  const { posts } = await statCounts();
  setStatus(`已导出 ${rows.length} 条评论 / ${posts} 篇帖子 ✓`, "ok");
});

$("clear").addEventListener("click", async () => {
  const rows = await getStore();
  if (!rows.length) { setStatus("本来就是空的。"); return; }
  if (!confirm(`确定清空已累积的 ${rows.length} 条评论？此操作不可撤销。`)) return;
  await chrome.storage.local.remove("rows");
  await refreshStat();
  setStatus("已清空。", "ok");
});

refreshStat();
initMax();
