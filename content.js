// 小红书笔记评论采集（一级评论）内容脚本
// 数据驱动：所有选择器集中在 CONFIG 里，小红书改版时只改这一处即可。
// 导出列严格对齐参考表：
//   博主 / 标题 / 正文内容 / 帖子点赞数 / 帖子收藏数 / 帖子评论数 / 页面网址 / 图片
//   评论人 / 评论内容 / 发布时间IP / 回复数 / 点赞数

const CONFIG = {
  // —— 帖子级（整页只取一次）——
  post: {
    author: [".author-wrapper .username", ".author-container .username", "a.name .username", ".info .name"],
    title: ["#detail-title", ".note-content .title", ".title"],
    desc: ["#detail-desc .note-text", "#detail-desc", ".note-content .desc .note-text", ".desc .note-text"],
    // 底部互动栏：点赞 / 收藏 / 评论 三个计数
    like: [".engage-bar .like-wrapper .count", ".interact-container .like-wrapper .count", ".like-active + .count", ".like-wrapper .count"],
    collect: [".engage-bar .collect-wrapper .count", ".interact-container .collect-wrapper .count", ".collect-wrapper .count"],
    commentCount: [".engage-bar .chat-wrapper .count", ".interact-container .chat-wrapper .count", ".chat-wrapper .count", ".comments-container .total"],
    imageContainer: [".media-container", ".swiper", ".note-slider", ".carousel"],
  },

  // —— 评论级 ——
  itemSelectors: [".parent-comment", ".comment-item", "div[class*='comment-item']"],
  comment: {
    author: [".author .name", ".author-wrapper .name", "a.name", ".name"],
    text: [".content .note-text", ".note-text", ".content span", ".content"],
    // 时间 + IP 属地：可能是一个元素"2024-09-08 广东"，也可能拆成两个
    date: [".info .date", ".date", ".comment-info .date", "[class*='date']"],
    location: [".location", ".ip", "[class*='location']"],
    like: [".interactions .like .count", ".like .count", ".like-wrapper .count", "[class*='like'] .count"],
    // 回复数：从"展开 N 条回复 / 共 N 条回复"里解析数字
    replyToggle: [".reply", ".show-more", "[class*='show-more']", ".sub-comment .show-more"],
  },

  loadMoreText: ["展开", "查看更多", "更多评论"],
  scrollContainerSelectors: [".comments-container", ".comment-list", ".note-scroller", ".list-container"],

  // 拟人化滚动：小步增量 + 随机步长/停顿，避免"瞬移到底"触发风控
  scroll: {
    stepMin: 250,        // 每次向下滚动的最小像素
    stepMax: 700,        // 每次向下滚动的最大像素
    pauseMin: 800,       // 每步之后的最小停顿(ms)
    pauseMax: 2000,      // 每步之后的最大停顿(ms)
    loadMoreEvery: 4,    // 每隔几步才尝试点一次"展开"，别频繁点
    maxRounds: 500,      // 最多滚动步数（防死循环）
    maxMs: 240000,       // 总时长上限(ms)
    stableRoundsToStop: 5, // 到底且连续多少步数量不变就停
  },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (min, max) => Math.floor(min + Math.random() * (max - min));
const txt = (el) => (el ? (el.innerText || el.textContent || "").trim() : "");

// 在 root 内按候选选择器依次找第一个命中的元素文本
function pick(root, selectors) {
  for (const sel of selectors) {
    const el = root.querySelector(sel);
    if (el) return el;
  }
  return null;
}
function pickText(root, selectors) {
  return txt(pick(root, selectors));
}

// 从一段文本里取第一个数字（"赞 1.2万" → 12000 不做单位换算，保留原串更安全 → 这里返回原始数字串）
function firstNum(s) {
  const m = (s || "").replace(/,/g, "").match(/[\d.]+\s*[万千]?/);
  return m ? m[0].trim() : "";
}

function pickItems() {
  let best = [];
  for (const sel of CONFIG.itemSelectors) {
    const found = Array.from(document.querySelectorAll(sel));
    if (found.length > best.length) best = found;
  }
  return best;
}

// 找评论自己的滚动容器。优先从真实评论项往上找可滚动祖先——
// 帖子以弹窗打开时，这就是浮层里的评论面板，避免误滚背后的信息流。
function findScrollContainer() {
  // 1) 从评论项向上找第一个可滚动祖先（最可靠）
  let node = pickItems()[0];
  while (node && node !== document.body && node !== document.documentElement) {
    const st = getComputedStyle(node);
    if (/(auto|scroll)/.test(st.overflowY) && node.scrollHeight > node.clientHeight + 20) return node;
    node = node.parentElement;
  }
  // 2) 已知评论容器选择器里挑一个可滚动的
  for (const sel of CONFIG.scrollContainerSelectors) {
    const el = document.querySelector(sel);
    if (el && el.scrollHeight > el.clientHeight + 20) return el;
  }
  return null;
}

function clickLoadMore() {
  const els = document.querySelectorAll(".show-more, .more, [class*='show-more'], span, div, button");
  for (const el of els) {
    const t = txt(el);
    if (t.length <= 10 && CONFIG.loadMoreText.some((k) => t.includes(k))) {
      if (el.closest(CONFIG.itemSelectors.join(",")) || el.closest(".comments-container,.comment-list")) {
        try { el.click(); } catch (_) {}
      }
    }
  }
}

function atBottom(container) {
  if (!container) return false; // 没容器时无法测，靠数量稳定判定
  return container.scrollTop + container.clientHeight >= container.scrollHeight - 6;
}

// 只滚评论容器，绝不滚 window（避免误滚弹窗背后的信息流触发风控）
function scrollStep(container, step) {
  if (container) { container.scrollBy({ top: step, behavior: "smooth" }); return true; }
  // 没找到容器：退而把最后一条评论滚进视野——滚的仍是评论面板，不是背后 feed
  const items = pickItems();
  if (items.length) {
    items[items.length - 1].scrollIntoView({ behavior: "smooth", block: "end" });
    return true;
  }
  return false; // 既无容器也无评论：什么都不滚
}

// 拟人化滚动：小步增量、随机步长与停顿、克制点"展开"；中途撞验证就立刻停
// maxComments>0 时滚到够数就提前停（少滚、更快、更稳）
async function autoScroll(maxComments) {
  const S = CONFIG.scroll;
  let container = findScrollContainer();
  let stable = 0, last = 0, emptyRounds = 0;
  const start = Date.now();

  for (let i = 0; i < S.maxRounds; i++) {
    if (Date.now() - start > S.maxMs) break;
    if (detectCaptcha()) break;              // 撞到人机验证，别再滚
    if (maxComments > 0 && pickItems().length >= maxComments) break; // 够数即停

    if (!container) container = findScrollContainer(); // 评论可能晚于首屏出现，重试定位

    const step = rand(S.stepMin, S.stepMax);
    const scrolled = scrollStep(container, step);
    if (!scrolled) {
      if (++emptyRounds >= 5) break;         // 连续多轮找不到评论/容器：放弃，绝不空滚 feed
    } else {
      emptyRounds = 0;
    }

    if (i % S.loadMoreEvery === 0) clickLoadMore();   // 别每步都点
    await sleep(rand(S.pauseMin, S.pauseMax));

    const n = pickItems().length;
    if (n === last) stable++;
    else { stable = 0; last = n; }

    if (atBottom(container) && stable >= S.stableRoundsToStop) break;
    if (!container && stable >= S.stableRoundsToStop) break; // 无容器时仅凭数量稳定收尾
  }
}

function getPostInfo() {
  const p = CONFIG.post;
  // 图片：容器内所有 img 去重
  let images = [];
  const imgRoot = pick(document, p.imageContainer) || document;
  imgRoot.querySelectorAll("img").forEach((img) => {
    const src = img.src || img.getAttribute("data-src") || "";
    if (src && /xhscdn|sns-/.test(src)) images.push(src.split("?")[0]);
  });
  images = [...new Set(images)];

  return {
    author: pickText(document, p.author),
    title: pickText(document, p.title),
    desc: pickText(document, p.desc),
    like: firstNum(pickText(document, p.like)),
    collect: firstNum(pickText(document, p.collect)),
    commentCount: firstNum(pickText(document, p.commentCount)),
    url: location.href,
    images: images.join("\n"),
  };
}

function getCommentRow(item) {
  const c = CONFIG.comment;
  const content = pickText(item, c.text).replace(/\s*回复\s*$/g, "").trim();
  if (!content) return null;

  // 发布时间 + IP 属地，拼成参考表那样"2024-09-08广东"
  let date = pickText(item, c.date);
  const loc = pickText(item, c.location);
  if (loc && !date.includes(loc)) date = (date + loc).replace(/\s+/g, "");
  else date = date.replace(/\s+/g, "");

  // 回复数：从"展开 N 条回复 / 共 N 条回复"解析
  let reply = "";
  const toggle = pick(item, c.replyToggle);
  if (toggle) {
    const m = txt(toggle).match(/(\d+)\s*条回复/);
    if (m) reply = m[1];
  }

  return {
    commenter: pickText(item, c.author),
    content,
    dateIp: date,
    reply,
    like: firstNum(pickText(item, c.like)),
  };
}

function collectRows() {
  const post = getPostInfo();
  const items = pickItems();
  const seen = new Set();
  const rows = [];
  for (const item of items) {
    const row = getCommentRow(item);
    if (!row) continue;
    const key = row.commenter + "|" + row.content;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({
      "博主": post.author,
      "标题": post.title,
      "正文内容": post.desc,
      "帖子点赞数": post.like,
      "帖子收藏数": post.collect,
      "帖子评论数": post.commentCount,
      "页面网址": post.url,
      "图片": post.images,
      "评论人": row.commenter,
      "评论内容": row.content,
      "发布时间IP": row.dateIp,
      "回复数": row.reply,
      "点赞数": row.like,
    });
  }
  return rows;
}

// 检测人机验证 / 验证码（图片选择、滑块、安全验证等）
function detectCaptcha() {
  const text = (document.body && document.body.innerText) || "";
  const strong = /请选择最符合描述|安全验证|滑动验证|拖动下?方?滑块|向右滑动|请完成.*验证|点击.*完成验证|验证码/;
  const combo = /换一换/.test(text) && /验证/.test(text);
  const sel = !!document.querySelector(
    "[class*='captcha'],[id*='captcha'],iframe[src*='captcha'],iframe[src*='verify'],.vaptcha,.red-captcha"
  );
  return strong.test(text) || combo || sel;
}

// 页面诊断：用来区分"没打开 / 被风控 / 验证码 / 真没评论 / 选择器失配"
function getDiag(rawItems) {
  const text = (document.body && document.body.innerText) || "";
  return {
    url: location.href,
    title: document.title,
    rawItems,                                  // 检测到的评论项数量（提取前）
    captcha: detectCaptcha(),                   // 命中人机验证
    hasContainer:
      CONFIG.scrollContainerSelectors.some((s) => document.querySelector(s)) ||
      !!document.querySelector(".comments-container,.comment-list,.comment-item,.parent-comment"),
    emptyState: /还没有评论|暂无评论|来抢沙发|抢首评|快来评论|没有更多评论/.test(text),
    loginWall:
      /登录后查看|扫码登录|手机号登录|登录小红书|请先登录/.test(text) ||
      !!document.querySelector(".login-container,.login-modal,.sign-in,.login-box"),
    bodyLen: text.length,                       // 页面太短通常说明没正常加载
  };
}

// 采集当前帖子：滚动加载 → 提取所有一级评论行，返回数据 + 诊断
chrome.runtime.onMessage.addListener((msg, _s, sendResponse) => {
  if (msg && msg.type === "scrape") {
    (async () => {
      try {
        // 先查验证码：命中就立刻返回，别白滚白抓
        if (detectCaptcha()) {
          console.warn("[xhs-export] 检测到人机验证，跳过采集");
          sendResponse({ ok: false, count: 0, rows: [], diag: getDiag(0) });
          return;
        }
        const maxComments = Number(msg.maxComments) || 0;
        await autoScroll(maxComments);
        const rawItems = pickItems().length;
        let rows = collectRows();
        if (maxComments > 0 && rows.length > maxComments) rows = rows.slice(0, maxComments);
        const diag = getDiag(rawItems);
        console.log("[xhs-export] 本帖抓到评论行数:", rows.length, "| 诊断:", diag);
        sendResponse({ ok: rows.length > 0, count: rows.length, rows, diag });
      } catch (e) {
        console.error("[xhs-export] 出错:", e);
        sendResponse({ ok: false, count: 0, rows: [], error: String(e), diag: getDiag(0) });
      }
    })();
    return true;
  }
});

console.log("[xhs-export] 内容脚本已加载");
