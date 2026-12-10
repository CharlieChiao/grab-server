import { listJobs, updateJob, archiveJob } from "./jobStore.js";
import { db } from "./database.js";
import { notifyJobResult } from "./notifications.js";
import { finalizeAndRepeatGroup, stopPendingSiblingsAfterAnySuccess } from "./jobGroups.js";
import { getVenue } from "./venueRegistry.js";
import { getCredential } from "./credentialStore.js";
import { enqueueBooking } from "./requestLimiter.js";
import { getActiveDelegation } from "./delegations.js";

export const PAYMENT_TIMEOUT_MINUTES = 15;
// listSlots 是查询接口, releaseProbe 校准以 250ms 间隔探测都未触发限流, 1s 轮询安全
const PAYMENT_POLL_MS = 1000;
// 订单状态查询(有真实支付状态接口的场馆)节流: 每 10s 一次, 避免 1s 轮询打爆订单接口
const STATUS_CHECK_MS = 10000;
const polling = new Set();
const lastPolledAt = new Map();
const lastStatusCheckedAt = new Map();

// 支付窗口按场馆: 优先用实测值(paymentWindowObserved.minSeconds, 由 observePaymentWindow 回写 yml——
// 场馆真实释放节奏), +10s 缓冲防临界付款误判; 无实测时用 yml paymentTimeoutMinutes 手动配置。
// 通知与前端展示均从 paymentExpiresAt 实时换算, 精确到秒, 不再是统一的默认分钟数
function paymentWindowMs(job) {
  const raw = getVenue(job.venueId)?.meta?.raw || {};
  const observed = Number(raw.paymentWindowObserved?.minSeconds);
  if (Number.isFinite(observed) && observed > 0) return (observed + 10) * 1000;
  const minutes = Number(raw.paymentTimeoutMinutes);
  return (Number.isFinite(minutes) && minutes > 0 ? minutes : PAYMENT_TIMEOUT_MINUTES) * 60000;
}

// 实测支付窗口: 场馆主动释放场次/取消订单的时刻(自下单起算), 经适配器 savePaymentWindow 契约回写 yml
// (paymentWindowObserved 取历史最小值——检测延迟只会让观测偏大, 最小值最接近真实窗口)。
// 超时判定(我们自己设的窗口)不算观测, 只记场馆主动行为
function observePaymentWindow(job, now) {
  try {
    const venue = getVenue(job.venueId);
    if (typeof venue?.savePaymentWindow !== "function") return;
    const seconds = Math.round(paymentElapsedMs(job, now) / 1000);
    if (seconds > 0) venue.savePaymentWindow({ seconds });
  } catch { /* 非关键路径 */ }
}

// 适配器支付状态契约: paid(订单完成, 自动确认成功) / cancelled(场馆已取消, 立即判失败) / pending / null(不支持或查询失败)
async function checkVenuePaymentStatus(job) {
  const venue = getVenue(job.venueId);
  if (typeof venue?.checkPaymentStatus !== "function") return null;
  try { return await venue.checkPaymentStatus(getCredential(job.venueId, job.userId), job.result); }
  catch { return null; }
}

// 抢订成功且适配器声明"需人工支付"时进入待支付窗口(委托与非委托任务均适用), 不关心具体支付方式/支付码
export function requiresManualPayment(job, result) {
  return !!result?.success && !!result?.orderId && result?.requiresManualPayment === true;
}

export function markAwaitingPayment(job, result, elapsedMs, now = Date.now()) {
  const timeoutMs = paymentWindowMs(job);
  return updateJob(job.id, { status: "awaiting_payment", result: { ...result, success: null, message: "订单已创建，等待本人微信支付", elapsedMs, paymentStatus: "pending", paymentStartedAt: new Date(now).toISOString(), paymentExpiresAt: new Date(now + timeoutMs).toISOString(), paymentTimeoutSeconds: Math.round(timeoutMs / 1000) } });
}

export function finishPayment(jobId, now = Date.now()) {
  const job = listJobs().find((item) => item.id === jobId);
  if (!job || job.status !== "awaiting_payment") return null;
  const completed = updateJob(job.id, { status: "done", result: { ...job.result, success: true, message: "支付成功，预约已确认", paymentStatus: "paid", paidAt: new Date(now).toISOString() } });
  if (completed) {
    cancelSiblingPendingPayments(completed).catch(() => {});
    finishAndArchive(completed);
  }
  return completed;
}

// 兜底开关: 仅委托任务, 由创建任务时前端传入
export function fallbackEnabled(job) {
  return job?.delegated === true && job?.target?.ext?.fallbackBalance === true;
}

// 以 paymentStartedAt 计算实际等待 ms; 无起点时回退到窗口值
function paymentElapsedMs(job, now) {
  const startedAt = Date.parse(job.result?.paymentStartedAt || "");
  if (Number.isFinite(startedAt)) return Math.max(0, now - startedAt);
  return Number(job.result?.paymentTimeoutMinutes || PAYMENT_TIMEOUT_MINUTES) * 60000;
}

// "X 分 Y 秒" 展示, 与秒级判定精度匹配
function formatWait(ms) {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(totalSeconds / 60)} 分 ${totalSeconds % 60} 秒`;
}

// 兜底下单尝试: 次卡优先(0 元核销, 经适配器 prepareTarget 契约注入卡 uid) → 余额。
// 泛思博特等已禁余额订场的球场靠次卡兜底; 次卡不足/无卡自动落到余额, 全失败返回最后一次结果。
// 限流按下单用户分 scope: B 与 A 是不同凭证用户, 理论上银豹按用户限流, 不应互相排队(@todo 若实测触发"操作太频繁"说明按 IP 限流, 需回退为共享 scope)
async function attemptBalanceBooking(venue, job, credential, via, sinceMs, allowedPayments = null) {
  // any 策略组内已有成功成员时不再兜底下单——防止"一个成功 + 待支付兄弟超时后兜底又成功"的双重订场双份扣款
  if (job.groupUid) {
    const group = db.prepare("SELECT success_policy FROM task_groups WHERE uid=? AND status='active'").get(job.groupUid);
    if (group?.success_policy === "any") {
      const siblingDone = db.prepare("SELECT 1 FROM job_history WHERE group_uid=? AND status='done' LIMIT 1").get(job.groupUid)
        || db.prepare("SELECT 1 FROM jobs WHERE group_uid=? AND status='done' AND id!=? LIMIT 1").get(job.groupUid, job.id);
      if (siblingDone) {
        console.log(`[fallback] job=${job.id} 跳过兜底: 组内已有任务成功`);
        return { success: false, message: "组内已有任务成功，无需兜底" };
      }
    }
  }
  const tries = [];
  if (venue.payments?.timecard != null && (!allowedPayments || allowedPayments.includes("timecard"))) tries.push({ code: venue.payments.timecard, name: "次卡" });
  if (venue.payments?.balance != null && (!allowedPayments || allowedPayments.includes("balance"))) tries.push({ code: venue.payments.balance, name: "余额" });
  if (!tries.length) return { success: false, message: "该球场无可用兜底支付(次卡/余额)" };
  let last = null;
  for (const t of tries) {
    try {
      let target = { ...job.target, ext: { ...job.target.ext, payMethod: t.code } };
      if (t.code === venue.payments.timecard && typeof venue.prepareTarget === "function") {
        target = await venue.prepareTarget(target, credential); // 无可用次卡时抛错 → 落到余额
      }
      const baseProfile = venue.riskProfile || {};
      const userId = via === "owner" ? job.userId : job.createdByUserId;
      const profile = { ...baseProfile, scopeKey: `${baseProfile.scopeKey || job.venueId}:${userId}` };
      const result = await enqueueBooking(job.venueId, profile, async () => {
        console.log(`[fallback] job=${job.id} via=${via} pay=${t.name} dispatched delayFromTrigger=${Date.now() - sinceMs}ms`);
        return venue.grab(target, credential);
      });
      console.log(`[fallback] job=${job.id} via=${via} pay=${t.name} result=${result?.success ? "ok" : "fail"} ${String(result?.message || "").slice(0, 80)}`);
      if (result?.success === true) return result;
      last = result;
    } catch (error) {
      console.warn(`[fallback] job=${job.id} via=${via} pay=${t.name} error ${String(error?.message || error)}`);
      last = { success: false, message: String(error?.message || error) };
    }
  }
  return last;
}

// 余额支付抢订失败时(如授权方余额不足), 用创建任务者(A)本人凭证余额兜底下单
export async function creatorBalanceFallback(job, sinceMs = Date.now()) {
  const venue = getVenue(job.venueId);
  if (!venue) return null;
  const credential = getCredential(job.venueId, job.createdByUserId);
  if (!credential) return { success: false, message: "本人未配置该场馆凭证" };
  return attemptBalanceBooking(venue, job, credential, "creator", sinceMs);
}

// 两层兜底: 先用授权方(B)余额, 不足或未授权时改用创建任务者(A)本人余额, 确保订上场
export async function fallbackBalanceBooking(job, baseMessage, now) {
  const guard = updateJob(job.id, { status: "running", result: { ...job.result, success: null, message: `${baseMessage}，正在尝试余额支付兜底`, paymentStatus: "fallback" } });
  if (!guard) return null;
  const venue = getVenue(job.venueId);
  let ownerResult = { success: false, message: `unknown venue: ${job.venueId}` };
  if (venue) {
    const delegation = getActiveDelegation(job.userId, job.createdByUserId);
    let allowed = [];
    try { allowed = JSON.parse(delegation?.allowed_payments_json || "[]"); } catch {}
    const anyFallbackPay = (venue.payments?.timecard != null && allowed.includes("timecard")) || (venue.payments?.balance != null && allowed.includes("balance"));
    if (!delegation) ownerResult = { success: false, message: "授权已失效" };
    else if (!anyFallbackPay) ownerResult = { success: false, message: "授权方未允许余额/次卡兜底支付" };
    else {
      const credential = getCredential(job.venueId, job.userId);
      ownerResult = credential ? await attemptBalanceBooking(venue, job, credential, "owner", now, allowed) : { success: false, message: "授权方未配置场馆凭证" };
    }
  }
  let result = ownerResult;
  let message = `${baseMessage}，已自动用授权方账户兜底成功(次卡/余额)`;
  let fallbackBy = "owner";
  if (ownerResult?.success !== true) {
    // 第二层: 用创建任务者(A)本人的凭证和余额下单, 花的是 A 自己的钱, 无需 B 的授权
    if (!venue) { message = `${baseMessage}，余额兜底未成功: ${ownerResult.message}`; fallbackBy = "none"; }
    else {
      const ownCredential = getCredential(job.venueId, job.createdByUserId);
      const ownResult = ownCredential ? await attemptBalanceBooking(venue, job, ownCredential, "creator", now) : { success: false, message: "本人未配置该场馆凭证" };
      result = ownResult;
      if (ownResult?.success === true) {
        message = `${baseMessage}，授权方兜底未成功（${ownerResult.message}），已改用本人账户兜底成功(次卡/余额)`;
        fallbackBy = "creator";
      } else {
        message = `${baseMessage}，兜底未成功: ${ownerResult.message}；本人兜底: ${ownResult.message}`;
        fallbackBy = "none";
      }
    }
  }
  const paid = result?.success === true;
  const completed = updateJob(job.id, { status: paid ? "done" : "failed", result: { ...job.result, ...result, success: paid, message, paymentStatus: paid ? "fallback-paid" : "fallback-failed", paymentFallbackBy: fallbackBy, paymentFallbackAt: new Date(now).toISOString() } });
  if (completed) finishAndArchive(completed);
  return completed;
}

function releasedBaseMessage(job, now) {
  return `场次已释放，判定支付失败（实际等待 ${formatWait(paymentElapsedMs(job, now))}）`;
}

// 支付超时/场次释放后自动重订(yml: rebookOnPaymentRelease: true): 忘记付款是最常见的失败场景,
// 场次被释放且此刻仍可约时用同一凭证原目标重新下单, 给第二次付款机会(每任务最多 1 次, 防死循环)。
// 兜底(次卡/余额)优先于重订: 兜底=确定订到, 重订=再等一次微信付款。
// 返回 true 表示已重订(任务进入新的待支付窗口, 调用方跳过失败终结); false 表示不适用/重订失败, 走正常失败。
async function attemptRebookAfterRelease(job, now) {
  const venue = getVenue(job.venueId);
  if (venue?.meta?.raw?.rebookOnPaymentRelease !== true) return false;
  if (typeof venue.grab !== "function" || typeof venue.listSlots !== "function") return false;
  const rebookCount = Number(job.result?.rebookCount) || 0;
  const maxRebook = Math.max(1, Number(venue.meta?.raw?.rebookMaxCount) || 1); // yml 可配, 默认 1
  if (rebookCount >= maxRebook) return false; // 已达重订上限 → 正常失败, 不再循环
  const cred = getCredential(job.venueId, job.userId);
  if (!cred) return false;
  // 重订前再查一次场次可约性(释放检测与重订之间可能被别人抢走)
  let available = false;
  try { available = targetSlotsAvailable(job.target, await venue.listSlots({ date: job.target?.date }, cred)); } catch { return false; }
  if (!available) return false;
  console.log(`[payment-rebook] job=${job.id} 支付窗口结束但场次仍可约, 自动重新下单(第 ${rebookCount + 1} 次)`);
  let result;
  try {
    const baseProfile = venue.riskProfile || {};
    const profile = { ...baseProfile, scopeKey: `${baseProfile.scopeKey || job.venueId}:${job.userId}` };
    result = await enqueueBooking(job.venueId, profile, async () => venue.grab(job.target, cred));
  } catch (error) { result = { success: false, message: String(error?.message || error) }; }
  if (result?.success !== true) {
    console.warn(`[payment-rebook] job=${job.id} 重订失败: ${String(result?.message || "").slice(0, 120)}`);
    return false;
  }
  const rebookedAt = new Date(now).toISOString();
  if (requiresManualPayment(job, result)) {
    // 重新进入待支付窗口, 通知会以"待本人付款"(critical 级铃声)再次推送
    const awaiting = markAwaitingPayment(job, { ...result, rebookCount: rebookCount + 1, rebookedAt, message: `${result.message}（上次未付款已自动重新下单，这是第二次机会，请尽快支付）` }, Number(result.elapsedMs) || 0, now);
    if (awaiting) console.log(`[payment-rebook] job=${job.id} 重订成功, 新订单 ${result.orderId}, 进入第二轮待支付窗口`);
    return !!awaiting;
  }
  // 即时完成型成功(如余额单): 直接确认终结
  const completed = updateJob(job.id, { status: "done", result: { ...result, rebookCount: rebookCount + 1, rebookedAt, message: `${result.message}（上次未付款已自动重新下单）` } });
  if (completed) finishAndArchive(completed);
  return true;
}

// 1s 轮询检测目标场次是否重新可约(=订单已释放): 提前触发兜底或失败, 不必等满 15 分钟
export async function pollAwaitingPayments(now = Date.now()) {
  for (const job of listJobs()) {
    if (job.status !== "awaiting_payment" || polling.has(job.id) || now - (lastPolledAt.get(job.id) || 0) < PAYMENT_POLL_MS) continue;
    const expiresAt = Date.parse(job.result?.paymentExpiresAt || "");
    if (Number.isFinite(expiresAt) && expiresAt <= now) continue;
    const venue = getVenue(job.venueId);
    if (!venue || typeof venue.listSlots !== "function") continue;
    polling.add(job.id);
    lastPolledAt.set(job.id, now);
    try {
      // 订单真实状态检查(有该契约的场馆): 已付款 → 自动确认成功; 场馆已取消 → 立即判失败(不等超时)
      if (now - (lastStatusCheckedAt.get(job.id) || 0) >= STATUS_CHECK_MS) {
        lastStatusCheckedAt.set(job.id, now);
        const paymentState = await checkVenuePaymentStatus(job);
        if (paymentState === "paid") {
          const completed = updateJob(job.id, { status: "done", result: { ...job.result, success: true, message: "支付成功，预约已确认（订单状态自动确认）", paymentStatus: "paid", paidAt: new Date(now).toISOString() } });
          if (completed) { notifyJobResult(completed).catch(() => {}); archiveJob(completed.id); cancelSiblingPendingPayments(completed).catch(() => {}); finalizeAndRepeatGroup(completed.groupUid); }
          continue;
        }
        if (paymentState === "cancelled") {
          observePaymentWindow(job, now); // 场馆主动取消: 实测窗口回写
          const baseMessage = `场馆已取消订单（未在支付窗口内完成付款）`;
          if (fallbackEnabled(job)) { await fallbackBalanceBooking(job, baseMessage, now); continue; }
          if (await attemptRebookAfterRelease(job, now)) continue;
          const cancelled = updateJob(job.id, { status: "failed", result: { ...job.result, success: false, message: baseMessage, paymentStatus: "released", paymentElapsedMs: paymentElapsedMs(job, now) } });
          if (cancelled) { notifyJobResult(cancelled).catch(() => {}); archiveJob(cancelled.id); finalizeAndRepeatGroup(cancelled.groupUid); }
          continue;
        }
      }
      const slots = await venue.listSlots({ date: job.target?.date }, getCredential(job.venueId, job.userId));
      if (targetSlotsAvailable(job.target, slots)) {
        observePaymentWindow(job, now); // 场次被场馆释放(重新可约): 实测窗口回写
        if (fallbackEnabled(job)) await fallbackBalanceBooking(job, releasedBaseMessage(job, now), now);
        else if (await attemptRebookAfterRelease(job, now)) { /* 已重订进入新待支付窗口 */ }
        else failReleasedPayment(job.id, now);
      }
    } catch (error) {
      console.warn(`[payment-poll] job=${job.id} ${String(error?.message || error)}`);
    } finally {
      polling.delete(job.id);
    }
  }
}

function failReleasedPayment(jobId, now) {
  const job = listJobs().find((item) => item.id === jobId);
  if (!job || job.status !== "awaiting_payment") return null;
  const completed = updateJob(job.id, { status: "failed", result: { ...job.result, success: false, message: releasedBaseMessage(job, now), paymentStatus: "released", paymentElapsedMs: paymentElapsedMs(job, now), paymentReleasedAt: new Date(now).toISOString() } });
  if (completed) finishAndArchive(completed);
  return completed;
}

// 判定目标场次是否重新可约(供轮询释放检测使用)
export function targetSlotsAvailable(target, slots) {
  const wanted = Array.isArray(target?.courts) && target.courts.length
    ? target.courts.map((court) => typeof court === "string" ? { court, time: target.time } : { court: court.court, uid: court.courtUid, time: court.time || target.time })
    : [{ court: target?.court, uid: target?.courtUid, time: target?.time }];
  return wanted.some((item) => (slots || []).some((slot) => {
    const sameCourt = item.uid ? String(slot.uid) === String(item.uid) : String(slot.court || "") === String(item.court || "");
    const begin = String(slot.begin || "");
    const timeMatch = /(?:T|\s)(\d{2}:\d{2})/.exec(begin);
    const sameTime = !item.time || (timeMatch ? timeMatch[1] : begin.slice(0, 5)) === String(item.time).slice(0, 5);
    const available = slot.canAppoint === true || slot.canAppoint === 1 || String(slot.canAppoint).toLowerCase() === "true";
    return sameCourt && sameTime && available;
  }));
}

// 组内一个任务支付确认成功后, 自动取消其余待支付兄弟的订单并终止之——
// 彻底堵死"any 组双重订场双份扣款"(兜底路径已挡, 这里覆盖用户手动付两个待支付订单的场景)。
// 取消用适配器 cancelBooking 契约(银豹 apptUid / crland orderPayUuid 均为 result.orderId); 取消失败保持待支付由用户自行处置。
export async function cancelSiblingPendingPayments(paidJob) {
  if (!paidJob.groupUid) return;
  try {
    const group = db.prepare("SELECT success_policy FROM task_groups WHERE uid=? AND status='active'").get(paidJob.groupUid);
    if (!group || group.success_policy !== "any") return;
    const siblings = listJobs().filter((j) => j.groupUid === paidJob.groupUid && j.status === "awaiting_payment" && j.id !== paidJob.id);
    for (const sibling of siblings) {
      const venue = getVenue(sibling.venueId);
      const orderId = sibling.result?.orderId;
      if (!venue || typeof venue.cancelBooking !== "function" || !orderId) continue;
      try {
        const cancel = await venue.cancelBooking(getCredential(sibling.venueId, sibling.userId), orderId);
        if (cancel?.ok !== true) { console.warn(`[group-pay] job=${sibling.id} 兄弟订单取消失败: ${cancel?.error || "unknown"}`); continue; }
        const stopped = updateJob(sibling.id, { status: "stopped", result: { ...sibling.result, success: false, message: "组内已支付成功，本订单已自动取消（未扣款）" } });
        if (stopped) { notifyJobResult(stopped).catch(() => {}); archiveJob(stopped.id); }
        console.log(`[group-pay] job=${sibling.id} 组内已有支付成功, 已自动取消其待支付订单 ${orderId}`);
      } catch (error) { console.warn(`[group-pay] job=${sibling.id} 取消兄弟订单异常: ${String(error?.message || error)}`); }
    }
  } catch (error) { console.warn("[group-pay] cancelSiblingPendingPayments:", String(error?.message || error)); }
}

export async function expireAwaitingPayments(now = Date.now()) {
  const expired = [];
  for (const job of listJobs()) {
    if (job.status !== "awaiting_payment") continue;
    const expiresAt = Date.parse(job.result?.paymentExpiresAt || "");
    if (Number.isFinite(expiresAt) && expiresAt > now) continue;
    // 判超时前最后确认一次订单真实状态: 临界付款不再误判失败
    const finalState = await checkVenuePaymentStatus(job);
    if (finalState === "paid") {
      const completed = updateJob(job.id, { status: "done", result: { ...job.result, success: true, message: "支付成功，预约已确认（订单状态自动确认）", paymentStatus: "paid", paidAt: new Date(now).toISOString() } });
      if (completed) { expired.push(completed); cancelSiblingPendingPayments(completed).catch(() => {}); finishAndArchive(completed); }
      continue;
    }
    const baseMessage = `支付超时（实际等待 ${formatWait(paymentElapsedMs(job, now))} 未完成付款）`;
    if (fallbackEnabled(job)) { await fallbackBalanceBooking(job, baseMessage, now); continue; }
    if (await attemptRebookAfterRelease(job, now)) continue;
    const completed = updateJob(job.id, { status: "failed", result: { ...job.result, success: false, message: baseMessage, paymentStatus: "timeout", paymentElapsedMs: paymentElapsedMs(job, now), paymentTimedOutAt: new Date(now).toISOString() } });
    if (completed) { expired.push(completed); finishAndArchive(completed); }
  }
  return expired;
}

function finishAndArchive(job) {
  notifyJobResult(job).catch((error) => console.warn("[notification]", error.message));
  archiveJob(job.id);
  if (job.status === "done") {
    for (const stopped of stopPendingSiblingsAfterAnySuccess(job.groupUid, job.id)) {
      notifyJobResult(stopped).catch(() => {});
    }
  }
  finalizeAndRepeatGroup(job.groupUid);
}
