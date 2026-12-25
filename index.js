import express from "express";
import fetch from "node-fetch";
import fs from "fs";
import path from "path";

const app = express();
app.use(express.json());
const LATE_GROUP_ID = process.env.LATE_GROUP_ID;
const ATTENDANCE_GROUP_ID = process.env.ATTENDANCE_GROUP_ID || "-1003303517728";
const ATTENDANCE_INGEST_SECRET = process.env.ATTENDANCE_INGEST_SECRET || "";
const ADMIN_IDS = (process.env.ADMIN_IDS || "").split(",").map(id => id.trim()).filter(Boolean);
const ADMIN_ID_SET = new Set(ADMIN_IDS);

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

// Weekly valid-forward count: Monday through Sunday in Yangon time.
// Cancelled forwards are excluded; source of truth is persistent history.
function getWeekStartDate(dateText = getDate(0)) {
  const [year, month, day] = dateText.split("-").map(Number);
  const d = new Date(Date.UTC(year, month - 1, day));
  const daysSinceMonday = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - daysSinceMonday);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

function getWeeklyForwardCount(stats, userId, dateText = getDate(0)) {
  const start = getWeekStartDate(dateText);
  const endDate = new Date(`${start}T00:00:00Z`);
  endDate.setUTCDate(endDate.getUTCDate() + 7);
  const end = `${endDate.getUTCFullYear()}-${String(endDate.getUTCMonth() + 1).padStart(2, "0")}-${String(endDate.getUTCDate()).padStart(2, "0")}`;
  return Object.values(stats.history || {}).filter(record =>
    String(record.userId) === String(userId) &&
    !record.cancelled &&
    record.forwardDate >= start &&
    record.forwardDate < end
  ).length;
}

function getYangonClock() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Yangon",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    hourCycle: "h23"
  }).formatToParts(new Date());
  const v = Object.fromEntries(parts.map(p => [p.type, p.value]));
  return {
    date: `${v.year}-${v.month}-${v.day}`,
    hour: Number(v.hour),
    minute: Number(v.minute),
    second: Number(v.second),
    minutes: Number(v.hour) * 60 + Number(v.minute)
  };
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
  const displayName = [user.first_name, user.last_name].filter(Boolean).join(" ").trim();
  const name = displayName || (user.username ? `@${user.username}` : id);
  if (!stats.active_members) stats.active_members = {};
  stats.active_members[id] = {
    name,
    username: user.username || "",
    firstName: user.first_name || "",
    lastName: user.last_name || "",
    active: true,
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

// Admin IDs configured in Railway are always excluded from No Effective,
// regardless of whether they have sent a message or are currently cached as members.
function isConfiguredAdmin(userId) {
  return ADMIN_ID_SET.has(String(userId));
}

// Backfill a previously existing Finding member when an admin supplies their Telegram ID.
function registerGroupMemberById(stats, userId, name = "") {
  const id = String(userId || "").trim();
  if (!/^\d+$/.test(id)) return false;
  if (!stats.active_members) stats.active_members = {};
  const existing = stats.active_members[id] || {};
  const displayName = String(name || existing.name || id).trim();
  stats.active_members[id] = {
    ...existing,
    name: displayName,
    username: existing.username || "",
    firstName: existing.firstName || displayName,
    lastName: existing.lastName || "",
    active: true,
    manuallyRegistered: true,
    joinedOrSeenAt: existing.joinedOrSeenAt || Date.now()
  };
  const today = getDate(0);
  const month = today.slice(0, 7);
  if (!stats[today]) stats[today] = {};
  if (!stats[month]) stats[month] = {};
  if (!stats[today][id]) stats[today][id] = { name: displayName, count: 0 };
  if (!stats[month][id]) stats[month][id] = { name: displayName, count: 0 };
  return true;
}

function removeGroupMember(stats, user) {
  if (!user || !user.id) return;
  const id = String(user.id);
  if (!stats.active_members) stats.active_members = {};
  delete stats.active_members[id];
  // 员工退群/被踢后，取消所有尚未完成的加班任务；历史统计完整保留。
  for (const [taskDate, tasks] of Object.entries(stats.overtime_tasks || {})) {
    const task = tasks && tasks[id];
    if (task && !task.completed) {
      task.active = false;
      task.cancelledByGroupLeave = true;
      task.leftGroupAt = Date.now();
      task.status = "inactive_member";
    }
  }
  // 不删除每日/月度统计、history 或 cancel_log，保留完整历史。
}

// ====== 检查未转发用户 (修复版) ======
function yangonTimestamp(dateText, hour, minute) {
  const [year, month, day] = dateText.split("-").map(Number);
  // Yangon is UTC+06:30 year-round.
  return Date.UTC(year, month - 1, day, hour, minute, 0, 0) - (390 * 60 * 1000);
}

// ====== 每日 09:30：检查昨晚 20:30 至今天 09:30 的有效转发 ======
async function checkNoForwardUsers() {
  const today = getDate(0);
  const yesterday = getDate(-1);
  const startTime = yangonTimestamp(yesterday, 20, 30);
  const endTime = yangonTimestamp(today, 9, 30);
  const stats = readData();
  const history = stats.history || {};
  const activeMembers = stats.active_members || {};

  let groupAdminIds = [];
  try {
    const adminData = await telegramApi("getChatAdministrators", { chat_id: GROUP_ID });
    if (adminData.ok) groupAdminIds = adminData.result.map(a => String(a.user.id));
  } catch (e) {
    console.error("❌ Cannot retrieve group administrators:", e);
  }
  const exemptIds = new Set([...ADMIN_IDS, ...groupAdminIds]);

  const noForwardUsers = [];
  for (const [userId, member] of Object.entries(activeMembers)) {
    if (member.active === false || isConfiguredAdmin(userId) || exemptIds.has(String(userId))) continue;
    const hasForwarded = Object.values(history).some(record =>
      String(record.userId) === String(userId) &&
      Number(record.timestamp) >= startTime &&
      Number(record.timestamp) < endTime &&
      !record.cancelled
    );
    if (!hasForwarded) {
      noForwardUsers.push({
        id: String(userId),
        name: member.name || stats[today]?.[userId]?.name || userId
      });
    }
  }

  if (!stats.overtime_tasks) stats.overtime_tasks = {};
  if (!stats.overtime_tasks[today]) stats.overtime_tasks[today] = {};
  for (const user of noForwardUsers) {
    if (!stats.overtime_tasks[today][user.id]) {
      stats.overtime_tasks[today][user.id] = {
        userId: user.id,
        userName: user.name,
        reportDate: today,
        checkedOut: false,
        completed: false,
        alerted: false,
        active: true,
        status: "pending",
        requiredMinutes: 30,
        createdAt: Date.now()
      };
    }
  }
  writeData(stats);

  if (noForwardUsers.length === 0) {
    console.log(`✅ No Effective check ${today}: no employees found.`);
    return { sent: true, count: 0 };
  }

  const mentionLines = noForwardUsers.map((u, i) =>
    `${i + 1}. <a href="tg://user?id=${u.id}">${escapeHtml(u.name)}</a> (ID: <code>${u.id}</code>)`
  );
  const text =
    `🚨 <b>No Effective Report</b>\n` +
    `📅 Date: ${today}\n` +
    `🕒 Check Window: ${yesterday} 20:30 – ${today} 09:30\n\n` +
    `<b>Employees with No Effective:</b>\n${mentionLines.join("\n")}\n\n` +
    `⚠️ You had no effective forwards during this period.\n` +
    `⏳ Required Overtime: 30 Minutes\n\n` +
    `Please complete your overtime before checking out.`;
  const sent = await sendMessage(GROUP_ID, text);
  return { sent: Boolean(sent), count: noForwardUsers.length };
}

async function finalizeOvertimeTasks(today) {
  const stats = readData();
  const tasks = stats.overtime_tasks?.[today] || {};
  const activeMembers = stats.active_members || {};
  const overdue = [];

  for (const [userId, task] of Object.entries(tasks)) {
    if (!task || task.completed || task.active === false || !activeMembers[userId]) continue;
    task.status = "not_completed_by_deadline";
    task.finalizedAt = task.finalizedAt || Date.now();
    task.finalNoticeSent = Boolean(task.finalNoticeSent);
    overdue.push({
      id: String(userId),
      name: task.userName || activeMembers[userId].name || userId,
      task
    });
  }

  if (overdue.length === 0) {
    if (!stats.scheduler_runs) stats.scheduler_runs = {};
    if (!stats.scheduler_runs[today]) stats.scheduler_runs[today] = {};
    stats.scheduler_runs[today].overtime_finalized = true;
    stats.scheduler_runs[today].overtime_finalized_at = Date.now();
    writeData(stats);
    console.log(`✅ Overtime final check ${today}: all tasks completed or inactive.`);
    return;
  }

  const unsent = overdue.filter(u => !u.task.finalNoticeSent);
  if (unsent.length === 0) return;

  const lines = unsent.map((u, i) =>
    `${i + 1}. <a href="tg://user?id=${u.id}">${escapeHtml(u.name)}</a> (ID: <code>${u.id}</code>)`
  );
  const groupText =
    `🚨 <b>Overtime Completion Check</b>\n` +
    `📅 Date: ${today}\n` +
    `⏰ Deadline: 10:00 AM (Yangon)\n\n` +
    `<b>Employees who have not completed the required 30-minute overtime:</b>\n` +
    `${lines.join("\n")}\n\n` +
    `⚠️ Please contact the employees and complete the required overtime.`;
  const groupSent = await sendMessage(ATTENDANCE_GROUP_ID, groupText);

  // Notify configured admins privately as well as the attendance group.
  const adminResults = await Promise.all(ADMIN_IDS.map(id =>
    sendMessage(id,
      `🚨 <b>Overtime not completed by 10:00 AM</b>\n` +
      `📅 Date: ${today}\n\n` +
      `${unsent.map((u, i) =>
        `${i + 1}. <a href="tg://user?id=${u.id}">${escapeHtml(u.name)}</a> (ID: <code>${u.id}</code>)`
      ).join("\n")}`
    )
  ));
  const adminSent = ADMIN_IDS.length === 0 || adminResults.some(Boolean);

  if (groupSent || adminSent) {
    for (const user of unsent) {
      user.task.finalNoticeSent = true;
      user.task.finalNoticeSentAt = Date.now();
      user.task.status = "overdue_not_completed";
    }
    if (!stats.scheduler_runs) stats.scheduler_runs = {};
    if (!stats.scheduler_runs[today]) stats.scheduler_runs[today] = {};
    stats.scheduler_runs[today].overtime_finalized = true;
    stats.scheduler_runs[today].overtime_finalized_at = Date.now();
    writeData(stats);
  }
}
// ====== 接收 X-Wallet Work Bot 的 Check Out 事件 ======
app.post("/api/integrations/attendance/events", async (req, res) => {
  try {
    if (!ATTENDANCE_INGEST_SECRET ||
        req.get("X-Attendance-Secret") !== ATTENDANCE_INGEST_SECRET) {
      return res.status(401).json({ ok: false, error: "Unauthorized" });
    }

    const payload = req.body || {};
    if (payload.action !== "checkout") {
      return res.json({ ok: true, ignored: true });
    }

    const sourceGroupId = String(payload.group_chat_id || "");
    if (sourceGroupId !== String(ATTENDANCE_GROUP_ID)) {
      return res.status(403).json({ ok: false, error: "Unexpected attendance source group" });
    }
    const userId = String(payload.telegram_user_id || "");
    const eventId = String(payload.event_id || "");
    if (!userId || !eventId) {
      return res.status(400).json({ ok: false, error: "Missing user ID or event ID" });
    }

    const stats = readData();
    if (!stats.attendance_events_seen) stats.attendance_events_seen = [];
    if (stats.attendance_events_seen.includes(eventId)) {
      return res.json({ ok: true, duplicate: true });
    }
    stats.attendance_events_seen.push(eventId);
    if (stats.attendance_events_seen.length > 5000) {
      stats.attendance_events_seen = stats.attendance_events_seen.slice(-3000);
    }

    const eventAt = payload.event_at ? new Date(payload.event_at) : new Date();
    const today = getDate(0);
    const eventLocal = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Yangon", hour: "2-digit", minute: "2-digit",
      hourCycle: "h23"
    }).format(eventAt);
    const [eventHour, eventMinute] = eventLocal.split(":").map(Number);
    const eventMinutes = eventHour * 60 + eventMinute;

    const task = stats.overtime_tasks?.[today]?.[userId];
    if (task && task.active !== false && !task.completed && eventMinutes >= 9 * 60 + 30 && eventMinutes < 10 * 60) {
      task.checkedOut = true;
      task.checkedOutAt = eventAt.getTime();
      task.attendanceName = String(payload.employee_name || task.userName || userId);
      task.alerted = true;
      task.alertedAt = Date.now();
      task.status = "checked_out_before_overtime_complete";
      writeData(stats);

      const mentionName = task.userName || task.attendanceName || userId;
      const alert =
        `⚠️ <a href="tg://user?id=${userId}">${escapeHtml(mentionName)}</a> (ID: <code>${userId}</code>)\n` +
        `⚠️ You haven't finished your overtime work yet, please continue working overtime ⚠️`;
      await sendMessage(ATTENDANCE_GROUP_ID, alert);
      await Promise.all(ADMIN_IDS.map(id =>
        sendMessage(id,
          `⚠️ Early overtime checkout detected\n` +
          `<a href="tg://user?id=${userId}">${escapeHtml(mentionName)}</a> (ID: <code>${userId}</code>)\n` +
          `Check-out: ${eventLocal}`
        )
      ));
      console.log(`⚠️ Overtime checkout alert sent for ${userId} at ${eventLocal}`);
      return res.json({ ok: true, alerted: true });
    }

    if (task && task.active !== false && eventMinutes >= 10 * 60) {
      task.checkedOut = true;
      task.completed = true;
      task.status = "completed";
      task.checkedOutAt = eventAt.getTime();
      task.completedAt = Date.now();
    }
    writeData(stats);
    return res.json({ ok: true, alerted: false });
  } catch (error) {
    console.error("❌ Attendance integration error:", error);
    return res.status(500).json({ ok: false, error: "Internal error" });
  }
});

// ====== /test 隔离测试数据：调用真实通知逻辑，结束后恢复原始业务数据 ======
async function withIsolatedAdminTestData(runTest) {
  const original = readData();
  const testUserId = "999999999999";
  const testUserName = "SaveForward Test Employee";
  const today = getDate(0);
  const fixture = {
    active_members: {
      [testUserId]: {
        name: testUserName, username: "", firstName: testUserName,
        lastName: "", active: true, joinedOrSeenAt: Date.now()
      }
    },
    history: [],
    overtime_tasks: { [today]: {} },
    scheduler_runs: {}
  };
  try {
    writeData(fixture);
    return await runTest({ testUserId, testUserName, today });
  } finally {
    writeData(original);
  }
}

// ====== webhook 测试 ======
app.get("/", (req, res) => {
  res.send("🤖 Bot is running");
});

// ====== 主逻辑 ======
app.post("/", async (req, res) => {
  try {
    console.log("📩 收到更新:", JSON.stringify(req.body));

    // ====== 管理员专用 /test：仅在机器人私信中运行 ======
    if (req.body.message?.chat?.type === "private" &&
        req.body.message?.text?.trim().split(/\\s+/)[0] === "/test") {
      const testerId = String(req.body.message.from?.id || "");
      if (!ADMIN_IDS.includes(testerId)) {
        await sendMessage(req.body.message.chat.id, "⛔ You are not authorized to use /test.");
        return res.send("ok");
      }

      const testStats = readData();
      const testToday = getDate(0);
      const activeCount = Object.values(testStats.active_members || {})
        .filter(member => member && member.active !== false).length;
      const todayTasks = testStats.overtime_tasks?.[testToday] || {};
      const pendingTasks = Object.values(todayTasks)
        .filter(task => task && !task.completed && task.active !== false).length;
      const runState = testStats.scheduler_runs?.[testToday] || {};

      await sendMessage(req.body.message.chat.id,
        `🧪 <b>SaveForward Admin Test</b>\n` +
        `📅 Yangon Date: ${testToday}\n` +
        `👥 Active Members: ${activeCount}\n` +
        `⏳ Pending Overtime Tasks: ${pendingTasks}\n` +
        `🕤 09:30 Check: ${runState.no_effective_done ? "Completed" : "Not completed"}\n` +
        `🕙 10:00 Final Check: ${runState.overtime_finalized ? "Completed" : "Not completed"}\n` +
        `🔐 Attendance Secret: ${ATTENDANCE_INGEST_SECRET ? "Configured" : "Missing"}\n\n` +
        `Select a test to run:`,
        { reply_markup: { inline_keyboard: [
          [{ text: "📋 No Effective Report", callback_data: "test:no_effective" }],
          [{ text: "⏱ 30-Minute Overtime", callback_data: "test:overtime" }],
          [{ text: "⚠️ Early Check-out Alert", callback_data: "test:early_checkout" }],
          [{ text: "🕙 10:00 Completion Check", callback_data: "test:completion" }],
          [{ text: "💾 Volume Persistence", callback_data: "test:volume" }],
          [{ text: "🔄 Refresh Status", callback_data: "test:status" }]
        ] } }
      );
      return res.send("ok");
    }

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

      if (callbackData.startsWith("test:") && query.message?.chat?.type !== "private") {
        await sendMessage(query.message.chat.id, "⛔ Please run /test in the bot private chat.");
        return res.send("ok");
      }

      if (callbackData === "test:status") {
        const testStats = readData();
        const testToday = getDate(0);
        const activeCount = Object.values(testStats.active_members || {})
          .filter(member => member && member.active !== false).length;
        const todayTasks = testStats.overtime_tasks?.[testToday] || {};
        const pendingTasks = Object.values(todayTasks)
          .filter(task => task && !task.completed && task.active !== false).length;
        const runState = testStats.scheduler_runs?.[testToday] || {};
        await sendMessage(query.message.chat.id,
          `🧪 <b>SaveForward Status</b>\n` +
          `📅 Yangon Date: ${testToday}\n` +
          `👥 Active Members: ${activeCount}\n` +
          `⏳ Pending Overtime Tasks: ${pendingTasks}\n` +
          `🕤 09:30 Check: ${runState.no_effective_done ? "Completed" : "Not completed"}\n` +
          `🕙 10:00 Final Check: ${runState.overtime_finalized ? "Completed" : "Not completed"}\n` +
          `🔐 Attendance Secret: ${ATTENDANCE_INGEST_SECRET ? "Configured" : "Missing"}`
        );
      } else if (callbackData === "test:no_effective") {
        const result = await withIsolatedAdminTestData(async () => await checkNoForwardUsers());
        await sendMessage(query.message.chat.id, result.sent ?
          "✅ No Effective Report: the real report format and production check function were executed." :
          "❌ No Effective Report could not be sent. Check forwarding group permissions.");
      } else if (callbackData === "test:overtime") {
        const result = await withIsolatedAdminTestData(async () => await checkNoForwardUsers());
        await sendMessage(query.message.chat.id, result.sent ?
          "✅ 30-Minute Overtime: the production No Effective workflow created its 30-minute task and sent the real report format. Test data has been restored." :
          "❌ 30-Minute Overtime test could not complete. Check forwarding group permissions.");
      } else if (callbackData === "test:early_checkout") {
        const result = await withIsolatedAdminTestData(async ({ testUserId, testUserName, today }) => {
          const stats = readData();
          const task = {
            userId: testUserId, userName: testUserName, reportDate: today,
            checkedOut: false, completed: false, alerted: false, active: true,
            status: "pending", requiredMinutes: 30, createdAt: Date.now()
          };
          if (!stats.overtime_tasks) stats.overtime_tasks = {};
          if (!stats.overtime_tasks[today]) stats.overtime_tasks[today] = {};
          stats.overtime_tasks[today][testUserId] = task;
          writeData(stats);

          // Same alert body and mention format as the live checkout integration.
          const alert =
            `⚠️ <a href="tg://user?id=${testUserId}">${escapeHtml(testUserName)}</a> (ID: <code>${testUserId}</code>)\n` +
            `⚠️ You haven't finished your overtime work yet, please continue working overtime ⚠️`;
          return await sendMessage(ATTENDANCE_GROUP_ID, alert);
        });
        await sendMessage(query.message.chat.id, result ?
          "✅ Early Check-out Alert: the live checkout alert format was sent using an isolated test employee." :
          "❌ Early Check-out Alert could not be sent. Check attendance group permissions.");
      } else if (callbackData === "test:completion") {
        const result = await withIsolatedAdminTestData(async ({ testUserId, testUserName, today }) => {
          const stats = readData();
          if (!stats.overtime_tasks) stats.overtime_tasks = {};
          if (!stats.overtime_tasks[today]) stats.overtime_tasks[today] = {};
          stats.overtime_tasks[today][testUserId] = {
            userId: testUserId, userName: testUserName, reportDate: today,
            checkedOut: false, completed: false, alerted: false, active: true,
            status: "pending", requiredMinutes: 30, createdAt: Date.now()
          };
          writeData(stats);
          await finalizeOvertimeTasks(today);
          return true;
        });
        await sendMessage(query.message.chat.id,
          result ? "✅ 10:00 Completion Check: the production finalization function and real overdue-notice format were executed. Test data has been restored." :
          "❌ 10:00 Completion Check failed.");
      } else if (callbackData === "test:volume") {
        const volumeFile = FILE;
        const before = readData();
        const marker = `admin_test_${Date.now()}`;
        try {
          before._admin_test_persistence = { marker, checkedAt: new Date().toISOString() };
          writeData(before);
          const after = readData();
          const passed = after._admin_test_persistence?.marker === marker;
          delete after._admin_test_persistence;
          writeData(after);
          await sendMessage(query.message.chat.id, passed ?
            `✅ Volume Persistence test passed.\nData file: ${volumeFile}\nTest marker was written, read back, and removed.` :
            `❌ Volume Persistence test failed. Marker could not be read back from ${volumeFile}.`);
        } catch (e) {
          console.error("Volume persistence test failed:", e);
          await sendMessage(query.message.chat.id,
            `❌ Volume Persistence test failed: ${escapeHtml(e.message || "write/read error")}`);
        }
      } else if (callbackData === "test:forward_group") {
        const sent = await sendMessage(GROUP_ID,
          "🧪 <b>SaveForward Test</b>\nAdmin-triggered test message. Normal forwarding statistics are not changed."
        );
        await sendMessage(query.message.chat.id,
          sent ? "✅ Test message sent to the forwarding group." :
            "❌ Could not send to the forwarding group. Check bot membership and permissions."
        );
      } else if (callbackData === "test:attendance_group") {
        const sent = await sendMessage(ATTENDANCE_GROUP_ID,
          "🧪 <b>SaveForward Attendance Test</b>\nAdmin-triggered test message. No attendance or overtime records were changed."
        );
        await sendMessage(query.message.chat.id,
          sent ? "✅ Test message sent to the attendance group." :
            "❌ Could not send to the attendance group. Check bot membership and permissions."
        );
      } else if (callbackData.startsWith("cancel:")) {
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

    // Telegram chat_member updates: reliable join/leave state changes when webhook
    // is configured with allowed_updates including "chat_member".
    if (req.body.chat_member) {
      const update = req.body.chat_member;
      if (String(update.chat?.id) === String(GROUP_ID)) {
        const user = update.new_chat_member?.user;
        const oldStatus = update.old_chat_member?.status;
        const newStatus = update.new_chat_member?.status;
        const isNowMember = ["member", "administrator", "creator"].includes(newStatus) ||
          (newStatus === "restricted" && update.new_chat_member?.is_member === true);
        const wasMember = ["member", "administrator", "creator"].includes(oldStatus) ||
          (oldStatus === "restricted" && update.old_chat_member?.is_member === true);
        const memberStats = readData();
        if (isNowMember && user) registerGroupMember(memberStats, user);
        else if (wasMember && user && ["left", "kicked"].includes(newStatus)) removeGroupMember(memberStats, user);
        writeData(memberStats);
      }
      return res.send("ok");
    }

    const msg = req.body.message;
    if (!msg) return res.send("ok");

    // Admin-only backfill for legacy Finding members who joined before this bot
    // tracked membership. Usage in bot private chat: /register <telegram_id> <name>
    if (msg.chat?.type === "private" && msg.text && ADMIN_ID_SET.has(String(msg.from?.id || ""))) {
      const registerMatch = msg.text.trim().match(/^\/register\s+(\d+)(?:\s+(.+))?$/i);
      const unregisterMatch = msg.text.trim().match(/^\/unregister\s+(\d+)$/i);
      if (registerMatch) {
        const memberStats = readData();
        registerGroupMemberById(memberStats, registerMatch[1], registerMatch[2] || "");
        writeData(memberStats);
        await sendMessage(msg.chat.id, `✅ Finding member registered for 09:30 check.\nID: <code>${registerMatch[1]}</code>\nName: ${escapeHtml(registerMatch[2] || registerMatch[1])}`);
        return res.send("ok");
      }
      if (unregisterMatch) {
        const memberStats = readData();
        removeGroupMember(memberStats, { id: unregisterMatch[1] });
        writeData(memberStats);
        await sendMessage(msg.chat.id, `✅ Finding member removed from active detection.\nID: <code>${unregisterMatch[1]}</code>`);
        return res.send("ok");
      }
    }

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
        const weeklyCount = getWeeklyForwardCount(current, record.userId, todayKey);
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
          `📊 This Week: ${weeklyCount}\n` +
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
    const weeklyCount = getWeeklyForwardCount(stats, userId, today);
    const yesterdayCount = stats[yesterday]?.[userId]?.count || 0;
    const monthCount = stats[month][userId].count;

    const cancelCount = Number(stats[month][userId].cancelCount || 0);
    const text =
      `👤 User: ${userName} (${userId})\n` +
      `📅 Date: ${today}\n` +
      `🕒 Time: ${forwardTime}\n` +
      `🌅 Today: ${todayCount}\n` +
      `📊 This Week: ${weeklyCount}\n` +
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
  console.log(`🛡 Configured admin IDs (permanent No Effective exemption): ${ADMIN_IDS.length}`);
});

// ====== 持久化定时任务：09:30 No Effective + 10:00 加班完成检查 ======
async function runYangonScheduledJobs() {
  const clock = getYangonClock();
  const today = clock.date;
  const stats = readData();
  if (!stats.scheduler_runs) stats.scheduler_runs = {};
  if (!stats.scheduler_runs[today]) stats.scheduler_runs[today] = {};
  const runState = stats.scheduler_runs[today];

  // 09:30 后执行一次；状态写入 Volume，重启后不会重复发送。
  if (clock.minutes >= 9 * 60 + 30 && !runState.no_effective_done) {
    console.log(`☀️ [${today} ${clock.hour}:${String(clock.minute).padStart(2, "0")}] Running No Effective check...`);
    const result = await checkNoForwardUsers();
    if (result.sent) {
      const latest = readData();
      if (!latest.scheduler_runs) latest.scheduler_runs = {};
      if (!latest.scheduler_runs[today]) latest.scheduler_runs[today] = {};
      latest.scheduler_runs[today].no_effective_done = true;
      latest.scheduler_runs[today].no_effective_done_at = Date.now();
      latest.scheduler_runs[today].no_effective_count = result.count;
      writeData(latest);
    }
  }

  // 10:00 后执行一次最终状态检查。若 Railway 在 10:00 后重启，也会补做检查。
  const latest = readData();
  const finalState = latest.scheduler_runs?.[today] || {};
  if (finalState.no_effective_done && clock.minutes >= 10 * 60 && !finalState.overtime_finalized) {
    console.log(`⏰ [${today}] Running 10:00 overtime completion check...`);
    await finalizeOvertimeTasks(today);
  }
}

// 每 10 秒检查一次；任务完成状态保存在持久化 Volume。
let scheduledJobsRunning = false;
setInterval(async () => {
  if (scheduledJobsRunning) return;
  scheduledJobsRunning = true;
  try {
    await runYangonScheduledJobs();
  } catch (err) {
    console.error("❌ Yangon scheduled job failed:", err);
  } finally {
    scheduledJobsRunning = false;
  }
}, 10000);
