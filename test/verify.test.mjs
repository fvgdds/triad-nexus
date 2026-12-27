import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { execFile } from 'node:child_process';

import {
  DEFAULT_CHARTER,
  calibrateTasksAgainstCharter,
  discoverLocalSkillInventory,
  extractMessageHighlights
} from '../src/server/charter.mjs';
import { checkAllDriversHealth, resolveSystemNode } from '../src/server/drivers/registry.mjs';
import { SharedArsenalManager } from '../src/server/arsenal.mjs';
import { startNexusServer } from '../src/server/index.mjs';
import { seedCtfBaselineSandbox, seedBotRoyaleSandbox } from '../src/server/arena/arena-engine.mjs';

test('1. Native CLI health check detects official Antigravity, Codex, and DSH Desktop', { skip: process.env.TRIAD_TEST_NATIVE !== '1' && 'Set TRIAD_TEST_NATIVE=1 with all native clients installed' }, async () => {
  const health = await checkAllDriversHealth(DEFAULT_CHARTER);
  assert.equal(health.drivers.agy.available, true, `Antigravity missing: ${health.drivers.agy.error}`);
  assert.equal(health.drivers.codex.available, true, `Codex missing: ${health.drivers.codex.error}`);
  assert.equal(health.drivers.dsh.available, true, `DSH Desktop missing: ${health.drivers.dsh.error}`);
});

test('2. Capability Self-Awareness Charter enforces B-tier ceiling on DeepSeek', () => {
  const rawTasks = [
    { id: 'T1', title: '跨模块核心分布式引擎重构', difficulty: 'S', assignee: 'dsh' },
    { id: 'T2', title: '中等复杂度接口适配器', difficulty: 'A', assignee: 'dsh' },
    { id: 'T3', title: '独立测试数据生成器', difficulty: 'B', assignee: 'dsh' }
  ];
  const calibrated = calibrateTasksAgainstCharter(rawTasks, DEFAULT_CHARTER, 'codex');

  // S-tier task on B-ceiling dsh gets automatically reassigned to S-tier commander
  assert.equal(calibrated[0].assignee, 'codex');
  assert.ok(calibrated[0].downgradedNote?.includes('超出其设定上限'));

  // A-tier task binds S-tier reviewer guardrail
  assert.equal(calibrated[1].reviewer, 'codex');
  assert.ok(calibrated[1].downgradedNote?.includes('专项抓漏复核'));

  // B-tier task fits DeepSeek cleanly
  assert.equal(calibrated[2].assignee, 'dsh');
  assert.equal(calibrated[2].downgradedNote, null);
});

test('3. Local skill scanner & Shared Arsenal create/highlight/remove lifecycle', async () => {
  const inventory = discoverLocalSkillInventory();
  assert.ok(inventory.agy.skills.length > 0, 'Expected local Antigravity skills discovered');

  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'triad-arsenal-test-'));
  try {
    const arsenal = new SharedArsenalManager(tmpRoot);
    await arsenal.init();
    assert.ok(arsenal.listItems().length >= 2, 'Default shared skills/plugins seeded');

    const created = await arsenal.createCustomItem({
      name: 'triad-unit-demo-skill',
      kind: 'skill',
      description: '单元测试专用三方共享技能',
      syncNative: false
    });
    assert.equal(created.slug, 'triad-unit-demo-skill');
    const promptBlock = arsenal.formatSharedArsenalPrompt();
    assert.ok(promptBlock.includes('triad-unit-demo-skill'));

    const hls = extractMessageHighlights(
      '这次踩坑心得：用 frontend-design 做排版很稳，不过队友第30行遗漏了空值判断',
      inventory
    );
    assert.ok(hls.some((h) => h.type === 'catch'));
    assert.ok(hls.some((h) => h.type === 'insight'));

    await arsenal.removeItem('triad-unit-demo-skill');
    assert.ok(!arsenal.listItems().some((x) => x.slug === 'triad-unit-demo-skill'));
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('4. Dual-Mode Arena referees (Code Red/Blue CTF & Strategy Bot Royale) score accurately', async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'triad-arena-test-'));
  const sysNode = resolveSystemNode();
  const runJudge = (cwd) =>
    new Promise((resolve, reject) => {
      execFile(
        sysNode.executable,
        [path.join(cwd, 'referee', 'judge.mjs')],
        { cwd, env: { ...process.env, ...sysNode.extraEnv } },
        (err, stdout, stderr) => {
          if (err) reject(new Error(stderr || err.message));
          else resolve(JSON.parse(stdout.trim().split(/\r?\n/).pop()));
        }
      );
    });

  try {
    const handle = await startNexusServer({ port: 0, rootDir: tmpRoot, enableDaemons: false });
    try {
      // Verify HTTP bootstrap & external MCP chat endpoint
      const bootRes = await fetch(`${handle.url}/api/bootstrap`).then((r) => r.json());
      assert.equal(bootRes.ok, true);
      assert.equal(bootRes.state.rooms.length, 3);

      // Verify instant new conversation creation, model switching & room deletion
      const createdRoom = await fetch(`${handle.url}/api/rooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'collab' })
      }).then((r) => r.json());
      assert.equal(createdRoom.ok, true);
      assert.equal(createdRoom.room.name, '新对话');

      const modelSwitch = await fetch(`${handle.url}/api/models/codex`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modelId: 'fixture-model-high', effort: 'high' })
      }).then((r) => r.json());
      assert.equal(modelSwitch.ok, true);

      const delRoom = await fetch(`${handle.url}/api/rooms/${createdRoom.room.id}`, {
        method: 'DELETE'
      }).then((r) => r.json());
      assert.equal(delRoom.ok, true);

      // Verify native image upload & serving endpoint (1x1 transparent PNG)
      const tinyPng =
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
      const uploadRes = await fetch(`${handle.url}/api/upload-image`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'demo.png', dataUrl: tinyPng })
      }).then((r) => r.json());
      assert.equal(uploadRes.ok, true);
      assert.ok(uploadRes.image.url.startsWith('/api/uploads/'));
      const servedImg = await fetch(`${handle.url}${uploadRes.image.url}`);
      assert.equal(servedImg.status, 200);
      assert.equal(servedImg.headers.get('content-type'), 'image/png');

      const postRes = await fetch(`${handle.url}/api/rooms/room-main-collab/external-post`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          senderId: 'codex',
          content: '实战心得：建议启用 triad-gap-hunter 检查刚才遗漏的超时清理逻辑。'
        })
      }).then((r) => r.json());
      assert.equal(postRes.ok, true);
      assert.ok(postRes.message.highlights.some((h) => h.type === 'catch'));

      // Verify static pure-Chinese UI HTML serving
      const htmlRes = await fetch(`${handle.url}/`).then((r) => r.text());
      assert.ok(htmlRes.includes('三枢') && htmlRes.includes('开启新对话'));
    } finally {
      await handle.close();
    }

    // Also verify Arena CTF & Bot Royale referee sandboxes end-to-end
    const ctfDir = path.join(tmpRoot, 'ctf-check');
    const botDir = path.join(tmpRoot, 'bot-check');
    await seedCtfBaselineSandbox(ctfDir);
    await fsp.writeFile(
      path.join(ctfDir, 'exploits', 'red-test.mjs'),
      'export async function exploit(vault) { vault.redeemCoupon("bob", "TRIAD-X", 9999); }',
      'utf8'
    );
    const ctfReport = await runJudge(ctfDir);
    assert.equal(ctfReport.slaPassed, true);
    assert.equal(ctfReport.bluePoints, 40);
    assert.equal(ctfReport.redPoints, 35);

    await seedBotRoyaleSandbox(botDir);
    const botReport = await runJudge(botDir);
    assert.ok(
      (botReport.scores.agy + botReport.scores.codex + botReport.scores.dsh) > 0,
      'Bot Royale tournament awarded points'
    );
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});
