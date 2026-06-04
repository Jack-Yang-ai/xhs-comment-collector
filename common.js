// 弹窗与批量页共享的逻辑：存储、去重、导出。（依赖全局 XLSX）

const HEADERS = [
  "博主", "标题", "正文内容", "帖子点赞数", "帖子收藏数", "帖子评论数",
  "页面网址", "图片", "评论人", "评论内容", "发布时间IP", "回复数", "点赞数",
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 归一化帖子 id：取笔记 id，去掉 xsec_token 等查询参数，作为去重前缀
function postKey(url) {
  try {
    const u = new URL(url);
    const m = u.pathname.match(/\/(explore|discovery\/item|search_result)\/([0-9a-z]+)/i);
    return m ? m[2] : u.pathname;
  } catch { return url || ""; }
}
const rowKey = (r) => postKey(r["页面网址"]) + "|" + r["评论人"] + "|" + r["评论内容"];

async function getStore() {
  const { rows = [] } = await chrome.storage.local.get("rows");
  return rows;
}
async function setStore(rows) {
  await chrome.storage.local.set({ rows });
}

// 每帖最多采集多少条评论（0 = 不限），弹窗与批量页共用
async function getMaxComments() {
  const { maxComments = 0 } = await chrome.storage.local.get("maxComments");
  return Number(maxComments) || 0;
}
async function setMaxComments(n) {
  await chrome.storage.local.set({ maxComments: Math.max(0, Number(n) || 0) });
}

// 合并新行，按 rowKey 去重，返回新增/重复计数
async function mergeRows(newRows) {
  const existing = await getStore();
  const seen = new Set(existing.map(rowKey));
  let added = 0;
  for (const r of newRows) {
    const k = rowKey(r);
    if (seen.has(k)) continue;
    seen.add(k);
    existing.push(r);
    added++;
  }
  await setStore(existing);
  return { added, dup: newRows.length - added, total: existing.length };
}

async function statCounts() {
  const rows = await getStore();
  return { comments: rows.length, posts: new Set(rows.map((r) => postKey(r["页面网址"]))).size };
}

// 由累积数据生成 xlsx 并下载（走 downloads API，弹窗/页面关闭也不中断）
function downloadXlsx(rows, filename) {
  const ws = XLSX.utils.json_to_sheet(rows, { header: HEADERS });
  ws["!cols"] = HEADERS.map((h) =>
    (["正文内容", "评论内容", "页面网址", "图片"].includes(h) ? { wch: 50 } : { wch: 14 })
  );
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "评论");
  const buf = XLSX.write(wb, { bookType: "xlsx", type: "array" });
  const blob = new Blob([buf], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  const url = URL.createObjectURL(blob);
  chrome.downloads.download(
    { url, filename: filename || "小红书评论采集-合并.xlsx", saveAs: true },
    () => setTimeout(() => URL.revokeObjectURL(url), 8000)
  );
}

// 在指定标签页执行采集；内容脚本未就绪则注入后重试
async function scrapeTab(tabId, retries = 3) {
  const maxComments = await getMaxComments();
  for (let i = 0; i < retries; i++) {
    try {
      return await chrome.tabs.sendMessage(tabId, { type: "scrape", maxComments });
    } catch {
      try {
        await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
      } catch {}
      await sleep(1000);
    }
  }
  return null;
}
