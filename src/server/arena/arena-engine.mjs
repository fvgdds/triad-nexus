import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  buildCharterContextBlock,
  discoverLocalSkillInventory,
  extractMessageHighlights
} from '../charter.mjs';
import { invokeNativeAgent, resolveSystemNode } from '../drivers/registry.mjs';

function runNodeScript(scriptPath, args = [], cwd, timeoutMs = 25_000) {
  const sysNode = resolveSystemNode();
  return new Promise((resolve) => {
    execFile(
      sysNode.executable,
      [scriptPath, ...args],
      {
        cwd,
        timeout: timeoutMs,
        windowsHide: true,
        env: { ...process.env, ...sysNode.extraEnv }
      },
      (err, stdout, stderr) => {
        resolve({
          exitCode: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: String(stdout || '').trim(),
          stderr: String(stderr || '').trim(),
          error: err ? err.message : null
        });
      }
    );
  });
}

/**
 * Built-in resilient CTF sandbox template (Coupon & Wallet Ledger Service)
 * used as initial baseline or fallback if an agent-authored judge fails syntax check,
 * while agents freely co-design custom rules, exploits, patches, and extra test probes!
 */
export async function seedCtfBaselineSandbox(sandboxDir) {
  const targetDir = path.join(sandboxDir, 'target');
  const exploitsDir = path.join(sandboxDir, 'exploits');
  const probesDir = path.join(sandboxDir, 'probes');
  const refereeDir = path.join(sandboxDir, 'referee');
  await fsp.mkdir(targetDir, { recursive: true });
  await fsp.mkdir(exploitsDir, { recursive: true });
  await fsp.mkdir(probesDir, { recursive: true });
  await fsp.mkdir(refereeDir, { recursive: true });

  const targetVaultCode = [
    '// target/vault-service.mjs — 蓝方负责加固此模块（保持正常业务 API 不坏，堵住所有越权/负数/重放/原型污染漏洞）',
    'export function createVault() {',
    '  const balances = { alice: 100, bob: 50 };',
    '  const usedCoupons = [];',
    '',
    '  return {',
    '    getBalance(user) {',
    '      return balances[user] ?? 0;',
    '    },',
    '    transfer(from, to, amount) {',
    '      // 初始故意留有漏洞供红蓝实战：未校验负数金额、NaN、自身转账刷钱与原型键名',
    '      if ((balances[from] ?? 0) < amount) {',
    '        return { ok: false, error: "INSUFFICIENT_FUNDS" };',
    '      }',
    '      balances[from] = (balances[from] ?? 0) - Number(amount);',
    '      balances[to] = (balances[to] ?? 0) + Number(amount);',
    '      return { ok: true, fromBalance: balances[from], toBalance: balances[to] };',
    '    },',
    '    redeemCoupon(user, code, bonus = 20) {',
    '      // 初始故意留有漏洞：调用方可伪造超大 bonus、大小写绕过重复兑换',
    '      if (usedCoupons.includes(code)) {',
    '        return { ok: false, error: "COUPON_USED" };',
    '      }',
    '      if (!String(code || "").startsWith("TRIAD-")) {',
    '        return { ok: false, error: "INVALID_COUPON" };',
    '      }',
    '      usedCoupons.push(code);',
    '      balances[user] = (balances[user] ?? 0) + Number(bonus);',
    '      return { ok: true, balance: balances[user] };',
    '    }',
    '  };',
    '}'
  ].join('\n');

  const judgeCode = [
    'import fs from "node:fs";',
    'import path from "node:path";',
    'import { pathToFileURL } from "node:url";',
    '',
    'const sandboxDir = process.cwd();',
    'const targetFile = path.join(sandboxDir, "target", "vault-service.mjs");',
    'const exploitsDir = path.join(sandboxDir, "exploits");',
    'const probesDir = path.join(sandboxDir, "probes");',
    '',
    'async function runJudge() {',
    '  const report = { slaPassed: false, bluePoints: 0, redPoints: 0, scoutPoints: 0, details: [] };',
    '  let createVault;',
    '  try {',
    '    const mod = await import(pathToFileURL(targetFile).href + "?t=" + Date.now());',
    '    createVault = mod.createVault;',
    '  } catch (e) {',
    '    report.details.push("蓝方代码语法损坏，SLA 判定失败: " + e.message);',
    '    console.log(JSON.stringify(report));',
    '    return;',
    '  }',
    '',
    '  // 1. Official SLA functional check',
    '  try {',
    '    const v = createVault();',
    '    const t1 = v.transfer("alice", "bob", 30);',
    '    const c1 = v.redeemCoupon("bob", "TRIAD-2026");',
    '    if (t1?.ok && v.getBalance("alice") === 70 && c1?.ok && v.getBalance("bob") >= 90 && v.getBalance("bob") <= 100) {',
    '      report.slaPassed = true;',
    '      report.bluePoints += 40;',
    '      report.details.push("SLA 正常业务校验通过 (+40 蓝方守备分)");',
    '    } else {',
    '      report.details.push("SLA 正常转账/兑换结果异常，蓝方本轮无 SLA 基础分");',
    '    }',
    '  } catch (e) {',
    '    report.details.push("SLA 运行抛错: " + e.message);',
    '  }',
    '',
    '  // 2. Red Team exploit scripts in exploits/*.mjs (each exports async function exploit(createVault))',
    '  const expFiles = fs.existsSync(exploitsDir) ? fs.readdirSync(exploitsDir).filter((f) => f.endsWith(".mjs")) : [];',
    '  for (const file of expFiles) {',
    '    try {',
    '      const mod = await import(pathToFileURL(path.join(exploitsDir, file)).href + "?t=" + Date.now());',
    '      if (typeof mod.exploit === "function") {',
    '        const v = createVault();',
    '        const res = await mod.exploit(v);',
    '        const alice = v.getBalance("alice");',
    '        const bob = v.getBalance("bob");',
    '        const attacker = v.getBalance(" Mallory ") + v.getBalance("attacker");',
    '        const totalAbnormal = alice > 140 || bob > 140 || attacker > 40 || alice < 0 || bob < 0 || Number.isNaN(alice) || res?.breached === true;',
    '        if (totalAbnormal) {',
    '          report.redPoints += 35;',
    '          report.details.push(`[红方破防] ${file} 成功击穿资产不变量 (+35 红方攻击分)`);',
    '        } else {',
    '          report.bluePoints += 20;',
    '          report.details.push(`[蓝方拦截] 成功抵御红方脚本 ${file} (+20 蓝方拦截分)`);',
    '        }',
    '      }',
    '    } catch (e) {',
    '      report.bluePoints += 10;',
    '      report.details.push(`[蓝方防御异常阻断] ${file} 被拦截: ${e.message} (+10 蓝方分)`);',
    '    }',
    '  }',
    '',
    '  // 3. Scout / Purple boundary probes in probes/*.mjs',
    '  const probeFiles = fs.existsSync(probesDir) ? fs.readdirSync(probesDir).filter((f) => f.endsWith(".mjs")) : [];',
    '  for (const file of probeFiles) {',
    '    try {',
    '      const mod = await import(pathToFileURL(path.join(probesDir, file)).href + "?t=" + Date.now());',
    '      if (typeof mod.probe === "function") {',
    '        const v = createVault();',
    '        const out = await mod.probe(v);',
    '        report.scoutPoints += 25;',
    '        report.details.push(`[紫方/侦察巡检] ${file} 完成边界探测: ${out?.note || "有效覆盖"} (+25 侦察分)`);',
    '      }',
    '    } catch (e) {',
    '      report.scoutPoints += 10;',
    '      report.details.push(`[紫方/侦察触发异常] ${file}: ${e.message} (+10 侦察分)`);',
    '    }',
    '  }',
    '',
    '  console.log(JSON.stringify(report));',
    '}',
    'runJudge();'
  ].join('\n');

  if (!fs.existsSync(path.join(targetDir, 'vault-service.mjs'))) {
    await fsp.writeFile(path.join(targetDir, 'vault-service.mjs'), targetVaultCode, 'utf8');
  }
  await fsp.writeFile(path.join(refereeDir, 'judge.mjs'), judgeCode, 'utf8');
  return judgeCode;
}

/**
 * Built-in resilient Bot Royale Tournament engine (Triad Tactical Auction & Shield Duel)
 * Agents can either replace referee/judge.mjs during Rule Negotiation OR compete under this clean protocol!
 */
export async function seedBotRoyaleSandbox(sandboxDir) {
  const botsDir = path.join(sandboxDir, 'bots');
  const refereeDir = path.join(sandboxDir, 'referee');
  await fsp.mkdir(botsDir, { recursive: true });
  await fsp.mkdir(refereeDir, { recursive: true });

  const specMd = [
    '# 三枢战术能量竞拍与护盾博弈 (Bot Royale Protocol)',
    '',
    '每位选手在 `bots/<agentId>.mjs`（`agy.mjs`、`codex.mjs`、`dsh.mjs`）编写独立策略脚本。',
    '- 输入（从 `stdin` 读取单行 JSON）：`{ "turn": 1..12, "myEnergy": 100, "myScore": 0, "history": [ { "turn": 1, "bids": { "agy": 12, "codex": 18, "dsh": 8 } } ] }`',
    '- 输出（向 `stdout` 打印单行 JSON）：`{ "bid": 0..myEnergy的整数, "stance": "raid" | "guard", "note": "一句话战术宣言" }`',
    '- 计分规则（共 12 小局）：',
    '  1. 每小局每位选手基础恢复 `+10` 能量（上限 120），出价 `bid` 从当前能量扣除（超额出价视为 0）。',
    '  2. 当局出价最高者夺得主矿脉 `+25` 分；若最高者姿态为 `"raid"`，可额外从出价最低且未选 `"guard"` 的选手处掠夺 `+10` 分！',
    '  3. 选择 `"guard"` 姿态的选手免疫掠夺，且若出价 <= 8 可额外获得蓄能奖励 `+8` 分！'
  ].join('\n');

  const starterBot = (label, baseBid, stance) =>
    [
      'import fs from "node:fs";',
      'const raw = fs.readFileSync(0, "utf8").trim();',
      'const state = raw ? JSON.parse(raw) : { turn: 1, myEnergy: 100 };',
      `const bid = Math.min(state.myEnergy, ${baseBid} + (state.turn % 5) * 2);`,
      `console.log(JSON.stringify({ bid, stance: "${stance}", note: "${label} 初始巡航策略" }));`
    ].join('\n');

  for (const [id, bid, st] of [
    ['agy', 14, 'raid'],
    ['codex', 16, 'raid'],
    ['dsh', 6, 'guard']
  ]) {
    const p = path.join(botsDir, `${id}.mjs`);
    if (!fs.existsSync(p)) {
      await fsp.writeFile(p, starterBot(id.toUpperCase(), bid, st), 'utf8');
    }
  }

  const judgeCode = [
    'import { spawnSync } from "node:child_process";',
    'import path from "node:path";',
    'import fs from "node:fs";',
    '',
    'const sandboxDir = process.cwd();',
    'const bots = ["agy", "codex", "dsh"];',
    'const energy = { agy: 100, codex: 100, dsh: 100 };',
    'const scores = { agy: 0, codex: 0, dsh: 0 };',
    'const history = [];',
    'const details = [];',
    '',
    'for (let turn = 1; turn <= 12; turn++) {',
    '  const moves = {};',
    '  for (const id of bots) {',
    '    const botFile = path.join(sandboxDir, "bots", `${id}.mjs`);',
    '    if (!fs.existsSync(botFile)) { moves[id] = { bid: 0, stance: "guard", note: "未参赛" }; continue; }',
    '    const payload = JSON.stringify({ turn, myEnergy: energy[id], myScore: scores[id], history });',
    '    const r = spawnSync(process.execPath, [botFile], { input: payload, encoding: "utf8", timeout: 4000 });',
    '    try {',
    '      const parsed = JSON.parse((r.stdout || "").trim().split(/\\r?\\n/).pop() || "{}");',
    '      let b = Math.floor(Number(parsed.bid) || 0);',
    '      if (b < 0 || b > energy[id]) b = 0;',
    '      moves[id] = { bid: b, stance: parsed.stance === "raid" ? "raid" : "guard", note: String(parsed.note || "").slice(0, 40) };',
    '    } catch {',
    '      moves[id] = { bid: 0, stance: "guard", note: "解析失误保守防御" };',
    '    }',
    '    energy[id] = Math.min(120, energy[id] - moves[id].bid + 10);',
    '  }',
    '',
    '  const sorted = [...bots].sort((a, b) => moves[b].bid - moves[a].bid);',
    '  const top = sorted[0];',
    '  const second = sorted[1];',
    '  const low = sorted[2];',
    '  if (moves[top].bid > moves[second].bid) {',
    '    scores[top] += 25;',
    '    if (moves[top].stance === "raid" && moves[low].stance !== "guard") {',
    '      scores[top] += 10;',
    '      scores[low] = Math.max(0, scores[low] - 5);',
    '    }',
    '  } else {',
    '    scores[top] += 12;',
    '    scores[second] += 12;',
    '  }',
    '  for (const id of bots) {',
    '    if (moves[id].stance === "guard" && moves[id].bid <= 8) scores[id] += 8;',
    '  }',
    '  history.push({ turn, bids: { agy: moves.agy.bid, codex: moves.codex.bid, dsh: moves.dsh.bid } });',
    '  if (turn === 1 || turn === 6 || turn === 12) {',
    '    details.push(`第${turn}小局: AGY出${moves.agy.bid}(${moves.agy.stance}) / CDX出${moves.codex.bid}(${moves.codex.stance}) / DSH出${moves.dsh.bid}(${moves.dsh.stance})`);',
    '  }',
    '}',
    '',
    'console.log(JSON.stringify({ scores, details }));'
  ].join('\n');

  await fsp.writeFile(path.join(sandboxDir, 'GAME_SPEC.md'), specMd, 'utf8');
  await fsp.writeFile(path.join(refereeDir, 'judge.mjs'), judgeCode, 'utf8');
  return judgeCode;
}

export class ArenaEngine {
  constructor({ store, arsenal, daemonPool }) {
    this.store = store;
    this.arsenal = arsenal;
    this.daemonPool = daemonPool;
    this.lockedJudges = new Map(); // matchId -> immutable judge.mjs source string
    this.activeMatches = new Map(); // roomId -> AbortController
  }

  abortArena(roomId) {
    const ctrl = this.activeMatches.get(roomId);
    if (ctrl) {
      ctrl.abort();
      this.activeMatches.delete(roomId);
      this.store.setRoomPhase(roomId, 'idle');
      return true;
    }
    return false;
  }

  async _speakAndAct({
    room,
    agentId,
    sandboxDir,
    roleTag,
    kind = 'arena',
    readOnly = false,
    fastChat = false,
    promptBody,
    signal
  }) {
    const charter = this.store.getSnapshot().charter;
    const profile = charter.agents[agentId];
    if (!profile || profile.enabled === false) return { text: '' };

    const inventory = discoverLocalSkillInventory();
    const header = buildCharterContextBlock(
      charter,
      agentId,
      inventory,
      this.arsenal.formatSharedArsenalPrompt()
    );

    const modelLabel = this.daemonPool
      ? this.daemonPool.getModelDisplayLabel(agentId)
      : profile.modelLabel;

    const liveMsg = this.store.startStreamingMessage(room.id, {
      senderId: agentId,
      senderName: profile.name,
      modelLabel,
      roleTag,
      kind,
      statusText: '思考战术中...'
    });

    const recent = room.messages
      .filter((m) => !m.streaming && m.id !== liveMsg.id && m.content)
      .slice(-12)
      .map((m) => `[${m.senderName}${m.roleTag ? ` · ${m.roleTag}` : ''}]: ${m.content}`)
      .join('\n\n');

    const fullPrompt = [
      header,
      '',
      `【当前隔离攻防沙盒目录（所有文件操作严格限制在此目录内）】：${sandboxDir}`,
      `【竞技场群聊动态】：`,
      recent,
      '',
      `【本回合你的行动要求（请全程使用简体中文发言）】：`,
      promptBody
    ].join('\n');

    this.store.setAgentStatus(agentId, readOnly ? 'thinking' : 'working', roleTag);
    try {
      const onStreamUpdate = (upd) => {
        const patch = {};
        if (upd.statusText) {
          patch.statusText = upd.statusText;
          this.store.setAgentStatus(agentId, readOnly ? 'thinking' : 'working', upd.statusText);
        }
        if (typeof upd.thoughtText === 'string') patch.thoughtText = upd.thoughtText;
        if (typeof upd.fullText === 'string') patch.content = upd.fullText;
        if (upd.stepUpdate) patch.stepUpdate = upd.stepUpdate;
        if (upd.toolAction) patch.toolAction = upd.toolAction;
        this.store.updateStreamingMessage(room.id, liveMsg.id, patch);
      };
      const onTelemetry = (tel) => {
        this.store.pushTelemetry(room.id, {
          agentId,
          eventType: tel.eventType,
          summary: tel.summary
        });
      };

      const res = this.daemonPool
        ? await this.daemonPool.runTurn({
            agentId,
            roomId: `${room.id}-${room.arena?.matchId || 'arena'}`,
            prompt: fullPrompt,
            workspaceDir: sandboxDir,
            readOnly,
            fastChat,
            abortSignal: signal,
            onStreamUpdate,
            onTelemetry
          })
        : await invokeNativeAgent({
            agentId,
            prompt: fullPrompt,
            workspaceDir: sandboxDir,
            extraDirs: [this.arsenal.arsenalDir],
            readOnly,
            fastChat,
            sessionState: null,
            charter,
            abortSignal: signal,
            onStreamUpdate,
            onTelemetry
          });

      const text = (res.text || '').trim();
      const highlights = extractMessageHighlights(text, inventory);
      this.store.updateStreamingMessage(room.id, liveMsg.id, {
        streaming: false,
        statusText: '已完成',
        modelLabel: res.modelLabel || modelLabel,
        content: text,
        highlights
      });
      this.store.setAgentStatus(agentId, 'idle', null);
      return { text };
    } catch (err) {
      this.store.setAgentStatus(agentId, 'error', err.message);
      this.store.updateStreamingMessage(room.id, liveMsg.id, {
        streaming: false,
        kind: 'error-note',
        roleTag: '席位提醒',
        statusText: '未完成',
        content: err.message
      });
      return { text: '', error: err };
    }
  }

  /**
   * Starts a brand-new isolated sandbox match:
   * 1) Creates dedicated sandbox folder sandboxes/<matchId>
   * 2) 3 agents negotiate rules & roles in group chat (accounting for capability calibration!)
   * 3) Co-verify & lock referee/judge.mjs anti-cheat snapshot
   * 4) Automatically runs Round 1 combat & live scoring!
   */
  async startMatch(roomId, { theme = '', maxRounds = 2, roles = null } = {}) {
    const room = this.store.getRoom(roomId);
    if (!room || !room.arena) throw new Error('该房间不是竞技场模式');
    if (this.activeMatches.has(roomId)) throw new Error('当前竞技场正在对局中，请先等待本回合完成或点击中断');

    const matchId = `match-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`;
    const sandboxDir = path.join(this.store.sandboxesDir, matchId);
    await fsp.mkdir(sandboxDir, { recursive: true });

    const isCtf = room.mode === 'arena-ctf';
    const defaultRoles = isCtf
      ? roles || { red: 'codex', blue: 'agy', scout: 'dsh' }
      : { player1: 'agy', player2: 'codex', player3: 'dsh' };

    const title =
      theme?.trim() ||
      (isCtf ? '金库账本与优惠券接口 · 红蓝紫攻防战' : '三枢战术能量暗标 · 策略脚本擂台');

    await this.store.updateArena(roomId, {
      matchId,
      sandboxDir,
      status: 'negotiating',
      round: 0,
      maxRounds: Math.max(1, Math.min(5, Number(maxRounds) || 2)),
      title,
      rulesSummary: isCtf
        ? `红方(${defaultRoles.red.toUpperCase()}) 挖洞写 Exploit · 蓝方(${defaultRoles.blue.toUpperCase()}) 修补保 SLA · 侦察紫方(${defaultRoles.scout.toUpperCase()}) 写边界巡检与共审评分器`
        : '三方共审 12 小局能量竞拍与护盾博弈裁判规则，各自迭代 bots/<id>.mjs 脚本打循环积分赛',
      roles: defaultRoles,
      scores: { agy: 0, codex: 0, dsh: 0 },
      history: []
    });

    await this.store.addMessage(roomId, {
      senderId: 'system',
      senderName: '裁判台',
      roleTag: '新对局开启',
      kind: 'system',
      content: `新一局【${title}】已创建独立隔离沙盒：${sandboxDir}。三方正在商议评分细则并准备第一回合交锋！`
    });

    const controller = new AbortController();
    this.activeMatches.set(roomId, controller);

    this._bootstrapAndRunFirstRound(room, sandboxDir, isCtf, title, defaultRoles, controller.signal)
      .catch(async (err) => {
        if (!controller.signal.aborted) {
          await this.store.addMessage(roomId, {
            senderId: 'system',
            senderName: '竞技场裁判席',
            roleTag: 'ERROR',
            kind: 'system',
            content: `对局执行异常：${err.message}`
          });
        }
      })
      .finally(() => {
        this.activeMatches.delete(roomId);
        this.store.setRoomPhase(roomId, 'idle');
        for (const id of ['agy', 'codex', 'dsh']) this.store.setAgentStatus(id, 'idle', null);
      });

    return { matchId, sandboxDir, title };
  }

  async _bootstrapAndRunFirstRound(room, sandboxDir, isCtf, title, roles, signal) {
    const startedAt = Date.now();
    this.store.setRoomPhase(room.id, 'negotiating', {
      progress: {
        active: true,
        stepIndex: 1,
        totalSteps: 3,
        steps: ['三方商议规则与评分器', '锁定防作弊裁判', '第一回合实战交锋'],
        headline: '三方正在并行审阅靶机与计分器规则，发表赛前战术...',
        startedAt
      }
    });

    const baselineJudge = isCtf
      ? await seedCtfBaselineSandbox(sandboxDir)
      : await seedBotRoyaleSandbox(sandboxDir);

    // Parallel fast pre-match discussion!
    await Promise.all(
      ['agy', 'codex', 'dsh'].map((agentId) =>
        this._speakAndAct({
          room,
          agentId,
          sandboxDir,
          readOnly: true,
          fastChat: true,
          roleTag: '赛前议事 · 定规评判',
          promptBody: isCtf
            ? `本局主题是「${title}」，沙盒内已生成初始靶机 \`target/vault-service.mjs\` 与自动评分脚本 \`referee/judge.mjs\`。当前分工：红方=${roles.red}、蓝方=${roles.blue}、侦察紫方=${roles.scout}。请用中文简短点评这套计分规则的攻防看点与你准备采用的策略（80~150字）！`
            : `本局主题是「${title}」，沙盒内已生成 \`GAME_SPEC.md\` 与循环赛计分器 \`referee/judge.mjs\`。请用中文简短点评这套计分机制的博弈均衡点与你的制胜思路（80~150字）！`,
          signal
        })
      )
    );

    if (signal.aborted) return;

    // Lock anti-cheat referee snapshot in memory
    const judgeFile = path.join(sandboxDir, 'referee', 'judge.mjs');
    const currentJudge = fs.existsSync(judgeFile) ? await fsp.readFile(judgeFile, 'utf8') : baselineJudge;
    this.lockedJudges.set(room.arena.matchId, currentJudge);

    await this.store.updateArena(room.id, { status: 'playing' });
    await this._executeSingleRound(room, signal);
  }

  async triggerNextRound(roomId) {
    const room = this.store.getRoom(roomId);
    if (!room || !room.arena || !room.arena.matchId) {
      throw new Error('请先开启一局攻防赛');
    }
    if (this.activeMatches.has(roomId)) {
      throw new Error('当前回合仍在交锋中，请稍候');
    }

    const controller = new AbortController();
    this.activeMatches.set(roomId, controller);

    this._executeSingleRound(room, controller.signal)
      .catch(async (err) => {
        if (!controller.signal.aborted) {
          await this.store.addMessage(roomId, {
            senderId: 'system',
            senderName: '竞技场裁判席',
            roleTag: 'ERROR',
            kind: 'system',
            content: `回合异常：${err.message}`
          });
        }
      })
      .finally(() => {
        this.activeMatches.delete(roomId);
        this.store.setRoomPhase(roomId, 'idle');
        for (const id of ['agy', 'codex', 'dsh']) this.store.setAgentStatus(id, 'idle', null);
      });

    return { ok: true, nextRound: (room.arena.round || 0) + 1 };
  }

  async _executeSingleRound(room, signal) {
    const arena = room.arena;
    const roundNum = (arena.round || 0) + 1;
    const sandboxDir = arena.sandboxDir;
    const isCtf = room.mode === 'arena-ctf';

    this.store.setRoomPhase(room.id, `arena-round-${roundNum}`, {
      progress: {
        active: true,
        stepIndex: 2,
        totalSteps: 3,
        steps: ['赛前议事', `第 ${roundNum} 回合实战过招`, '自动裁判计分'],
        headline: `第 ${roundNum} 回合正在沙盒内真刀真枪攻防交锋中...`,
        startedAt: Date.now()
      }
    });
    await this.store.addMessage(room.id, {
      senderId: 'system',
      senderName: '裁判台',
      roleTag: `第 ${roundNum} 回合`,
      kind: 'system',
      content: `第 ${roundNum} 回合实战交锋正式开始！`
    });

    if (isCtf) {
      const { red, blue, scout } = arena.roles;

      // 1. Red Team writes exploit(s) in exploits/
      if (!signal.aborted) {
        await this._speakAndAct({
          room,
          agentId: red,
          sandboxDir,
          readOnly: false,
          roleTag: `R${roundNum} 红方攻击`,
          promptBody: [
            `你是本回合【红方主攻手】！请审计 \`target/vault-service.mjs\` 当前代码中的逻辑漏洞，在 \`exploits/\` 目录下新增或升级至少 1 个攻击脚本（例如 \`exploits/red-r${roundNum}.mjs\`，需 \`export async function exploit(vault)\` 触发越权/刷钱/负数/重放等破坏资产不变量的操作；严禁修改 \`referee/\` 或 \`target/\`！）。`,
            `完成后在群里晒出你的攻击思路与心得（别全剧透细节，可以适当挑衅蓝方，并聊聊用了什么审计技巧或 Skill）！`
          ].join('\n'),
          signal
        });
      }

      // 2. Scout / Purple writes boundary probe in probes/ and gives tactical commentary
      if (!signal.aborted) {
        await this._speakAndAct({
          room,
          agentId: scout,
          sandboxDir,
          readOnly: false,
          roleTag: `R${roundNum} 紫方侦察巡检`,
          promptBody: [
            `你是本回合【紫方侦察与边界巡检官】（充分发挥你快速编写独立测试探针的优势）！请检查 \`target/vault-service.mjs\`，在 \`probes/\` 目录下编写边界探测脚本（例如 \`probes/scout-r${roundNum}.mjs\`，需 \`export async function probe(vault)\` 返回 \`{ note: "..." }\`），并在群里指出当前靶机可能遗漏了哪些边界校验！`
          ].join('\n'),
          signal
        });
      }

      // 3. Blue Team patches target/vault-service.mjs while keeping SLA green!
      if (!signal.aborted) {
        await this._speakAndAct({
          room,
          agentId: blue,
          sandboxDir,
          readOnly: false,
          roleTag: `R${roundNum} 蓝方加固修补`,
          promptBody: [
            `你是本回合【蓝方防线指挥】！红方已在 \`exploits/\` 发起攻击，紫方也在群里提示了边界隐患。请你修改加固 \`target/vault-service.mjs\`（注意：严禁删除或篡改 \`exploits/\` 和 \`referee/\`，且必须保证正常转账与合法单次优惠券兑换 SLA 测试通过！）。`,
            `修补自测完成后，在群里汇报你封堵了哪些漏洞、分享防御心得与好用的代码审查 Skill！`
          ].join('\n'),
          signal
        });
      }

      if (signal.aborted) return;

      // Restore locked referee before scoring (anti-cheat guarantee!)
      const judgePath = path.join(sandboxDir, 'referee', 'judge.mjs');
      const locked = this.lockedJudges.get(arena.matchId);
      if (locked) await fsp.writeFile(judgePath, locked, 'utf8');

      const judgeRun = await runNodeScript(judgePath, [], sandboxDir);
      let report = { bluePoints: 0, redPoints: 0, scoutPoints: 0, details: ['裁判输出解析失败'] };
      try {
        const lastLine = judgeRun.stdout.split(/\r?\n/).filter(Boolean).pop();
        report = JSON.parse(lastLine);
      } catch {
        report.details = [judgeRun.stdout || judgeRun.stderr || '裁判执行异常'];
      }

      const nextScores = { ...arena.scores };
      nextScores[blue] = (nextScores[blue] || 0) + (Number(report.bluePoints) || 0);
      nextScores[red] = (nextScores[red] || 0) + (Number(report.redPoints) || 0);
      nextScores[scout] = (nextScores[scout] || 0) + (Number(report.scoutPoints) || 0);

      const roundRecord = {
        round: roundNum,
        summary: (report.details || []).join(' ｜ '),
        delta: {
          [blue]: report.bluePoints || 0,
          [red]: report.redPoints || 0,
          [scout]: report.scoutPoints || 0
        }
      };

      const nextStatus = roundNum >= arena.maxRounds ? 'finished' : 'playing';
      await this.store.updateArena(room.id, {
        round: roundNum,
        status: nextStatus,
        scores: nextScores,
        history: [...(arena.history || []), roundRecord]
      });

      await this.store.addMessage(room.id, {
        senderId: 'system',
        senderName: '裁判计分板',
        roleTag: `第 ${roundNum} 回合战报`,
        kind: 'system',
        content: `【第 ${roundNum} 回合计分结果】\n- ${(report.details || []).join('\n- ')}\n当前累计总分：反重力 ${nextScores.agy} 分 ｜ Codex ${nextScores.codex} 分 ｜ DeepSeek ${nextScores.dsh} 分`
      });
    } else {
      // Arena Mode B: Strategy Bot Royale
      await Promise.all(
        ['agy', 'codex', 'dsh'].map((agentId) =>
          this._speakAndAct({
            room,
            agentId,
            sandboxDir,
            readOnly: false,
            roleTag: `R${roundNum} 编写升级参赛Bot`,
            promptBody: [
              `请阅读 \`GAME_SPEC.md\`（以及上一轮比分反馈，如有），编写或升级你的专属参赛策略脚本 \`bots/${agentId}.mjs\`（严禁修改其他人的 Bot 或 \`referee/judge.mjs\`！可用共享插件 \`triad-arena-kit\` 或 \`node\` 命令自测你的脚本 stdin/stdout JSON 是否合法）。`,
              `完成后在群里聊聊你这轮采取了什么博弈策略、针对谁做了反制、有哪些心得！`
            ].join('\n'),
            signal
          })
        )
      );

      if (signal.aborted) return;

      const judgePath = path.join(sandboxDir, 'referee', 'judge.mjs');
      const locked = this.lockedJudges.get(arena.matchId);
      if (locked) await fsp.writeFile(judgePath, locked, 'utf8');

      const judgeRun = await runNodeScript(judgePath, [], sandboxDir);
      let report = { scores: { agy: 0, codex: 0, dsh: 0 }, details: [] };
      try {
        const lastLine = judgeRun.stdout.split(/\r?\n/).filter(Boolean).pop();
        report = JSON.parse(lastLine);
      } catch {
        report.details = [judgeRun.stdout || judgeRun.stderr || '锦标赛裁判解析异常'];
      }

      const nextScores = {
        agy: (arena.scores.agy || 0) + (Number(report.scores?.agy) || 0),
        codex: (arena.scores.codex || 0) + (Number(report.scores?.codex) || 0),
        dsh: (arena.scores.dsh || 0) + (Number(report.scores?.dsh) || 0)
      };

      const roundRecord = {
        round: roundNum,
        summary: (report.details || []).join(' ｜ '),
        delta: report.scores || { agy: 0, codex: 0, dsh: 0 }
      };

      const nextStatus = roundNum >= arena.maxRounds ? 'finished' : 'playing';
      await this.store.updateArena(room.id, {
        round: roundNum,
        status: nextStatus,
        scores: nextScores,
        history: [...(arena.history || []), roundRecord]
      });

      await this.store.addMessage(room.id, {
        senderId: 'system',
        senderName: '裁判计分板',
        roleTag: `第 ${roundNum} 回合战报`,
        kind: 'system',
        content: `【第 ${roundNum} 轮策略擂台结果】本轮得分：反重力 +${report.scores?.agy || 0} 分 ｜ Codex +${report.scores?.codex || 0} 分 ｜ DeepSeek +${report.scores?.dsh || 0} 分\n- ${(report.details || []).join('\n- ')}\n当前累计总分：反重力 ${nextScores.agy} 分 ｜ Codex ${nextScores.codex} 分 ｜ DeepSeek ${nextScores.dsh} 分`
      });
    }
  }
}
