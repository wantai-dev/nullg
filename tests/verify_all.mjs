#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCoreProxySuite } from './suites/core_proxy.mjs';
import { runExtensionBatchAndFramesSuite } from './suites/extension_batch_and_frames.mjs';
import { runHubAndChromeE2ESuite } from './suites/hub_and_chrome_e2e.mjs';
import { runReloadExtensionVmAndCliSuite } from './suites/reload_extension_vm_and_cli.mjs';
import { runReloadHubAndRoutingSuite } from './suites/reload_hub_and_routing.mjs';
import { runSnapshotDiffSuite } from './suites/snapshot_diff.mjs';
import { runSwiftEofCleanupSuite, runSwiftOcrAndSecuritySuite } from './suites/swift_ocr_and_security.mjs';
import { runSyntaxAndManifestSuite } from './suites/syntax_manifest.mjs';
import { runV101HardeningSuite } from './suites/v101_hardening.mjs';
import { runV180ParitySuite } from './suites/v180_parity.mjs';

async function runTests(createBridgeHub, testHubConfigDir) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-verify-'));
  try {
    runSyntaxAndManifestSuite();
    await runHubAndChromeE2ESuite({ tempRoot, createBridgeHub });
    await runSnapshotDiffSuite({ tempRoot, createBridgeHub });

    const swiftCtx = await runSwiftOcrAndSecuritySuite({ tempRoot });
    await runCoreProxySuite({ tempRoot, ...swiftCtx });
    await runExtensionBatchAndFramesSuite({ badRegRes: swiftCtx.badRegRes });
    await runReloadHubAndRoutingSuite({ tempRoot, createBridgeHub, testHubConfigDir });
    await runReloadExtensionVmAndCliSuite({ tempRoot });
    await runV180ParitySuite({ tempRoot, createBridgeHub, ...swiftCtx });
    await runV101HardeningSuite({ tempRoot, createBridgeHub, cuBin: swiftCtx.cuBin });

    console.log(
      `  PASS: Swift MCP v1.8.0 core suite verified (Accessibility=${swiftCtx.permData.accessibilityGranted}, ScreenRecording=${swiftCtx.permData.screenRecordingGranted}, Displays=${swiftCtx.permData.displays.length}, OCR="${swiftCtx.joinedText}" @ (${swiftCtx.firstHit.centerX},${swiftCtx.firstHit.centerY})).`
    );

    await runSwiftEofCleanupSuite({
      tempRoot,
      cuBin: swiftCtx.cuBin,
      effectiveTestOcrRev: swiftCtx.effectiveTestOcrRev,
    });
    console.log('[5/5] ALL VERIFICATION CHECKS PASSED.');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

const TEST_HUB_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-verify-hub-cfg-'));
try {
  process.env.AGY_CHROME_BRIDGE_CONFIG_DIR = TEST_HUB_CONFIG_DIR;
  const { createBridgeHub } = await import('../packages/chrome-bridge/hub.mjs');
  await runTests(createBridgeHub, TEST_HUB_CONFIG_DIR);
} catch (err) {
  console.error('VERIFICATION FAILED:', err);
  process.exitCode = 1;
} finally {
  try { fs.rmSync(TEST_HUB_CONFIG_DIR, { recursive: true, force: true }); } catch {}
}
