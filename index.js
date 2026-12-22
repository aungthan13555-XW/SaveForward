import express from "express";
import fetch from "node-fetch";
import fs from "fs";
import path from "path";

const app = express();
app.use(express.json());
const LATE_GROUP_ID = process.env.LATE_GROUP_ID;
const ADMIN_IDS = (process.env.ADMIN_IDS || "").split(",").map(id => id.trim()).filter(Boolean);

// ====== 环境变量 ======
const BOT_TOKEN = process.env.BOT_TOKEN;
const GROUP_ID = process.env.GROUP_ID; // ⚠️ 不要 parseInt
// Railway: mount a Volume at /data and set DATA_FILE=/data/data.json.
const FILE = process.env.DATA_FILE ||
  (process.env.RAILWAY_VOLUME_MOUNT_PATH
    ? path.join(process.env.RAILWAY_VOLUME_MOUNT_PATH, "data.json")
    : "./data.json");
fs.mkdirSync(path.dirname(path.resolve(FILE)), { recursive: true });
if (process.env.NODE_ENV === "production" && !process.env.DATA_FILE && !process.env.RAILWAY_VOLUME_MOUNT_PATH) {
  console.warn("⚠️ No persistent volume path detected. Set DATA_FILE=/data/data.json and mount a Railway Volume at /data.");
}

// ====== 基础检查 ======
if (!BOT_TOKEN || !GROUP_ID) {
  console.error("❌ 环境变量缺失：BOT_TOKEN 或 GROUP_ID");
  process.exit(1);
}

// ====== 读取/写入 JSON ======
function readData() {
  try {
    if (!fs.existsSync(FILE)) return {};
    const raw = fs.readFileSync(FILE, "utf8");
    if (!raw.trim()) return {};
    return JSON.parse(raw);
  } catch (e) {
    // Never silently replace a damaged data file with {}, which could erase history.
    console.error("❌ 读取 JSON 失败，停止本次操作以保护历史数据:", e);
    throw e;
  }
}

function writeData(data) {
  const tempFile = `${FILE}.tmp`;
  try {
    fs.writeFileSync(tempFile, JSON.stringify(data, null, 2), "utf8");
    fs.renameSync(tempFile, FILE);
  } catch (e) {
    console.error("❌ 写入持久化 JSON 失败:", e);
    try { if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile); } catch {}
    throw e;
  }
}

// ====== 获取日期 ======
function getDate(offset = 0) {
  const base = new Date(Date.now() + offset * 86400000);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Yangon", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(base);
  const v = Object.fromEntries(parts.map(p => [p.type, p.value]));
  return `${v.year}-${v.month}-${v.day}`;
}
// ====== Telegram API ======
async function telegramApi(method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  return await res.json();
}

async function sendMessage(chatId, text, extra = {}) {
  try {
    const data = await telegramApi("sendMessage", {
      chat_id: chatId,
      text,
      parse_mode: "HTML",
      ...extra
    });
    if (!data.ok) console.error("❌ 发送失败:", data);
    return data.ok ? data.result : null;
  } catch (e) {
    console.error("❌ sendMessage 报错:", e);
    return null;
  }
}

async function editMessageText(chatId, messageId, text) {
  try {
    const data = await telegramApi("editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: "HTML"
    });
    if (!data.ok) console.error("❌ 编辑群消息失败:", data);
    return data.ok;
  } catch (e) {
    console.error("❌ editMessageText 报错:", e);
    return false;
  }
}

function escapeHtml(value = "") {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function getYangonDateTime() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Yangon",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    hourCycle: "h23"
  }).formatToParts(new Date());
  const v = Object.fromEntries(parts.map(p => [p.type, p.value]));
  return `${v.year}-${v.month}-${v.day} ${v.hour}:${v.minute}:${v.second}`;
}

// ====== 自动员工登记：仅维护当前群成员，历史统计独立保留 ======
function registerGroupMember(stats, user) {
  if (!user || user.is_bot || !user.id) return;
  const id = String(user.id);
  const name = user.username || [user.first_name, user.last_name].filter(Boolean).join(" ") || id;
  if (!stats.active_members) stats.active_members = {};
  stats.active_members[id] = {
    name,
    username: user.username || "",
    firstName: user.first_name || "",
    lastName: user.last_name || "",
    joinedOrSeenAt: Date.now()
  };

  const today = getDate(0);
  const month = today.slice(0, 7);
  if (!stats[today]) stats[today] = {};
  if (!stats[month]) stats[month] = {};
  if (!stats[today][id]) stats[today][id] = { name, count: 0 };
  else stats[today][id].name = name;
  if (!stats[month][id]) stats[month][id] = { name, count: 0 };
  else stats[month][id].name = name;
}

function removeGroupMember(stats, user) {
  if (!user || !user.id) return;
  const id = String(user.id);
  if (!stats.active_members) stats.active_members = {};
  delete stats.active_members[id];
  // 不删除每日/月度统计、history 或 cancel_log，保留完整历史。
}

// ====== 检查未转发用户 (修复版) ======
async function checkNoForwardUsers() {
  const now = new Date();
  
  // 1. 获取当前服务器绝对时间戳
  const currentTs = now.getTime(); 
  
  // 2. 计算“17.5小时前”的绝对时间戳 (从中午12:00倒推到昨天18:30，正好是17.5小时)
  // 17.5 * 60 * 60 * 1000 = 63000000 毫秒
  const startTime = currentTs - 63000000;

  const today = getDate(0);
  const month = today.slice(0, 7);

  let stats = readData();
  if (!stats[month]) return;

  // 获取管理员
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/getChatAdministrators?chat_id=${GROUP_ID}`);
  const adminData = await res.json();
  let adminIds = adminData.ok ? adminData.result.map(a => a.user.id.toString()) : [];

  let noForwardUsers = [];
  const history = stats["history"] || {};

  const activeMembers = stats.active_members || {};
  for (let userId in activeMembers) {
    if (adminIds.includes(userId)) continue;

    // 关键修正：直接用绝对时间戳比对，不管服务器在哪个时区
    const hasForwarded = Object.values(history).some(record => 
      record.userId === userId && record.timestamp >= startTime
    );

    if (!hasForwarded) {
      noForwardUsers.push({
        id: userId,
        name: activeMembers[userId].name || stats[month]?.[userId]?.name || userId
      });
    }
  }

  if (noForwardUsers.length === 0) return;

  const chunkSize = 10;
  for (let i = 0; i < noForwardUsers.length; i += chunkSize) {
    const chunk = noForwardUsers.slice(i, i + chunkSize);
    let mentions = chunk.map(u => `<a href="tg://user?id=${u.id}">${u.name}</a>`).join(" ");
    
    // ✅ 补全缺失的 text 定义
    const text = `🚨 <b>未转发任务名单：</b>\n\n${mentions}\n\n请尽快完成转发任务！`;
    
    await sendMessage(GROUP_ID, text);
  }
} // 闭合 checkNoForwardUsers 函数

// ====== webhook 测试 ======
app.get("/", (req, res) => {
  res.send("🤖 Bot is running");
});

// ====== 主逻辑 ======
app.post("/", async (req, res) => {
  try {
    console.log("📩 收到更新:", JSON.stringify(req.body));

    // ====== 管理员首次启动 Bot：允许 Bot 向管理员私聊发送 Cancel 按钮 ======
    if (req.body.message?.chat?.type === "private" && req.body.message?.text?.trim() === "/start") {
      const starterId = String(req.body.message.from?.id || "");
      if (ADMIN_IDS.includes(starterId)) {
        await sendMessage(starterId,
          "✅ Admin control is enabled. You will receive a private Cancel button for each successful forward.\nOnly configured ADMIN_IDS can cancel."
        );
      } else {
        await sendMessage(starterId, "⛔ You are not listed in ADMIN_IDS.");
      }
      return res.send("ok");
    }

    // ====== 管理员 Cancel 按钮回调 ======
    if (req.body.callback_query) {
      const query = req.body.callback_query;
      const adminId = query.from.id.toString();
      const callbackData = query.data || "";
      await telegramApi("answerCallbackQuery", { callback_query_id: query.id });

      if (!ADMIN_IDS.includes(adminId)) {
        await sendMessage(query.message.chat.id, "⛔ You are not authorized to cancel forwards.");
        return res.send("ok");
      }

      if (callbackData.startsWith("cancel:")) {
        const fingerprint = callbackData.slice(7);
        const current = readData();
        const record = current.history?.[fingerprint];
        if (!record || record.cancelled) {
          await sendMessage(query.message.chat.id, "⚠ This forward has already been cancelled or cannot be found.");
          return res.send("ok");
        }
        if (!current.pending_cancel) current.pending_cancel = {};
        current.pending_cancel[adminId] = { fingerprint, requestedAt: Date.now() };
        writeData(current);
        await sendMessage(query.message.chat.id,
          `Please reply to this message with the cancellation reason.\n\nUser: ${escapeHtml(record.userName)} (${record.userId})\nForward time: ${record.forwardTime || "N/A"}`,
          { reply_markup: { force_reply: true, selective: true } }
        );
      }
      return res.send("ok");
    }

    const msg = req.body.message;
    if (!msg) return res.send("ok");

    // ====== 管理员提交 Cancel 原因（私聊） ======
    const senderId = msg.from?.id?.toString();
    if (msg.chat.type === "private" && senderId && ADMIN_IDS.includes(senderId)) {
      const current = readData();
      const pending = current.pending_cancel?.[senderId];
      if (pending && msg.text) {
        if (!msg.text.trim()) {
          await sendMessage(msg.chat.id, "Please enter a cancellation reason (not empty).");
          return res.send("ok");
        }
        const record = current.history?.[pending.fingerprint];
        if (!record || record.cancelled) {
          delete current.pending_cancel[senderId];
          writeData(current);
          await sendMessage(msg.chat.id, "⚠ This forward has already been cancelled or cannot be found.");
          return res.send("ok");
        }

        const monthKey = record.month || (record.forwardDate || getDate(0)).slice(0, 7);
        const dayKey = record.forwardDate || getDate(0);
        if (!current[monthKey]) current[monthKey] = {};
        if (!current[monthKey][record.userId]) current[monthKey][record.userId] = { name: record.userName, count: 0 };
        const userStats = current[monthKey][record.userId];
        userStats.count = Math.max(0, Number(userStats.count || 0) - 1);
        userStats.cancelCount = Number(userStats.cancelCount || 0) + 1;

        record.cancelled = true;
        record.cancelledAt = Date.now();
        record.cancelledBy = senderId;
        record.cancelReason = msg.text.trim();
        if (!current.cancel_log) current.cancel_log = [];
        current.cancel_log.push({
          fingerprint: pending.fingerprint,
          userId: record.userId,
          userName: record.userName,
          forwardDate: record.forwardDate,
          forwardTime: record.forwardTime,
          cancelledAt: record.cancelledAt,
          cancelledBy: senderId,
          reason: record.cancelReason
        });
        delete current.pending_cancel[senderId];
        writeData(current);

        const todayKey = getDate(0);
        const todayCount = current[todayKey]?.[record.userId]?.count || 0;
        const yesterdayCount = current[getDate(-1)]?.[record.userId]?.count || 0;
        const monthCount = userStats.count;
        const cancelCount = userStats.cancelCount;
        const cancelTime = getYangonDateTime();
        const updateText =
          `❌ <b>Forward Cancelled</b>\n` +
          `👤 User: ${escapeHtml(record.userName)} (${record.userId})\n` +
          `📅 Forward Date: ${record.forwardDate || "N/A"}\n` +
          `🕒 Forward Time: ${record.forwardTime || "N/A"}\n` +
          `🌅 Today: ${todayCount}\n` +
          `🌃 Yesterday: ${yesterdayCount}\n` +
          `🧮 Month: ${monthCount}\n` +
          `❌ Cancel: ${cancelCount}\n` +
          `❌ Cancel Reason: ${escapeHtml(record.cancelReason)}\n` +
          `🕒 Cancelled At: ${cancelTime}`;
        let edited = false;
        if (record.groupMessageId) {
          edited = await editMessageText(GROUP_ID, record.groupMessageId, updateText);
        }
        if (!edited) await sendMessage(GROUP_ID, updateText);
        await sendMessage(msg.chat.id, `✅ Cancel completed. Month count: ${monthCount}; Cancel: ${cancelCount}.`);
        return res.send("ok");
      }
    }

    // ⚠️ 群判断（字符串）
    if (msg.chat.id.toString() !== GROUP_ID) {
      console.log("⛔ 非目标群:", msg.chat.id);
      return res.send("ok");
    }

    const chatId = GROUP_ID;
    const today = getDate(0);
    const yesterday = getDate(-1);
    const month = today.slice(0, 7);

    let stats = readData();

    // ====== 自动登记新加入成员 / 自动移除退群或被踢成员 ======
    if (Array.isArray(msg.new_chat_members) && msg.new_chat_members.length > 0) {
      for (const joinedUser of msg.new_chat_members) {
        registerGroupMember(stats, joinedUser);
      }
      writeData(stats);
      return res.send("ok");
    }

    if (msg.left_chat_member) {
      removeGroupMember(stats, msg.left_chat_member);
      writeData(stats);
      return res.send("ok");
    }

// ====== 加班未完成提醒 ======
const userId = msg.from.id.toString();
const overtime = stats["overtime"] || {};
const userOvertime = overtime[userId];

const textMsg = msg.text || "";
const lower = textMsg.toLowerCase();

if (
  userOvertime &&
  (
    textMsg.includes("Check Out") ||
    lower === "bye" ||
    lower.includes("bye bye")
  )
) {
  const now = new Date();
  const currentHour = now.getHours();
  const currentMinute = now.getMinutes();

  let requiredMinutes = 0;

  if (userOvertime.streak === 1) requiredMinutes = 30;
  else if (userOvertime.streak === 2) requiredMinutes = 60;
  else requiredMinutes = 120;

  const start = 12 * 60;
  const nowMinutes = currentHour * 60 + currentMinute;

  if (nowMinutes < start + requiredMinutes) {
    await sendMessage(chatId,
      "⚠ You haven't finished your overtime work yet, please continue working overtime ⚠"
    );
  }
}
    const rawUserName =
      msg.from.username ||
      `${msg.from.first_name || ""} ${msg.from.last_name || ""}`.trim();
    const userName = escapeHtml(rawUserName || userId);

    // 群内任意正常发言也会自动补登记，兼容部署前已在群里的老员工。
    registerGroupMember(stats, msg.from);
    writeData(stats);

// ====== 只统计转发 ======
if (msg.forward_date) {
  const userId = msg.from.id.toString();
  const rawUserName = msg.from.username || `${msg.from.first_name || ""} ${msg.from.last_name || ""}`.trim();
  const userName = escapeHtml(rawUserName || userId);
  
  // 1. 生成消息指纹（查重用）
  const msgFingerprint = msg.forward_from_chat 
    ? `${msg.forward_from_chat.id}_${msg.forward_from_message_id}`
    : `anon_${msg.forward_date}`;

  // 2. 获取媒体组ID（合并多图用）
  const mediaGroupId = msg.media_group_id; 

  if (!stats["history"]) stats["history"] = {};
  if (!stats["media_groups"]) stats["media_groups"] = {}; 

  // --- 步骤 1：判定是不是同一批转发的多张图 ---
  let isNewTask = true;
  if (mediaGroupId) {
    if (stats["media_groups"][mediaGroupId]) {
      // 🔴 关键：如果是同一批图的后续图片，直接静默退出，不走下面的查重逻辑
      isNewTask = false; 
    } else {
      // 记录下这个媒体组，后续的图片看到它就知道是“旧任务”了
      stats["media_groups"][mediaGroupId] = {
        userId: userId,
        timestamp: Date.now()
      };
    }
  }

  // --- 步骤 2：查重逻辑 (只有是“新任务”时才查重，防止刷屏) ---
  if (isNewTask && stats["history"][msgFingerprint]) {
    const record = stats["history"][msgFingerprint];
    const prevDate = new Date(record.timestamp);
    const timeStr = prevDate.toLocaleString('en-GB', { timeZone: 'Asia/Yangon' });

    const warningText = 
      `⚠ <b>Duplicate Forward Detected</b>\n\n` +
      `This message was already forwarded by:\n` +
      `👤 <b>User:</b> ${record.userName}\n` +
      `⏰ <b>Time:</b> ${timeStr}`;

    await sendMessage(chatId, warningText);
    return res.send("ok");
  }

  // --- 步骤 3：记录指纹 (无论是不是多图，都记入历史，防止别人偷其中一张图去发) ---
  const forwardTimestamp = Date.now();
  const forwardDate = getDate(0);
  const forwardTime = getYangonDateTime().split(" ")[1];
  stats["history"][msgFingerprint] = {
    userId: userId,
    userName: userName,
    timestamp: forwardTimestamp,
    forwardDate,
    forwardTime,
    month: month,
    cancelled: false
  };

  // --- 步骤 4：统计加分 (只有真正的新任务才发消息) ---
  if (isNewTask) {
    stats[today][userId].count += 1;
    stats[month][userId].count += 1;
    
    writeData(stats);

    const todayCount = stats[today][userId].count;
    const yesterdayCount = stats[yesterday]?.[userId]?.count || 0;
    const monthCount = stats[month][userId].count;

    const cancelCount = Number(stats[month][userId].cancelCount || 0);
    const text =
      `👤 User: ${userName} (${userId})\n` +
      `📅 Date: ${today}\n` +
      `🕒 Time: ${forwardTime}\n` +
      `🌅 Today: ${todayCount}\n` +
      `🌃 Yesterday: ${yesterdayCount}\n` +
      `🧮 Month: ${monthCount}\n` +
      `❌ Cancel: ${cancelCount}\n` +
      `❌ Cancel Reason: None`;

    const groupMessage = await sendMessage(chatId, text);
    if (groupMessage?.message_id) {
      stats["history"][msgFingerprint].groupMessageId = groupMessage.message_id;
      writeData(stats);
    }

    // 仅向 Railway ADMIN_IDS 中配置的管理员私聊发送 Cancel 控制按钮
    for (const adminId of ADMIN_IDS) {
      const controlMessage = await sendMessage(adminId,
        `🛡 <b>Forward cancellation control</b>\n👤 User: ${userName} (${userId})\n📅 Date: ${today}\n🕒 Time: ${forwardTime}\n🧮 Month: ${monthCount}`,
        { reply_markup: { inline_keyboard: [[{ text: "❌ Cancel this forward", callback_data: `cancel:${msgFingerprint}` }]] } }
      );
      if (!controlMessage) {
        console.warn(`⚠️ Cannot DM admin ${adminId}. Admin must open the bot and send /start once.`);
      }
    }
  } else {
    // 后续图片只存数据，不回话
    writeData(stats);
  }
}
// 🔴 --- 下面是你要补全的内容 --- 🔴
    res.send("ok");
  } catch (e) {
    console.error("❌ 主逻辑错误:", e);
    res.send("ok");
  }
}); 
// 🔴 --- 补全结束 --- 🔴

// ====== 启动 ======
const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
  console.log(`💾 Data file: ${FILE}`);
  console.log(`🛡 Configured admin IDs: ${ADMIN_IDS.length}`);
});

// ====== 每天定时检查 ======
let lastRunDate = ""; 

setInterval(async () => {
  const now = new Date();
  // 核心修正：强制计算缅甸时间 (UTC+6:30)，不论服务器在哪里
  const mmNow = new Date(now.getTime() + (now.getTimezoneOffset() * 60000) + (390 * 60000));

  const hour = mmNow.getHours();
  const today = getDate(0);

  // 只要到了中午 12 点，且今天还没跑过任务
  if (hour === 12 && lastRunDate !== today) {
    lastRunDate = today; // 立即锁定，防止重复执行
    console.log(`☀️ [${today} 12:00] 缅甸时间中午12点，开始执行检查...`);
    
    try {
      // 1. 发送未转发提醒
      await checkNoForwardUsers(); 

      // 2. 处理加班逻辑（延迟5秒，防止文件读写冲突）
      setTimeout(async () => {
        let stats = readData();
        const yesterday = getDate(-1);
        const month = today.slice(0, 7);
        
        // 计算昨日 18:30 的时间戳（作为判定标准）
        const yesterday1830 = new Date(mmNow);
        yesterday1830.setDate(yesterday1830.getDate() - 1);
        yesterday1830.setHours(18, 30, 0, 0);
        const startTime = yesterday1830.getTime();

        if (!stats[month]) return;
        if (!stats["overtime"]) stats["overtime"] = {};

        let notifyList = [];
        const history = stats["history"] || {};

        const activeMembers = stats.active_members || {};
        for (let userId in activeMembers) {
          // 只处理当前仍在群里的员工；已退群/被踢者不再参与加班统计。
          if (!stats[month][userId]) {
            stats[month][userId] = { name: activeMembers[userId].name || userId, count: 0 };
          }
          // 判定逻辑：检查昨天 18:30 以后是否有转发记录
          const hasForwarded = Object.values(history).some(record => 
            record.userId === userId && record.timestamp >= startTime
          );

          if (hasForwarded) continue; // 转过的跳过

          const userName = activeMembers[userId].name || stats[month][userId].name || userId;
          const last = stats["overtime"][userId];
          
          // 累计加班天数
          let streak = (last && last.lastDate === yesterday) ? last.streak + 1 : 1;
          stats["overtime"][userId] = { streak, lastDate: today };

          let otText = streak === 1 ? "加班30分钟" : (streak === 2 ? "加班1小时" : "加班2小时");
          notifyList.push(`${userName}（第${streak}次）${otText}`);
        }

        writeData(stats);

        if (notifyList.length > 0) {
          await sendMessage(LATE_GROUP_ID, "🚨 加班通知\n\n" + notifyList.join("\n") + "\n\n⚠ 连续才累计，断一天重置");
        }
      }, 5000);

    } catch (err) {
      console.error("❌ 定时任务执行失败:", err);
    }
  }
}, 30000); // 每 30 秒检查一次，确保不漏掉 12:00 窗口