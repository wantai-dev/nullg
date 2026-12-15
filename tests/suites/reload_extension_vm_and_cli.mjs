import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { REPO_ROOT, inlineExtensionBackgroundSource } from './helpers.mjs';

export async function runReloadExtensionVmAndCliSuite({ tempRoot }) {
    // Extension background.js reload_extension state machine checks (vm)
    {
      const stripped = inlineExtensionBackgroundSource();
      const wsSent = [];
      const activeBgTimers = new Map();
      let nextBgTimerId = 1;
      let scheduledFn = null;
      let throwOnReload = false;
      let reloadAvailable = true;
      let actionClickHandler = null;
      let wsCloseCalls = 0;
      const mockStorage = new Map();
      const consoleErrors = [];
      const bgCtx = vm.createContext({
        console: { error: (...a) => consoleErrors.push(a.join(' ')), log: () => {}, warn: () => {} },
        crypto,
        navigator: { userAgent: 'vm-test' },
        WebSocket: { OPEN: 1, CONNECTING: 0 },
        setTimeout: (fn) => {
          const id = nextBgTimerId++;
          activeBgTimers.set(id, fn);
          scheduledFn = fn;
          return id;
        },
        clearTimeout: (id) => {
          activeBgTimers.delete(id);
          const vals = Array.from(activeBgTimers.values());
          scheduledFn = vals.length > 0 ? vals[vals.length - 1] : null;
        },
        setInterval: () => 1,
        clearInterval: () => {},
        chrome: {
          storage: {
            local: {
              get: async (keys) => {
                const out = {};
                if (keys === null || keys === undefined) {
                  for (const [k, v] of mockStorage.entries()) out[k] = v;
                  return out;
                }
                const list = Array.isArray(keys) ? keys : [keys];
                for (const k of list) if (mockStorage.has(k)) out[k] = mockStorage.get(k);
                return out;
              },
              set: async (obj) => {
                for (const [k, v] of Object.entries(obj)) mockStorage.set(k, v);
              },
              remove: async (keys) => {
                for (const k of keys) mockStorage.delete(k);
              },
            },
          },
          runtime: {
            getManifest: () => ({ version: '1.6.0' }),
            get reload() {
              if (!reloadAvailable) return undefined;
              return () => {
                if (throwOnReload) throw new Error('boom_reload');
              };
            },
            onStartup: { addListener: () => {} },
            onInstalled: { addListener: () => {} },
            onMessage: { addListener: () => {} },
          },
          action: {
            setBadgeText: () => Promise.resolve(),
            setBadgeBackgroundColor: () => Promise.resolve(),
            onClicked: { addListener: (fn) => { actionClickHandler = fn; } },
          },
          alarms: { create: () => {}, onAlarm: { addListener: () => {} } },
          tabs: {
            onCreated: { addListener: () => {} },
            onRemoved: { addListener: () => {} },
            onUpdated: { addListener: () => {} },
          },
          windows: { onFocusChanged: { addListener: () => {} } },
          debugger: { onDetach: { addListener: () => {} } },
        },
      });
      vm.runInContext(`${stripped}\nws = { readyState: 1, send: (s) => __wsSent.push(JSON.parse(s)), close: () => __onWsClose() };\nsocketWelcomed = true;`, Object.assign(bgCtx, { __wsSent: wsSent, __onWsClose: () => { wsCloseCalls += 1; } }));
      reloadAvailable = false;
      const rNoFn = await vm.runInContext('executeCommand("reload_extension", {})', bgCtx);
      assert.equal(rNoFn.ok, false);
      assert.equal(rNoFn.error, 'runtime_reload_unavailable');
      reloadAvailable = true;
      for (const badDelay of [null, '', true, 1.5, 19, 1001, '60']) {
        bgCtx.__bd = badDelay;
        const rBad = await vm.runInContext('executeCommand("reload_extension", { delayMs: __bd })', bgCtx);
        assert.equal(rBad.ok, false, `Expected invalid delayMs rejection for ${JSON.stringify(badDelay)}`);
      }
      const rBusy = await vm.runInContext('(activeCommandCount = 2, executeCommand("reload_extension", {}))', bgCtx);
      assert.equal(rBusy.ok, false);
      assert.equal(rBusy.error, 'extension_busy_in_flight_command');
      vm.runInContext('activeCommandCount = 1;', bgCtx);
      throwOnReload = true;
      const rNoNonce = await vm.runInContext('executeCommand("reload_extension", { delayMs: 45 })', bgCtx);
      assert.equal(rNoNonce.ok, false);
      assert.match(rNoNonce.error || '', /reloadNonce/);
      const rExpiredDl = await vm.runInContext('executeCommand("reload_extension", { delayMs: 45, reloadNonce: "n-exp", deadlineEpochMs: Date.now() - 10 })', bgCtx);
      assert.equal(rExpiredDl.ok, false);
      assert.equal(rExpiredDl.error, 'reload_schedule_deadline_exceeded');
      assert.equal(vm.runInContext('reloadScheduled', bgCtx), false);
      // Storage rejection during scheduled write MUST cancel reload immediately
      const origSet = bgCtx.chrome.storage.local.set;
      bgCtx.chrome.storage.local.set = async () => { throw new Error('quota_full'); };
      const rPersistFail = await vm.runInContext('executeCommand("reload_extension", { delayMs: 45, reloadNonce: "n-fail" })', bgCtx);
      bgCtx.chrome.storage.local.set = origSet;
      assert.equal(rPersistFail.ok, false);
      assert.equal(rPersistFail.reloading, false);
      assert.match(rPersistFail.error || '', /reload_nonce_persist_failed/);
      assert.equal(vm.runInContext('reloadScheduled', bgCtx), false);
      const rOk = await vm.runInContext('executeCommand("reload_extension", { delayMs: 45, reloadNonce: "nonce-vm-1" })', bgCtx);
      assert.equal(rOk.ok, true);
      assert.equal(rOk.reloading, true);
      assert.equal(rOk.delayMs, 45);
      assert.equal(rOk.noncePersisted, true);
      assert.equal(typeof rOk.workerInstanceId, 'string');
      assert.equal(mockStorage.get('agyPendingReload:nonce-vm-1')?.nonce, 'nonce-vm-1');
      assert.equal(mockStorage.get('agyPendingReload:nonce-vm-1')?.phase, 'scheduled');
      // Same worker calling reloadStorage.getBootCompletedReloadNonce() MUST return null and keep its own per-nonce record intact!
      assert.equal(await vm.runInContext('reloadStorage.getBootCompletedReloadNonce()', bgCtx), null);
      assert.equal(mockStorage.get('agyPendingReload:nonce-vm-1')?.nonce, 'nonce-vm-1');
      // Clicking toolbar icon while reloadScheduled MUST NOT close/churn WebSocket!
      actionClickHandler();
      assert.equal(wsCloseCalls, 0, 'action.onClicked MUST be ignored while reloadScheduled');
      const rDup = await vm.runInContext('executeCommand("reload_extension", { reloadNonce: "nonce-dup" })', bgCtx);
      assert.equal(rDup.ok, false);
      assert.equal(rDup.error, 'reload_already_scheduled');
      assert.equal(typeof scheduledFn, 'function');
      // First simulate WS disconnected when reload() throws -> queued in pendingReloadFailure and flushed on welcome!
      vm.runInContext('ws.readyState = 3; socketWelcomed = false;', bgCtx);
      await scheduledFn();
      assert.equal(mockStorage.has('agyPendingReload:nonce-vm-1'), false, 'reload throw MUST remove its own per-nonce record');
      assert.equal(wsSent.length, 0, 'reload_failed MUST be queued while WS is disconnected');
      vm.runInContext('ws.readyState = 1; socketWelcomed = true; flushPendingReloadFailure(ws);', bgCtx);
      assert.ok(wsSent.some((m) => m.type === 'reload_failed' && m.error === 'boom_reload' && m.reloadNonce === 'nonce-vm-1'), 'queued reload_failed MUST flush with reloadNonce after reconnect welcome');
      assert.ok(!wsSent.some((m) => m.type === 'reload_invoking' && m.reloadNonce === 'nonce-vm-1'), 'reload throw MUST NOT emit reload_invoking');
      assert.ok(consoleErrors.some((e) => e.includes('boom_reload')), 'reload throw MUST log console.error');
      assert.equal(vm.runInContext('reloadScheduled', bgCtx), false, 'reload throw MUST reset reloadScheduled');
      // Cancelled nonce tombstone MUST block even if a late executing write overwrote agyPendingReload:nonce-vm-1!
      mockStorage.set('agyPendingReload:nonce-vm-1', { nonce: 'nonce-vm-1', prevWorkerInstanceId: 'old-other-worker', phase: 'executing', seq: 1 });
      const tombstonedNonce = await vm.runInContext('(reloadStorage.bootReloadNonceLoaded = false, reloadStorage.pendingCompletedReloadNonce = null, reloadStorage.getBootCompletedReloadNonce())', bgCtx);
      assert.equal(tombstonedNonce, null, 'agyCancelledReloadNonces tombstone MUST block late-landing executing nonce');
      assert.equal(mockStorage.has('agyPendingReload:nonce-vm-1'), false);
      // Per-nonce key isolation: late cleanup of nonce A MUST NOT delete nonce B's executing record!
      mockStorage.set('agyPendingReload:nonce-late-a', { nonce: 'nonce-late-a', prevWorkerInstanceId: 'old-w', phase: 'executing', seq: 1 });
      mockStorage.set('agyPendingReload:nonce-active-b', { nonce: 'nonce-active-b', prevWorkerInstanceId: 'old-w', phase: 'executing', seq: 2 });
      vm.runInContext('reloadStorage.invalidatePendingReloadStorage("nonce-late-a");', bgCtx);
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(mockStorage.has('agyPendingReload:nonce-late-a'), false);
      assert.equal(mockStorage.get('agyPendingReload:nonce-active-b')?.phase, 'executing', 'Late cleanup of A MUST NOT delete B per-nonce record');
      const consumedB = await vm.runInContext('(reloadStorage.bootReloadNonceLoaded = false, reloadStorage.pendingCompletedReloadNonce = null, reloadStorage.getBootCompletedReloadNonce())', bgCtx);
      assert.equal(consumedB, 'nonce-active-b');
      // Worker restart tombstone merge: cancelling B in a fresh unhydrated worker MUST preserve prior worker tombstone A & keep <= 32 cap!
      const prior32 = Array.from({ length: 32 }, (_, idx) => `prior-tomb-${idx}`);
      mockStorage.set('agyCancelledReloadNonces', prior32.slice());
      vm.runInContext('reloadStorage.cancelledNoncesHydrated = false; reloadStorage.cancelledReloadNonces.length = 0; reloadStorage.invalidatePendingReloadStorage("new-tomb-b");', bgCtx);
      await new Promise((r) => setTimeout(r, 15));
      const mergedTombs = mockStorage.get('agyCancelledReloadNonces');
      assert.equal(mergedTombs.length, 32, 'Merged tombstones MUST respect 32-entry cap');
      assert.equal(mergedTombs[0], 'prior-tomb-1');
      assert.equal(mergedTombs[30], 'prior-tomb-31');
      assert.equal(mergedTombs[31], 'new-tomb-b');
      // Synchronous throw inside cleanup set() MUST NOT skip remove() or reload_failed emission!
      let removeCountSync = 0;
      const savedSet2 = bgCtx.chrome.storage.local.set;
      const savedRem2 = bgCtx.chrome.storage.local.remove;
      bgCtx.chrome.storage.local.remove = async (keys) => { removeCountSync += 1; for (const k of keys) mockStorage.delete(k); };
      throwOnReload = true;
      const rSyncTest = await vm.runInContext('executeCommand("reload_extension", { delayMs: 45, reloadNonce: "nonce-sync-throw" })', bgCtx);
      assert.equal(rSyncTest.ok, true);
      let setCallsSync = 0;
      bgCtx.chrome.storage.local.set = (obj) => {
        setCallsSync += 1;
        if (setCallsSync === 1) {
          for (const [k, v] of Object.entries(obj)) mockStorage.set(k, v);
          return Promise.resolve();
        }
        throw new Error('sync_cleanup_boom');
      };
      await scheduledFn();
      bgCtx.chrome.storage.local.set = savedSet2;
      bgCtx.chrome.storage.local.remove = savedRem2;
      assert.ok(removeCountSync >= 1, 'sync throw in cleanup set() MUST NOT skip remove()');
      assert.ok(wsSent.some((m) => m.type === 'reload_failed' && m.reloadNonce === 'nonce-sync-throw'), 'sync throw in cleanup set() MUST NOT skip reload_failed');
      assert.ok(!wsSent.some((m) => m.type === 'reload_invoking' && m.reloadNonce === 'nonce-sync-throw'));
      // Normal non-throwing reload() MUST emit reload_invoking strictly AFTER reload() returns!
      throwOnReload = false;
      const rHappyInv = await vm.runInContext('executeCommand("reload_extension", { delayMs: 45, reloadNonce: "nonce-happy-inv" })', bgCtx);
      assert.equal(rHappyInv.ok, true);
      await scheduledFn();
      assert.ok(wsSent.some((m) => m.type === 'reload_invoking' && m.reloadNonce === 'nonce-happy-inv'), 'normal reload() return MUST emit reload_invoking');
      mockStorage.delete('agyPendingReload:nonce-happy-inv');
      vm.runInContext('reloadScheduled = false;', bgCtx);
      // Per-write monotonic check catches slow Promise resolving at 1200ms even if timeout timer has not fired yet!
      let fakeMono = 1000;
      bgCtx.performance = { now: () => fakeMono };
      const savedSet3 = bgCtx.chrome.storage.local.set;
      bgCtx.chrome.storage.local.set = async () => { fakeMono += 1200; };
      const rSlowWrite = await vm.runInContext('executeCommand("reload_extension", { delayMs: 45, reloadNonce: "nonce-slow-w" })', bgCtx);
      bgCtx.chrome.storage.local.set = savedSet3;
      delete bgCtx.performance;
      assert.equal(rSlowWrite.ok, false);
      assert.match(rSlowWrite.error || '', /storage_persist_timeout/);
      // Another worker booting while phase==='scheduled' (before runtime.reload()) MUST NOT fabricate completion proof!
      mockStorage.set('agyPendingReload:nonce-sched-only', { nonce: 'nonce-sched-only', prevWorkerInstanceId: 'old-other-worker', phase: 'scheduled', seq: 1 });
      const schedNonce = await vm.runInContext('(reloadStorage.bootReloadNonceLoaded = false, reloadStorage.pendingCompletedReloadNonce = null, reloadStorage.getBootCompletedReloadNonce())', bgCtx);
      assert.equal(schedNonce, null, 'phase=scheduled MUST NOT return completedReloadNonce');
      assert.equal(vm.runInContext('reloadStorage.bootReloadNonceLoaded', bgCtx), true, 'pre-reload worker MUST latch bootReloadNonceLoaded=true');
      mockStorage.delete('agyPendingReload:nonce-sched-only');
      // New worker booting after phase==='executing' consumes agyPendingReload:<nonce> once!
      mockStorage.set('agyPendingReload:nonce-vm-prev', { nonce: 'nonce-vm-prev', prevWorkerInstanceId: 'old-other-worker', phase: 'executing', seq: 1 });
      const consumedNonce = await vm.runInContext('(reloadStorage.bootReloadNonceLoaded = false, reloadStorage.pendingCompletedReloadNonce = null, reloadStorage.getBootCompletedReloadNonce())', bgCtx);
      assert.equal(consumedNonce, 'nonce-vm-prev');
      assert.equal(mockStorage.has('agyPendingReload:nonce-vm-prev'), false);

      // Index fallback (get(null) throws) MUST also read per-nonce fallback tombstone agyCancelledReload:<nonce>!
      {
        const savedGet = bgCtx.chrome.storage.local.get;
        mockStorage.clear();
        mockStorage.set('agyPendingReloadKeys', ['agyPendingReload:idx-a']);
        mockStorage.set('agyPendingReload:idx-a', { nonce: 'idx-a', prevWorkerInstanceId: 'old-other-worker', phase: 'executing', seq: 1 });
        mockStorage.set('agyCancelledReload:idx-a', 1000);
        bgCtx.chrome.storage.local.get = async (keys) => {
          if (keys === null || keys === undefined) throw new Error('null_not_supported');
          const list = Array.isArray(keys) ? keys : [keys];
          const out = {};
          for (const k of list) if (mockStorage.has(k)) out[k] = mockStorage.get(k);
          return out;
        };
        try {
          const idxRes = await vm.runInContext('(reloadStorage.bootReloadNonceLoaded = false, reloadStorage.pendingCompletedReloadNonce = null, reloadStorage.cancelledNoncesHydrated = false, reloadStorage.cancelledReloadNonces.length = 0, reloadStorage.cancelledReloadTimestamps.clear(), reloadStorage.getBootCompletedReloadNonce())', bgCtx);
          assert.equal(idxRes, null, 'Index fallback MUST read agyCancelledReload:idx-a and reject idx-a');
          assert.equal(mockStorage.has('agyPendingReload:idx-a'), false);
          assert.equal(mockStorage.has('agyCancelledReload:idx-a'), false, 'Consolidated fallback tombstone should be cleaned up');
          assert.ok((mockStorage.get('agyCancelledReloadNonces') || []).includes('idx-a'));
        } finally {
          bgCtx.chrome.storage.local.get = savedGet;
        }
      }

      // Older fallback tombstone (ts=1000) MUST NOT evict 32 newer tombstones (ts=2000..2031), AND untruncated union MUST block all 33 on boot!
      {
        mockStorage.clear();
        const newer32 = Array.from({ length: 32 }, (_, idx) => `newer-tomb-${idx}`);
        const newerMeta = {};
        for (let i = 0; i < 32; i += 1) newerMeta[`newer-tomb-${i}`] = 2000 + i;
        mockStorage.set('agyCancelledReload:old-fb', 1000);
        mockStorage.set('agyCancelledReloadNonces', newer32.slice());
        mockStorage.set('agyCancelledReloadMeta', newerMeta);
        mockStorage.set('agyPendingReload:old-fb', { nonce: 'old-fb', prevWorkerInstanceId: 'old-w', phase: 'executing', seq: 1 });
        const bootOldRes = await vm.runInContext('(reloadStorage.bootReloadNonceLoaded = false, reloadStorage.pendingCompletedReloadNonce = null, reloadStorage.cancelledNoncesHydrated = false, reloadStorage.cancelledReloadNonces.length = 0, reloadStorage.cancelledReloadTimestamps.clear(), reloadStorage.lastCancelledTs = 0, reloadStorage.getBootCompletedReloadNonce())', bgCtx);
        assert.equal(bootOldRes, null, 'Untruncated tombstone union MUST still block old-fb on the consolidating boot');
        const kept = mockStorage.get('agyCancelledReloadNonces');
        assert.equal(kept.length, 32);
        assert.equal(kept[0], 'newer-tomb-0', 'Older fallback tombstone MUST NOT evict newer-tomb-0');
        assert.equal(kept[31], 'newer-tomb-31');
        // Late executing record for newer-tomb-0 on a subsequent worker boot MUST still be blocked!
        mockStorage.set('agyPendingReload:newer-tomb-0', { nonce: 'newer-tomb-0', prevWorkerInstanceId: 'old-w', phase: 'executing', seq: 2 });
        const bootNew0Res = await vm.runInContext('(reloadStorage.bootReloadNonceLoaded = false, reloadStorage.pendingCompletedReloadNonce = null, reloadStorage.cancelledNoncesHydrated = false, reloadStorage.cancelledReloadNonces.length = 0, reloadStorage.cancelledReloadTimestamps.clear(), reloadStorage.getBootCompletedReloadNonce())', bgCtx);
        assert.equal(bootNew0Res, null, 'newer-tomb-0 MUST remain tombstoned across subsequent boot');
      }

      // Boot storage timeout: hung consolidation set() and hung scheduled-record remove() MUST NOT stall connectBridge() reconnect!
      for (const hangMode of ['consolidate_set', 'scheduled_remove']) {
        const hangStore = new Map();
        hangStore.set('agyBrowserId', 'prof-hang0001');
        if (hangMode === 'consolidate_set') {
          hangStore.set('agyCancelledReload:hung-fb', 1000);
        } else {
          hangStore.set('agyPendingReload:old-sched', { nonce: 'old-sched', prevWorkerInstanceId: 'dead-worker', phase: 'scheduled', seq: 1 });
        }
        let releaseSet = null;
        let wsCreated = 0;
        const fakeTimers = new Map();
        let nextTimerId = 1;
        class FakeWebSocket {
          static OPEN = 1;
          static CONNECTING = 0;
          constructor() {
            wsCreated += 1;
            this.readyState = 1;
            this.sent = [];
            queueMicrotask(() => { if (typeof this.onopen === 'function') this.onopen(); });
          }
          send(data) { this.sent.push(data); }
          close() {}
        }
        const hCtx = vm.createContext({
          console: { error: () => {}, log: () => {}, warn: () => {} },
          crypto,
          navigator: { userAgent: 'vm-hang-test' },
          WebSocket: FakeWebSocket,
          setTimeout: (fn) => { const id = nextTimerId++; fakeTimers.set(id, fn); return id; },
          clearTimeout: (id) => { fakeTimers.delete(id); },
          setInterval: () => 1,
          clearInterval: () => {},
          chrome: {
            storage: {
              local: {
                get: async (keys) => {
                  const out = {};
                  if (keys === null || keys === undefined) {
                    for (const [k, v] of hangStore.entries()) out[k] = v;
                    return out;
                  }
                  const list = Array.isArray(keys) ? keys : [keys];
                  for (const k of list) if (hangStore.has(k)) out[k] = hangStore.get(k);
                  return out;
                },
                set: (obj) => {
                  if (hangMode === 'consolidate_set' && Object.prototype.hasOwnProperty.call(obj, 'agyCancelledReloadNonces')) {
                    return new Promise((resolve) => {
                      releaseSet = () => {
                        for (const [k, v] of Object.entries(obj)) hangStore.set(k, v);
                        resolve();
                      };
                    });
                  }
                  for (const [k, v] of Object.entries(obj)) hangStore.set(k, v);
                  return Promise.resolve();
                },
                remove: (keys) => {
                  if (hangMode === 'scheduled_remove') {
                    return new Promise(() => {});
                  }
                  for (const k of keys) hangStore.delete(k);
                  return Promise.resolve();
                },
              },
            },
            runtime: { getManifest: () => ({ version: '1.6.0' }), onStartup: { addListener: () => {} }, onInstalled: { addListener: () => {} }, onMessage: { addListener: () => {} } },
            identity: { getProfileUserInfo: async () => ({ email: '' }) },
            action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, onClicked: { addListener: () => {} } },
            tabs: { query: async () => [], onRemoved: { addListener: () => {} }, onUpdated: { addListener: () => {} }, onCreated: { addListener: () => {} } },
            windows: { getAll: async () => [], onFocusChanged: { addListener: () => {} } },
            debugger: { onDetach: { addListener: () => {} } },
            alarms: { create: () => {}, onAlarm: { addListener: () => {} } },
          },
        });
        vm.runInContext(stripped, hCtx);
        const connP = vm.runInContext('connectBridge()', hCtx);
        for (let tick = 0; tick < 10; tick += 1) {
          await new Promise((r) => setImmediate(r));
          if (hangMode === 'consolidate_set' ? (releaseSet !== null && fakeTimers.size > 0) : fakeTimers.size > 0) break;
        }
        if (hangMode === 'consolidate_set') {
          assert.equal(typeof releaseSet, 'function', 'consolidate_set must reach hung storage.local.set()');
        }
        assert.ok(fakeTimers.size > 0, `${hangMode}: boot storage guard timer must be armed`);
        for (const [id, fn] of Array.from(fakeTimers.entries())) {
          fakeTimers.delete(id);
          fn();
        }
        await connP;
        await new Promise((r) => setImmediate(r));
        assert.equal(wsCreated, 1, `${hangMode}: connectBridge() MUST open WebSocket after boot cleanup timeout`);
        assert.equal(vm.runInContext('connecting', hCtx), false, `${hangMode}: connecting flag MUST clear on socket open`);
        if (hangMode === 'consolidate_set') {
          assert.equal(hangStore.has('agyCancelledReload:hung-fb'), true, 'Fallback tombstone MUST remain intact before consolidation set() succeeds');
          releaseSet();
          await new Promise((r) => setImmediate(r));
          await new Promise((r) => setImmediate(r));
          assert.equal(hangStore.has('agyCancelledReload:hung-fb'), false, 'Fallback tombstone MUST be deleted once consolidation set() eventually succeeds');
        }
      }

      // Legacy untimestamped v1.5.14 agyCancelledReloadNonces (32 entries) + timestamped fallback tombstone:
      // MUST preserve all 32 legacy entries in original order AND keep incomparable fallback standalone on disk!
      {
        mockStorage.clear();
        const legacy32 = Array.from({ length: 32 }, (_, idx) => `recent-${idx + 1}`);
        mockStorage.set('agyCancelledReloadNonces', legacy32.slice());
        mockStorage.set('agyCancelledReload:legacy-old-fb', 1000);
        const migRes = await vm.runInContext('(reloadStorage.bootReloadNonceLoaded = false, reloadStorage.pendingCompletedReloadNonce = null, reloadStorage.cancelledNoncesHydrated = false, reloadStorage.cancelledReloadNonces.length = 0, reloadStorage.cancelledReloadTimestamps.clear(), reloadStorage.lastCancelledTs = 0, reloadStorage.getBootCompletedReloadNonce())', bgCtx);
        assert.equal(migRes, null);
        assert.deepEqual(mockStorage.get('agyCancelledReloadNonces'), legacy32, 'Legacy untimestamped 32 list MUST keep original order without eviction');
        assert.equal(mockStorage.get('agyCancelledReload:legacy-old-fb'), 1000, 'Incomparable standalone fallback tombstone MUST remain on disk');
        // Late executing records for BOTH recent-1 and legacy-old-fb MUST be blocked on subsequent boots!
        mockStorage.set('agyPendingReload:recent-1', { nonce: 'recent-1', prevWorkerInstanceId: 'old-w', phase: 'executing', seq: 1 });
        assert.equal(await vm.runInContext('(reloadStorage.bootReloadNonceLoaded = false, reloadStorage.pendingCompletedReloadNonce = null, reloadStorage.cancelledNoncesHydrated = false, reloadStorage.cancelledReloadNonces.length = 0, reloadStorage.cancelledReloadTimestamps.clear(), reloadStorage.getBootCompletedReloadNonce())', bgCtx), null);
        mockStorage.set('agyPendingReload:legacy-old-fb', { nonce: 'legacy-old-fb', prevWorkerInstanceId: 'old-w', phase: 'executing', seq: 2 });
        assert.equal(await vm.runInContext('(reloadStorage.bootReloadNonceLoaded = false, reloadStorage.pendingCompletedReloadNonce = null, reloadStorage.cancelledNoncesHydrated = false, reloadStorage.cancelledReloadNonces.length = 0, reloadStorage.cancelledReloadTimestamps.clear(), reloadStorage.getBootCompletedReloadNonce())', bgCtx), null);
      }

      // Timed-out consolidation set() + failed pending remove() MUST NOT delete evicted old-fb tombstone when set() resolves late!
      {
        const evStore = new Map();
        const newer32 = Array.from({ length: 32 }, (_, idx) => `ev-new-${idx}`);
        const newerMeta = {};
        for (let i = 0; i < 32; i += 1) newerMeta[`ev-new-${i}`] = 2000 + i;
        evStore.set('agyCancelledReloadNonces', newer32.slice());
        evStore.set('agyCancelledReloadMeta', newerMeta);
        evStore.set('agyCancelledReload:ev-old-fb', 1000);
        evStore.set('agyPendingReload:ev-old-fb', { nonce: 'ev-old-fb', prevWorkerInstanceId: 'old-w', phase: 'executing', seq: 1 });
        let releaseEvSet = null;
        let failRemove = true;
        const evTimers = new Map();
        let nextEvTid = 1;
        const makeEvCtx = () => {
          const ctx = vm.createContext({
            console: { error: () => {}, log: () => {}, warn: () => {} },
            crypto,
            navigator: { userAgent: 'vm-ev-test' },
            WebSocket: { OPEN: 1, CONNECTING: 0 },
            setTimeout: (fn) => { const id = nextEvTid++; evTimers.set(id, fn); return id; },
            clearTimeout: (id) => { evTimers.delete(id); },
            setInterval: () => 1,
            clearInterval: () => {},
            chrome: {
              storage: {
                local: {
                  get: async (keys) => {
                    const out = {};
                    if (keys === null || keys === undefined) {
                      for (const [k, v] of evStore.entries()) out[k] = v;
                      return out;
                    }
                    for (const k of (Array.isArray(keys) ? keys : [keys])) if (evStore.has(k)) out[k] = evStore.get(k);
                    return out;
                  },
                  set: (obj) => new Promise((resolve) => {
                    releaseEvSet = () => {
                      for (const [k, v] of Object.entries(obj)) evStore.set(k, v);
                      resolve();
                    };
                  }),
                  remove: async (keys) => {
                    if (failRemove) throw new Error('remove_failed');
                    for (const k of keys) evStore.delete(k);
                  },
                },
              },
              runtime: { getManifest: () => ({ version: '1.6.0' }), onStartup: { addListener: () => {} }, onInstalled: { addListener: () => {} }, onMessage: { addListener: () => {} } },
              action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, onClicked: { addListener: () => {} } },
              tabs: { query: async () => [], onRemoved: { addListener: () => {} }, onUpdated: { addListener: () => {} }, onCreated: { addListener: () => {} } },
              windows: { getAll: async () => [], onFocusChanged: { addListener: () => {} } },
              debugger: { onDetach: { addListener: () => {} } },
              alarms: { create: () => {}, onAlarm: { addListener: () => {} } },
            },
          });
          vm.runInContext(stripped, ctx);
          return ctx;
        };
        const evCtx1 = makeEvCtx();
        const evBootP = vm.runInContext('reloadStorage.getBootCompletedReloadNonce()', evCtx1);
        for (let t = 0; t < 10 && (!releaseEvSet || evTimers.size === 0); t += 1) await new Promise((r) => setImmediate(r));
        assert.equal(typeof releaseEvSet, 'function');
        for (const [id, fn] of Array.from(evTimers.entries())) { evTimers.delete(id); fn(); }
        assert.equal(await evBootP, null);
        // Now allow delayed consolidation set() to resolve while pending remove() had failed!
        releaseEvSet();
        await new Promise((r) => setImmediate(r));
        await new Promise((r) => setImmediate(r));
        assert.equal(evStore.has('agyPendingReload:ev-old-fb'), true);
        assert.equal(evStore.has('agyCancelledReload:ev-old-fb'), true, 'Evicted fallback tombstone MUST NOT be deleted when pending remove() failed');
        // Next worker boot MUST still reject ev-old-fb!
        failRemove = false;
        const evCtx2 = makeEvCtx();
        evCtx2.chrome.storage.local.set = async (obj) => { for (const [k, v] of Object.entries(obj)) evStore.set(k, v); };
        assert.equal(await vm.runInContext('reloadStorage.getBootCompletedReloadNonce()', evCtx2), null, 'Next worker MUST still block ev-old-fb');
        assert.equal(evStore.has('agyPendingReload:ev-old-fb'), false);
        assert.equal(evStore.has('agyCancelledReload:ev-old-fb'), false, 'Evicted fallback tombstone is cleaned up once pending remove() succeeds');
      }

      // Cold-start simultaneous hang of get(null) AND get(['agyBrowserId']) MUST time out, clear connecting=false, and schedule reconnect!
      {
        let wsColdCreated = 0;
        const coldTimers = [];
        let nextColdTid = 1;
        const coldTimerMap = new Map();
        let hangIdRead = true;
        class ColdFakeWS {
          static OPEN = 1;
          static CONNECTING = 0;
          constructor() {
            wsColdCreated += 1;
            this.readyState = 1;
            queueMicrotask(() => { if (typeof this.onopen === 'function') this.onopen(); });
          }
          send() {}
          close() {}
        }
        const coldCtx = vm.createContext({
          console: { error: () => {}, log: () => {}, warn: () => {} },
          crypto,
          navigator: { userAgent: 'vm-cold-test' },
          WebSocket: ColdFakeWS,
          setTimeout: (fn, ms) => {
            const id = nextColdTid++;
            coldTimerMap.set(id, { fn, ms });
            coldTimers.push({ id, ms });
            return id;
          },
          clearTimeout: (id) => { coldTimerMap.delete(id); },
          setInterval: () => 1,
          clearInterval: () => {},
          chrome: {
            storage: {
              local: {
                get: (keys) => {
                  if (hangIdRead) return new Promise(() => {});
                  if (Array.isArray(keys) && keys.includes('agyBrowserId')) return Promise.resolve({ agyBrowserId: 'prof-cold1234' });
                  return Promise.resolve({});
                },
                set: async () => {},
                remove: async () => {},
              },
            },
            runtime: { getManifest: () => ({ version: '1.6.0' }), onStartup: { addListener: () => {} }, onInstalled: { addListener: () => {} }, onMessage: { addListener: () => {} } },
            identity: { getProfileUserInfo: async () => ({ email: '' }) },
            action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, onClicked: { addListener: () => {} } },
            tabs: { query: async () => [], onRemoved: { addListener: () => {} }, onUpdated: { addListener: () => {} }, onCreated: { addListener: () => {} } },
            windows: { getAll: async () => [], onFocusChanged: { addListener: () => {} } },
            debugger: { onDetach: { addListener: () => {} } },
            alarms: { create: () => {}, onAlarm: { addListener: () => {} } },
          },
        });
        vm.runInContext(stripped, coldCtx);
        const coldConnP = vm.runInContext('connectBridge()', coldCtx);
        for (let t = 0; t < 10 && coldTimerMap.size < 2; t += 1) await new Promise((r) => setImmediate(r));
        assert.ok(coldTimerMap.size >= 2, 'Both getOrCreateBrowserId and getBootCompletedReloadNonce must arm timeout timers');
        for (const [id, entry] of Array.from(coldTimerMap.entries())) {
          coldTimerMap.delete(id);
          entry.fn();
        }
        await coldConnP;
        assert.equal(vm.runInContext('connecting', coldCtx), false, 'Cold-start browserId read timeout MUST clear connecting=false');
        assert.equal(wsColdCreated, 0);
        assert.ok(coldTimerMap.size === 1, 'Cold-start failure MUST arm reconnect retry timer');
        // Now recover storage and fire retry timer -> WebSocket opens cleanly!
        hangIdRead = false;
        const [[retryId, retryEntry]] = Array.from(coldTimerMap.entries());
        coldTimerMap.delete(retryId);
        retryEntry.fn();
        for (let t = 0; t < 10 && wsColdCreated === 0; t += 1) await new Promise((r) => setImmediate(r));
        assert.equal(wsColdCreated, 1, 'Retry after storage recovery MUST open WebSocket');
        // Stored legacy agyBrowserId with trailing OR leading space MUST be preserved verbatim without overwriting storage!
        const origBgSet = bgCtx.chrome.storage.local.set;
        let idWriteCount = 0;
        bgCtx.chrome.storage.local.set = async (obj) => { idWriteCount += 1; return origBgSet(obj); };
        try {
          for (const legacyRawId of ['prof-same ', ' prof-leading', '  prof-both  ']) {
            mockStorage.set('agyBrowserId', legacyRawId);
            const rawStoredId = await vm.runInContext('(cachedBrowserId = null, getOrCreateBrowserId())', bgCtx);
            assert.equal(rawStoredId, legacyRawId, `Extension MUST preserve legacy "${legacyRawId}" verbatim`);
          }
          assert.equal(idWriteCount, 0, 'Reading legacy whitespace agyBrowserId MUST NOT overwrite storage');
        } finally {
          bgCtx.chrome.storage.local.set = origBgSet;
          mockStorage.delete('agyBrowserId');
        }
      }
    }

    // CLI scripts/reload_extension.mjs security, redaction, redirect:error, args, HTTP 502 & contradictory response checks
    {
      const runCli = (args, cfgDir) => new Promise((resolve, reject) => {
        const cp = spawn(
          process.execPath,
          [path.join(REPO_ROOT, 'scripts', 'reload_extension.mjs'), ...args],
          { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, AGY_CHROME_BRIDGE_CONFIG_DIR: cfgDir } }
        );
        let stdout = '';
        let stderr = '';
        cp.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
        cp.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
        cp.on('error', reject);
        cp.on('close', (code) => resolve({ code, stdout, stderr }));
      });
      const missingCfg = path.join(tempRoot, 'cli-nonexistent-cfg');
      const helpRun = await runCli(['--help'], missingCfg);
      assert.equal(helpRun.code, 0);
      assert.match(helpRun.stdout, /Usage:/);
      assert.match(helpRun.stdout, /--no-wait/);

      for (const badArgs of [
        ['--browser'],
        ['--browser', '--all'],
        ['--browser', ''],
        ['--browser', '   '],
        ['--browser', 'x', '--all'],
        ['--all', '--all'],
        ['--browser', 'a', '--browser', 'b'],
        ['--no-wait', '--wait-ms', '100'],
        ['--wait-ms'],
        ['--wait-ms', '   '],
        ['--wait-ms', '-1'],
        ['--wait-ms', '1.5'],
        ['--wait-ms', '15001'],
        ['--delay-ms', '19'],
        ['--delay-ms', '1001'],
        ['--help', '--all'],
        ['--unknown'],
      ]) {
        const res = await runCli(badArgs, missingCfg);
        assert.equal(res.code, 1, `Expected CLI exit 1 for args ${JSON.stringify(badArgs)}`);
        assert.doesNotMatch(res.stderr, /secret not found/i, `Args MUST be validated before reading secret.json: ${JSON.stringify(badArgs)}`);
      }

      // Malformed token with illegal header chars MUST NOT leak to stderr/stdout
      const badTokCfg = path.join(tempRoot, 'cli-bad-tok');
      fs.mkdirSync(badTokCfg, { recursive: true });
      const badSecret = 'tok\r\nSECRET_HEADER_LEAK_999';
      fs.writeFileSync(path.join(badTokCfg, 'secret.json'), JSON.stringify({ port: 18923, token: badSecret }), { mode: 0o600 });
      const badTokRun = await runCli(['--all'], badTokCfg);
      assert.equal(badTokRun.code, 1);
      assert.ok(!badTokRun.stderr.includes('SECRET_HEADER_LEAK_999') && !badTokRun.stdout.includes('SECRET_HEADER_LEAK_999'), 'Illegal token MUST NOT leak');

      // Corrupted JSON secret.json MUST NOT leak token snippet
      const badJsonCfg = path.join(tempRoot, 'cli-bad-json');
      fs.mkdirSync(badJsonCfg, { recursive: true });
      fs.writeFileSync(path.join(badJsonCfg, 'secret.json'), '{"port":18923,"token":"BROKEN_JSON_SECRET_888"', { mode: 0o600 });
      const badJsonRun = await runCli(['--all'], badJsonCfg);
      assert.equal(badJsonRun.code, 1);
      assert.ok(!badJsonRun.stderr.includes('BROKEN_JSON_SECRET_888') && !badJsonRun.stdout.includes('BROKEN_JSON_SECRET_888'), 'Broken JSON token MUST NOT leak');

      // Mock HTTP server for redirect blocking, token echo redaction, HTTP 502 non-JSON, contradictory ok:true
      let mockMode = 'echo_error';
      let redirectTargetHits = 0;
      const validTestTok = 'VALID_SYNTHETIC_TOKEN_0123456789abcdef';
      const redirectTarget = http.createServer((req, res) => {
        redirectTargetHits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      });
      await new Promise((r) => redirectTarget.listen(0, '127.0.0.1', r));
      const targetPort = redirectTarget.address().port;
      const mockHubSrv = http.createServer((req, res) => {
        if (mockMode === 'redirect') {
          res.writeHead(302, { Location: `http://127.0.0.1:${targetPort}/steal` });
          res.end();
        } else if (mockMode === 'echo_error') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: `rejected token ${validTestTok}` }));
        } else if (mockMode === 'echo_stdout') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result: { ok: false, count: 1, results: [{ ok: false, browserId: 'p1', error: `leaked ${validTestTok}` }] } }));
        } else if (mockMode === 'http_502') {
          res.writeHead(502, { 'Content-Type': 'text/html' });
          res.end('<html>Bad Gateway</html>');
        } else if (mockMode === 'contradictory') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            result: {
              ok: true,
              count: 2,
              results: [
                { ok: true, browserId: 'p1', accepted: true, reloaded: true, reconnected: true },
                { ok: false, browserId: 'p2', error: 'failed' },
              ],
            },
          }));
        } else if (mockMode === 'bad_wait_status') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            result: { ok: true, count: 1, results: [{ ok: true, status: 'timeout', browserId: 'p1', accepted: true, reloaded: true, reconnected: true, reloadVerified: true }] },
          }));
        } else if (mockMode === 'missing_status') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            result: { ok: true, count: 1, results: [{ ok: true, browserId: 'p1', accepted: true, reloaded: true, reconnected: true, reloadVerified: true }] },
          }));
        } else if (mockMode === 'nowait_reconnected_true') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            result: { ok: true, count: 1, results: [{ ok: true, status: 'accepted', browserId: 'p1', accepted: true, reloaded: false, reconnected: true }] },
          }));
        } else if (mockMode === 'nowait_verified_true') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            result: { ok: true, count: 1, results: [{ ok: true, status: 'accepted', browserId: 'p1', accepted: true, reloaded: false, reconnected: false, reloadVerified: true }] },
          }));
        } else if (mockMode === 'fail_with_success_status') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            result: { ok: false, count: 1, results: [{ ok: false, status: 'reconnected', browserId: 'p1' }] },
          }));
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            result: { ok: true, count: 1, results: [{ ok: true, status: 'reconnected', browserId: 'p1', accepted: false, reloaded: false, reconnected: false, reloadVerified: false }] },
          }));
        }
      });
      await new Promise((r) => mockHubSrv.listen(0, '127.0.0.1', r));
      const mockPort = mockHubSrv.address().port;
      const mockCfg = path.join(tempRoot, 'cli-mock-cfg');
      fs.mkdirSync(mockCfg, { recursive: true });
      fs.writeFileSync(path.join(mockCfg, 'secret.json'), JSON.stringify({ port: mockPort, token: validTestTok }), { mode: 0o600 });
      try {
        mockMode = 'redirect';
        const redirRun = await runCli(['--all'], mockCfg);
        assert.equal(redirRun.code, 1);
        assert.equal(redirectTargetHits, 0, 'CLI MUST NOT follow HTTP redirects with X-Agy-Bridge-Token');
        assert.match(redirRun.stderr, /redirect/i);

        mockMode = 'echo_error';
        const echoErrRun = await runCli(['--all'], mockCfg);
        assert.equal(echoErrRun.code, 1);
        assert.ok(!echoErrRun.stderr.includes(validTestTok), 'CLI MUST redact echoed token in stderr');
        assert.ok(echoErrRun.stderr.includes('[REDACTED]'));

        mockMode = 'echo_stdout';
        const echoOutRun = await runCli(['--all'], mockCfg);
        assert.equal(echoOutRun.code, 1);
        assert.ok(!echoOutRun.stdout.includes(validTestTok), 'CLI MUST redact echoed token in stdout');
        assert.ok(echoOutRun.stdout.includes('[REDACTED]'));

        mockMode = 'http_502';
        const b502Run = await runCli(['--all'], mockCfg);
        assert.equal(b502Run.code, 1);
        const b502Json = JSON.parse(b502Run.stderr);
        assert.equal(b502Json.httpStatus, 502);
        assert.match(b502Json.error, /502/);

        mockMode = 'contradictory';
        const contraRun = await runCli(['--all'], mockCfg);
        assert.equal(contraRun.code, 1);
        assert.match(contraRun.stderr, /Contradictory/i);

        mockMode = 'incomplete_state';
        const incRun = await runCli(['--browser', 'p1'], mockCfg);
        assert.equal(incRun.code, 1);
        assert.match(incRun.stderr, /Incomplete/i);

        mockMode = 'bad_wait_status';
        const badStRun = await runCli(['--browser', 'p1'], mockCfg);
        assert.equal(badStRun.code, 1);

        mockMode = 'missing_status';
        const missStRun = await runCli(['--browser', 'p1'], mockCfg);
        assert.equal(missStRun.code, 1);

        mockMode = 'nowait_reconnected_true';
        const nwRecRun = await runCli(['--browser', 'p1', '--no-wait'], mockCfg);
        assert.equal(nwRecRun.code, 1);

        mockMode = 'nowait_verified_true';
        const nwVerRun = await runCli(['--browser', 'p1', '--no-wait'], mockCfg);
        assert.equal(nwVerRun.code, 1);

        mockMode = 'fail_with_success_status';
        const failStRun = await runCli(['--browser', 'p1'], mockCfg);
        assert.equal(failStRun.code, 1);
        assert.match(failStRun.stderr, /Contradictory/i);
      } finally {
        await new Promise((r) => mockHubSrv.close(r));
        await new Promise((r) => redirectTarget.close(r));
      }
    }
}
