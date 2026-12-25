/** 会话级操作：归档恢复、删除（单个/批量/按规则）、撤回最后一条消息。 */

import { rm, readdir } from "node:fs/promises";
import { readFileSync, copyFileSync, mkdirSync, existsSync, renameSync } from "node:fs";
import path from "node:path";
import { hasOpenTurn } from "../sessions/turn.js";
import { lazyRepair, lazyZstd, lazyValue } from "../core/lazy.js";
import { pluginDomain } from "../core/domain.js";
import {
  continueTimers, continueLocks, continueJobs, deleteLocks,
  withDeleteLock, withSessionLock, withConcurrencyGate, cancelSessionTimers,
  getScanTimer, setScanTimer, resetRuntimeStateForTest,
} from "../core/state.js";
import {
  cfg, DEFAULTS, setConfig, resolveDshHome, resolveBrowseRoot,
  readSwitch, patchSwitch, loadPluginConfig, savePluginConfig, resetAutoContinueOnStart,
  autoRenameEnabled, effectiveAutoContinue, resetSwitchGroupsForTest, deleteSwitch, getSwitchGroupsForTest,
} from "../core/config.js";
import { sessionEventsOf } from "../sessions/events.js";
import { detachSessionAgent } from "../sessions/detach.js";
import { sessionMetaOf } from "../sessions/lookup.js";
import { replaceFileSync } from "../shared/atomic-file.js";
import { markDeleted, forgetTrashed, expiredIds, loadTrash, saveTrashNow } from "./trash.js";
import { invalidateSessionListCache } from "../sessions/list-cache.js";
import { buildSessionListCached } from "../sessions/list.js";

// ---------- 插件开关配置（：落盘 <DSH_HOME>/session-conductor/config.json）----------
// 自动重命名（autoRename）与自动续跑（autoContinue）两组逐会话开关统一存放，
// 「改→写→读」走同一公共函数：
//   · 面板/API 控制 → patchSwitch(ctx, group, sessionId, patch) 改缓存 + 原子落盘 config.json
//   · 功能执行（重命名/续跑判定）→ readSwitch(group, sessionId) 读缓存
//   · 启动时 loadPluginConfig 载入文件；自动续跑额外规则：每次 DSH 启动（apply）
//     自动把所有 autoContinue 开关复位为关闭（resetAutoContinueOnStart），
//     之后用户面板逐会话决定；autoRename 不复位（保持用户设置）。

// ---------- 自动重命名分析引擎 ----------

// ---------- 自动续跑引擎 ----------

/**
 * 分析一个会话的事件流，返回「非人为中断」判定（只看最后一条回合边界）：
 *   null —— 无需续跑（正常完成 / blocked / max-tokens / 非可重试错误 / 用户取消）
 *   {kind:"interrupted"|"error"|"aborted"|"open-turn", seq, code?, message?}
 */

/**
 * 依据会话事件流判定标题应附加的状态后缀（live 视角）：
 *   open turn（未闭合回合）= 运行中；interrupted/error/冷 open-turn = 已中断；
 *   正常完成 / 用户取消 = 无后缀。
 */

// （开关统一配置见上方 switchGroups 公共模块；effectiveAutoContinue 已在其中定义，
//   下方仅保留运行判定组合层。）

// ---------- 自动续跑运行判定 ----------

/**
 * 运行期自动续跑判定：跟随会话开关（与面板开关展示一致），仅用于「运行路径」（续跑/扫描）。
 * 新增：全局闸门 autoContinueGate === "closed" 时**一切自动续跑跳过**
 * ——与 guardian 联动，防崩溃恢复后自动续跑批量建空壳。
 * （错峰定时任务移除，原「窗口内强制开启」分支已删。）
 */

// 续跑调度状态

// ---------- 手动释放（置为不活跃） ----------

// ---------- 会话列表派生数据落盘缓存（持久化 + 懒加载）----------
/**
 * 会话列表里只有三个字段必须由**事件流**推导：title（标题）、updatedAt（最后活动）、
 * interruption（中断状态）。而读冷会话事件流走官方 handle 读法
 * （persistence.open('read') → handle.read(0) → close，0.1.6 起 inspect 已失效）——
 * 整份日志解码进内存，
 * 且宿主 coordinator 会把这次 prepared 结果保留做有界复用：**每扫一遍列表 = 把全量会话重新拉进
 * 内存一次**（本机 130 会话 / 253MB 库，实测一次 /list 让 RSS 从 1.0GB 冲到 1.9GB，
 * 逼近 --max-old-space-size=2048 上限，即  修的那个堆 OOM）。
 *
 * 做法（持久性保存 + 懒加载，内存优先于速度）：
 *   ① 用 persistence.list() 拿每个会话的 **SessionPersistenceSnapshot**（`{ header, revision, ... }`；
 *      list() 只读 header 行 + 一次 stat，**不解析日志**），revision 是「该会话日志内容是否变过」的变更令牌；
 *      ⚠️ 不要探测 `listSnapshots()` —— 该 session 级方法在任何 DSH 版本里都不存在
 *      （0.1.6 里同名的 `listSnapshots(profileDir)` 是 profile 快照，另一套 API），
 *      探测永远失败会让缓存静默失效（1.2.0 修掉的正是这个）。
 *   ② 把上面三个字段连同 revision 落盘到 <DSH_HOME>/storages/dsh-session-conductor/list-cache.json；
 *   ③ 下次列列表时 **revision 没变就直接用落盘结果，一次 inspect 都不做**（懒加载核心）；
 *      只有新会话、或日志真的追加过（revision 变了）才重新解析那一条；
 *   ④ 首次运行（无缓存）需要把现有会话解析一遍（用户接受「慢一点」），解析完落盘，
 *      此后每次启动都是「读缓存 → 秒回」，且进程不再因为拉全量会话而堆爆。
 * 缓存文件随 DSH_HOME 走（resolveDshHome），不写死本机路径；损坏/版本不符按空缓存处理，绝不抛。
 */

// （会话列表构建与落盘缓存已迁入 sessions/list.js + sessions/list-cache.js）

// ---------- 取消归档 / 删除 ----------

/**
 * 取消归档。DSH 无公开 unarchive API：直接写注册表的持久化状态
 * （domain.global.set），host-apiproxy 的 domain/changed 监听会自动把
 * 新归档集合推送成 host/archived-sessions-changed 帧。
 */
export async function unarchiveSession(ctx, sessionId) {
  const registry = ctx.get("workspaceRegistry");
  if (!registry) throw new Error("workspaceRegistry 服务不可用");
  if (!registry.archivedSessionIds.includes(sessionId)) return; // 未归档，幂等
  const state = registry.state ?? registry.requireState();
  await registry.setState({
    ...state,
    archivedSessionIds: state.archivedSessionIds.filter((id) => id !== sessionId),
  });
}

/** 真删（物理删除）：拒绝运行中/续跑中 → detach → 取消归档 → 记账清理 → 删磁盘日志 → 清理遗留定时器。
 *  同一会话的并发删除排队串行执行（withDeleteLock），不做交错。
 *  ⚠️ 只由回收站调用（到期清理 / 一键清空），面板上的「删除」走 deleteSession（只打标记）。 */
export async function deleteSessionPhysically(ctx, sessionId) {
  return withDeleteLock(sessionId, async () => {
    const sessions = ctx.get("sessions");
    const workspaceRegistry = ctx.get("workspaceRegistry");

    // 0. 运行中 / 续跑中的会话拒绝删除
    const live = sessions?.get(sessionId);
    if (live && hasOpenTurn(live.events)) {
      return { ok: false, error: { code: "running", message: "会话正在运行，无法删除" } };
    }
    if (continueJobs.has(sessionId)) {
      return { ok: false, error: { code: "running", message: "会话正在自动续跑中，无法删除" } };
    }

    // 1. live 会话从 store detach → 触发 session/disposed → 前端收 host/session-removed
    if (live) {
      // 内部实现变通：sessions 服务无公开 remove；entry.detach 与 agent 拆卸同一路径。
      const entry = sessions?.store?.get(sessionId);
      entry?.detach?.();
    }

    // 2. 若已归档 → 取消归档
    await unarchiveSession(ctx, sessionId);

    // 3. 从 workspace 记账 detach（detachSession 为公开方法）
    for (const workspace of workspaceRegistry?.list() ?? []) {
      if (workspace.sessionIds.includes(sessionId)) await workspace.detachSession(sessionId);
    }

    // 4. 删除磁盘 artifact（session 目录）。sqlite 查询索引会对账自动清理。
    //    先 detach 再删文件：持久化协调器在 session/disposed 后退休该会话，
    //    不会再把它写回磁盘。
    //
    //    ⚠️ 0.2.x 已移除 `persistence.listArtifacts`：原实现整段是死代码 ——
    //    只做了 detach、**文件一个没删**，重启后会话原样回来（表现为「删除成功但没删掉」）。
    //    现在直接按 id 定位日志文件（findSessionLogById 扫 <DSH_HOME>/sessions/<project>/<id>/），
    //    取其所在目录删除。
    try {
      const { findSessionLogById, sessionsRootOf } = await import("../sessions/events.js");
      const logPath = findSessionLogById(sessionId, sessionsRootOf());
      if (logPath) {
        const sessionDir = path.dirname(logPath);
        await rm(sessionDir, { recursive: true, force: true });
        // 尽力清理空的 project 目录（会话删光后不留空壳）
        const projectDir = path.dirname(sessionDir);
        try {
          if ((await readdir(projectDir)).length === 0) await rm(projectDir, { recursive: true, force: true });
        } catch {
          // 目录非空或不可读，保留即可
        }
      }
    } catch {
      // 定位/删除失败不阻断（内存侧已 detach），文件会留下 —— 下次删除会再试
    }

    // 4.4 成员名册的「会话目录存在性」缓存立刻失效：删掉的若是某个 Team 成员的会话，
    //     /model-switch 等列表要马上不再显示它 —— 该成员的 catalog 记录仍在父会话日志里，
    //     靠列表层按「目录是否存在」过滤，不清缓存最多要多等 5s 才消失。
    try {
      const { invalidateSessionDirCache } = await import("./member-model/locate.js");
      invalidateSessionDirCache();
    } catch {
      // 缓存失效失败不影响删除本身
    }

    // 4.5 同步清理两份**落盘索引**：删掉的会话不能在索引里继续存在。
    //     面板现在先读落盘索引出列表（否则冷缓存要等 41~226 秒），索引不清就会出现
    //     「删掉了、刷新又回来」；价值索引同理（下次筛选还会把它当低价值勾出来）。
    try {
      const { forgetSessionInListCache } = await import("../sessions/list-cache.js");
      forgetSessionInListCache(ctx, sessionId);
      const { forgetValueVerdict } = await import("./value-index.js");
      forgetValueVerdict(ctx, sessionId);
    } catch {
      // 索引清理失败不影响删除本身（下次全量重建会自然 prune 掉）
    }

    // 5. 清理自动重命名 / 自动续跑开关（config.json 两组同步清，防同名会话重建后误判）
    const hadRename = deleteSwitch("autoRename", sessionId);
    const hadContinue = deleteSwitch("autoContinue", sessionId);
    if (hadRename || hadContinue) await savePluginConfig(ctx);
    const domain = await pluginDomain(ctx);
    const state = domain.global.get();
    if (state.autoRename?.[sessionId] !== void 0 || state.autoContinue?.[sessionId] !== void 0) {
      // 旧域残留清理（前落盘数据，此后开关以 config.json 为准）
      const next = { ...state, autoRename: { ...(state.autoRename ?? {}) }, autoContinue: { ...(state.autoContinue ?? {}) } };
      delete next.autoRename[sessionId];
      delete next.autoContinue[sessionId];
      await domain.global.set(next);
    }

    // 6. 清理该会话遗留的防抖定时器/续跑记账（删除后不应再有续跑/重命名调度）
    cancelSessionTimers(sessionId);

    return { ok: true };
  });
}

// ---------- 删除 = 打回收站标记 ----------

/**
 * 会话快照（回收站列表展示用）：只查便宜来源（内存 live → 落盘索引），**不跑全量列表构建**。
 * 预检/快照的成本上限是「读一次内存或索引」，不是「扫一遍所有会话日志」。
 */
async function describeForTrash(ctx, sessionId) {
  const meta = await sessionMetaOf(ctx, sessionId);
  if (!meta) return {};
  return { title: meta.title, cwd: meta.cwd, updatedAt: meta.updatedAt, archived: meta.archived };
}

/**
 * 删除会话 = **只打回收站标记**（会话文件原样保留）。
 * 运行中/续跑中仍然拒绝（删一个正在跑的会话没有意义）。
 * 真正删盘只发生在：回收站到期（保留天数可配，默认 7 天）或「一键清空」。
 */
export async function deleteSession(ctx, sessionId) {
  const result = await deleteBatchSessions(ctx, [sessionId]);
  if (result.deleted.length > 0) return { ok: true, trashed: true, batchId: result.batchId };
  const reason = result.skipped[0]?.reason ?? "error";
  const message = reason === "running" ? "会话正在运行，无法删除" : "删除失败：会话不存在或不可读";
  return { ok: false, error: { code: reason, message } };
}

/** 到期真删：把超过保留天数的条目从磁盘上删掉（只由定时器/手动清理调用）。 */
/**
 * 逐条真删：到期清理与一键清空共用同一条链路（单条失败只跳过，不影响其余）。
 * @returns Promise<{{deleted: string[], remaining: number}}>
 */
async function purgeMany(ctx, ids) {
  const deleted = [];
  for (const id of ids) {
    try {
      const result = await deleteSessionPhysically(ctx, id);
      if (result?.ok) {
        forgetTrashed(ctx, [id]);
        deleted.push(id);
      }
    } catch {
      // 单条失败跳过：下一次清理会再试，不阻断其余会话
    }
  }
  return { deleted, remaining: ids.length - deleted.length };
}

/** 到期真删：把超过保留天数的条目从磁盘上删掉（只由定时器/手动清理调用）。 */
export async function purgeExpiredTrash(ctx, now = Date.now()) {
  const ids = expiredIds(ctx, now);
  const result = await purgeMany(ctx, ids);
  if (result.deleted.length > 0) {
    saveTrashNow(ctx);
    invalidateSessionListCache();
  }
  return result;
}

/** 一键清空：立即真删回收站里的全部会话（不可恢复）。 */
export async function emptyTrash(ctx) {
  const ids = Object.keys(loadTrash(ctx).entries);
  const result = await purgeMany(ctx, ids);
  saveTrashNow(ctx);
  invalidateSessionListCache();
  return result;
}

// ---------- 撤回最后一条用户消息 ----------

/**
 * 撤回会话「最后一条用户消息」（连同它触发的整轮回复），等效于聊天软件撤回。
 * 原理：直接操作会话日志文件 session.jsonl.zstd —— 逐帧解码 → 删除最后一条
 * user/message 事件所在行及其后所有行 → 多帧写回（header 一帧 + body 一帧，
 * 带 checksum，与官方 jsonl 后端一致）→ 原文件备份到 .undo-backup/。
 * seq 无需重编号：删除的是文件尾部，前面事件 seq 0..N-1 连续不变（写回前用
 * validateSessionText 校验兜底）。
 * 安全（与 deleteSession 同一策略）：拒绝运行中/续跑中；live 空闲会话先走
 * detachSessionAgent（协调器退休）再改文件，防止内存旧事件 flush 覆盖撤回结果；
 * 会话保留在侧边栏列表（detach 链路保证），重新打开即加载撤回后的状态。
 * @returns Promise<{{ok:boolean, preview?:string, removedLineCount?:number, removedEventCount?:number,>
 *            remainingEventCount?:number, backup?:string, dryRun?:boolean, error?:{code,message}}}
 */
/**
 * 把会话回退到「指定位置之前」，并删掉该位置之后的所有事件。
 *
 * 【定位方式】三选一（优先级 atSeq > atTime > matchText；都不给 = 最后一条真实用户消息）：
 *   · atSeq     —— 事件序号（精确）
 *   · atTime    —— 时间戳（毫秒）：取第一条 time >= atTime 的事件作为目标
 *   · matchText —— 文本片段：取第一条包含它的真实用户消息（source.kind === "user"）
 *
 * 【切点怎么选】目标事件本身通常落在回合中间（例如用户消息插进正在跑的回合），
 * 直接切会产生「有 turn/start 无 turn/end」的悬挂回合。因此一律向前回退到最近的
 * `turn/end`（完整回合边界）；若退不到（会话首个回合），则退到最近的 `step/end`
 * 并补一条 `turn/end`（reason: aborted/user）——宿主校验要求 turn/end 必须对应
 * 一个已闭合 step 的 open turn，所以只能补在 step/end 之后。
 *
 * 【为什么要 detach + 清 projcache】日志只是三层状态的第一层：
 *   · 会话若还挂在内存里，协调器会把旧事件 flush 回来 → 必须先 detach；
 *   · projcache 里存着投影结果与 inheritedEventCount，截断后不清会「界面还是旧的」，
 *     甚至因「继承计数超出日志长度」让宿主拒绝恢复整条会话。
 *
 * @param {object} ctx 插件 context
 * @param {string} sessionId 会话 id
 * @param {{atSeq?: number, atTime?: number, matchText?: string, dryRun?: boolean}} [opts]
 * @returns {Promise<object>} { ok, dryRun?, cutSeq, removedEventCount, remainingEventCount, preview, backup? }
 */
export async function undoToMessage(ctx, sessionId, opts = {}) {
  const { atSeq, atTime, matchText, dryRun = false } = opts;
  return withDeleteLock(sessionId, async () => {
    const sessions = ctx.get("sessions");
    const persistence = ctx.get("sessionPersistence");

    // 0. 运行中 / 续跑中拒绝（与删除同一策略）
    const live = sessions?.get(sessionId);
    if (live && hasOpenTurn(live.events)) {
      return { ok: false, error: { code: "running", message: "会话正在运行，无法撤销（等回合结束后再试）" } };
    }
    if (continueJobs.has(sessionId)) {
      return { ok: false, error: { code: "running", message: "会话正在自动续跑中，无法撤销" } };
    }

    // 1. 定位日志文件
    const filePath = await locateSessionLogFile(ctx, sessionId);
    if (!filePath) return { ok: false, error: { code: "not-found", message: "会话日志不存在" } };

    // 2. 解码成事件列表（一行可能含多个事件，这里摊平后再定位）
    let text;
    try {
      const { decodeAllFrames } = await lazyZstd();
      text = await decodeAllFrames(readFileSync(filePath));
    } catch (e) {
      return { ok: false, error: { code: "decode-failed", message: "会话日志解码失败: " + String(e?.message ?? e) } };
    }
    const lines = String(text).split("\n").filter((l) => l.trim() !== "");
    if (lines.length < 2) return { ok: false, error: { code: "empty", message: "会话日志为空" } };
    const header = lines[0];
    const { parseLineEvents } = await lazyRepair();
    const events = [];
    for (let i = 1; i < lines.length; i += 1) {
      const parsed = parseLineEvents(lines[i]);
      if (!parsed) continue;
      for (const ev of parsed) events.push(ev);
    }
    if (events.length === 0) return { ok: false, error: { code: "empty", message: "会话日志没有事件" } };

    // 3. 定位切点（纯逻辑在 sessions/undo-core.js，可独立单测）
    const { locateCutPoint, buildTruncatedText } = await import("../sessions/undo-core.js");
    const located = locateCutPoint(events, { atSeq, atTime, matchText });
    if (!located.ok) return { ok: false, error: located.error };
    const newText = buildTruncatedText(header, events, located.cutIdx, located.closer);
    const target = located.target;
    const closer = located.closer;

    // 5. 写回前校验
    const { validateSessionText } = await lazyRepair();
    const check = validateSessionText(newText);
    if (!check.ok) {
      return { ok: false, error: { code: "invalid-after-undo", message: "撤销后日志校验失败: " + (check.problems?.[0] ?? "未知") } };
    }

    const report = {
      targetSeq: target.seq,
      targetType: target.type,
      targetTime: target.time,
      preview: located.preview,
      cutSeq: located.cut.seq,
      cutType: located.cut.type,
      closerAdded: Boolean(closer),
      removedEventCount: located.removedEventCount + (closer ? 0 : 0),
      remainingEventCount: check.eventCount,
    };
    if (dryRun) return { ok: true, dryRun: true, ...report };

    // 6. 正式执行：detach → 备份 → 原子写回 → 清投影缓存
    if (live) {
      const detach = await detachSessionAgent(ctx, sessionId);
      if (!detach?.ok) {
        return { ok: false, error: { code: "detach-failed", message: String(detach?.error?.message ?? "detach 失败") } };
      }
    }
    const backupDir = path.join(path.dirname(filePath), ".undo-backup");
    mkdirSync(backupDir, { recursive: true });
    const bak = path.join(backupDir, `${Date.now()}-${sessionId}.zstd`);
    copyFileSync(filePath, bak);

    const { encodeSessionText } = await lazyRepair();
    const newBuf = await encodeSessionText(newText);
    replaceFileSync(filePath, newBuf, { tmpSuffix: ".undotmp" });
    const cacheCleared = clearProjcacheForSession(sessionId);

    return { ok: true, ...report, backup: bak, projcacheCleared: cacheCleared };
  });
}

/** 撤销「最后一条真实用户消息及其之后」（历史语义，保留给既有调用方）。 */
export async function undoLastMessage(ctx, sessionId, { dryRun = false } = {}) {
  return undoToMessage(ctx, sessionId, { dryRun });
}

/** 定位会话日志文件（persistence 优先，退化为按 id 扫描 sessions 目录）。 */
export async function locateSessionLogFile(ctx, sessionId) {
  try {
    const persistence = ctx.get("sessionPersistence");
    if (persistence?.listArtifacts) {
      const artifacts = await persistence.listArtifacts();
      const hit = (artifacts ?? []).find((entry) => entry.header?.id === sessionId);
      if (hit?.path) return hit.path;
    }
  } catch {
    // persistence 不可用：退化为扫描
  }
  try {
    const { findSessionLogById, sessionsRootOf } = await import("../sessions/events.js");
    return findSessionLogById(sessionId, sessionsRootOf());
  } catch {
    return null;
  }
}

/**
 * 清掉某会话的投影缓存（改名而不是删除：留一份便于排查）。
 * 截断后不清会让界面仍显示旧内容，或因 inheritedEventCount 超出日志长度而拒绝恢复。
 * @returns {boolean} 是否真的移走了一个缓存文件
 */
export function clearProjcacheForSession(sessionId) {
  try {
    const home = process.env.DSH_HOME;
    if (!home) return false;
    const cachePath = path.join(home, "storages", "session_projcache", "sessions", `${sessionId}.json`);
    if (!existsSync(cachePath)) return false;
    renameSync(cachePath, `${cachePath}.stale-${Date.now()}`);
    return true;
  } catch {
    return false;
  }
}

/**
 * 批量删除：逐条复用 deleteSession（内部 per-session 串行锁 + 幂等）。
 * 运行中/续跑中的会话跳过并汇总返回，不整体失败。
 * @returns Promise<{{requested:number, deleted:string[], skipped:Array<{sessionId:string, reason:string}>}}>
 */
export async function deleteBatchSessions(ctx, sessionIds) {
  const ids = [...new Set(
    (Array.isArray(sessionIds) ? sessionIds : []).filter((id) => typeof id === "string" && id !== "")
  )];
  const skipped = [];
  const targets = [];
  const sessionsSvc = ctx.get("sessions");
  const { findSessionLogById, sessionsRootOf } = await import("../sessions/events.js");
  for (const id of ids) {
    // 运行中 / 续跑中：拒绝（删一个正在跑的会话没有意义）
    const live = sessionsSvc?.get?.(id);
    if (live && hasOpenTurn(live.events)) { skipped.push({ sessionId: id, reason: "running" }); continue; }
    if (continueJobs.has(id)) { skipped.push({ sessionId: id, reason: "running" }); continue; }
    // 存在性：live 或磁盘上确实有日志；都没有才 not-found（避免往回收站里塞垃圾 id）
    let exists = Boolean(live);
    if (!exists) {
      try { exists = Boolean(findSessionLogById(id, sessionsRootOf())); } catch { exists = false; }
    }
    if (!exists) { skipped.push({ sessionId: id, reason: "not-found" }); continue; }
    targets.push(id);
  }
  if (targets.length === 0) return { requested: ids.length, deleted: [], skipped, batchId: null };

  // 快照（回收站列表要显示标题/目录/删除时间）+ 统一批次号
  const metaById = {};
  for (const id of targets) metaById[id] = await describeForTrash(ctx, id);
  const { batchId, marked } = markDeleted(ctx, targets, metaById);

  // 列表里立刻隐藏（面板/工具都读列表与索引，两处都要失效）
  invalidateSessionListCache();
  return { requested: ids.length, deleted: marked, skipped, batchId };
}

/**
 * 按条件删除：归档状态 / 超期未活跃（updatedAt 距今 > inactiveDays 天）/ cwd 前缀（分组）/
 * 低价值会话（lowValue=true 复用价值分析判定，事件不可读的会话保守保留不删）。
 * dryRun=true 只预览命中（不执行删除）。
 * @returns Promise<{{matched:Array<{sessionId,title,cwd,archived,updatedAt,value?,reason?}>, deleted?:string[], skipped?:Array<{sessionId,reason}>}}>
 */
export async function deleteByRule(ctx, { archivedOnly = false, inactiveDays = 0, cwdPrefix = "", lowValue = false, dryRun = false } = {}) {
  // dryRun 预览（只读）用缓存列表即可 —— 每次强制重建全量列表实测 ~48s，预览没必要付这个代价；
  // **真正删除必须 force 取新数据**：「删前不拿旧列表决策」是安全设计，不能用性能换掉它。
  const sessions = await buildSessionListCached(ctx, { force: !dryRun });
  const now = Date.now();
  const dayMs = 24 * 3600 * 1000;
  const prefix = String(cwdPrefix ?? "").replace(/\/+$/, "");
  // lowValue：复用价值分析（analyzeValuesWithKeywords 的 low 集合）；事件不可读会话被
  //   保守判 high（artifact-safe），不会误删；关键词命中也判 high 不删。
  let lowById = null;
  if (lowValue) {
    const texts = {};
    const userTexts = {};
    const featuresById = {};
    for (const s of sessions) {
      try {
        const found = await sessionEventsOf(ctx, s.id);
        if (found) {
          const { lastAssistantText, lastUserText, buildValueFeatures } = await lazyValue();
          texts[s.id] = lastAssistantText(found.events);
          userTexts[s.id] = lastUserText(found.events);
          featuresById[s.id] = buildValueFeatures(found.events, s, new Date(now));
        }
      } catch {
        /* 单会话读取失败：不放入 lowById，保守保留不删 */
      }
    }
    const { analyzeValuesWithKeywords } = await lazyValue();
    const { low } = analyzeValuesWithKeywords(sessions, texts, userTexts, featuresById, [], {}, new Date(now));
    lowById = new Set(low.map((i) => i.id));
  }
  const matched = sessions.filter((s) => {
    if (archivedOnly && s.archived !== true) return false;
    if (inactiveDays > 0) {
      const updated = typeof s.updatedAt === "number" ? s.updatedAt : NaN;
      if (!Number.isFinite(updated) || now - updated < inactiveDays * dayMs) return false;
    }
    if (prefix !== "") {
      const cwd = String(s.cwd ?? "").replace(/\/+$/, "");
      if (cwd !== prefix && !cwd.startsWith(prefix + "/")) return false;
    }
    if (lowValue && !(lowById?.has(s.id) ?? false)) return false;
    return true;
  });
  const preview = matched.map((s) => {
    const entry = {
      sessionId: s.id,
      title: s.title,
      cwd: s.cwd,
      archived: s.archived === true,
      updatedAt: s.updatedAt ?? null,
    };
    if (lowValue && lowById) entry.value = "low";
    return entry;
  });
  if (dryRun) return { ok: true, dryRun: true, matched: preview };
  const batchResult = await deleteBatchSessions(ctx, preview.map((session) => session.sessionId));
  return { ok: true, dryRun: false, matched: preview, deleted: batchResult.deleted, skipped: batchResult.skipped };
}
