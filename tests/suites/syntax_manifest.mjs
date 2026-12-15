import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from './helpers.mjs';

export function runSyntaxAndManifestSuite() {
  console.log('[1/5] Syntax & Chrome Extension Manifest checks...');

  const jsFiles = [
    'packages/chrome-bridge/config.mjs',
    'packages/chrome-bridge/content_security.mjs',
    'packages/chrome-bridge/profile_router.mjs',
    'packages/chrome-bridge/reload_manager.mjs',
    'packages/chrome-bridge/snapshot_diff.mjs',
    'packages/chrome-bridge/snapshot_registry.mjs',
    'packages/chrome-bridge/ws_server.mjs',
    'packages/chrome-bridge/narrow_tools.mjs',
    'packages/chrome-bridge/hub.mjs',
    'packages/chrome-bridge/mcp_server.mjs',
    'packages/core-proxy/mcp_proxy.mjs',
    'chrome-extension/background.js',
    'chrome-extension/diagnostics_helpers.js',
    'chrome-extension/dom_injected.js',
    'chrome-extension/offscreen.js',
    'chrome-extension/reload_storage.js',
    'chrome-extension/snapshot_frames.js',
    'scripts/client_targets.mjs',
    'scripts/install.mjs',
    'scripts/reload_extension.mjs',
    'benchmarks/bench_tool_surface.mjs',
    'benchmarks/run_bench.mjs',
    'benchmarks/e2e_race/server.mjs',
    'tests/verify_all.mjs',
    'tests/suites/helpers.mjs',
    'tests/suites/syntax_manifest.mjs',
    'tests/suites/hub_and_chrome_e2e.mjs',
    'tests/suites/swift_ocr_and_security.mjs',
    'tests/suites/core_proxy.mjs',
    'tests/suites/extension_batch_and_frames.mjs',
    'tests/suites/reload_hub_and_routing.mjs',
    'tests/suites/reload_extension_vm_and_cli.mjs',
    'tests/suites/snapshot_diff.mjs',
    'tests/suites/v180_parity.mjs',
  ];
  for (const rel of jsFiles) {
    execFileSync(process.execPath, ['--check', path.join(REPO_ROOT, rel)]);
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'chrome-extension', 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.background.service_worker, 'background.js');
  assert.equal(manifest.background.type, 'module');
  assert.ok(fs.existsSync(path.join(REPO_ROOT, 'chrome-extension', 'offscreen.html')));
  console.log('  PASS: All JS modules & MV3 manifest valid.');
}
