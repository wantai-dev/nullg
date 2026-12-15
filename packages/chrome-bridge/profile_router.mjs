import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RESERVED_BROWSER_ID_ALIAS_RE,
  getOwnProfileAlias,
  loadKnownBrowserIds,
  loadProfileAliases,
  toRawBrowserId,
} from './config.mjs';
import { ExtensionCallError } from './reload_manager.mjs';

const DEFAULT_EXT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'chrome-extension');

export function enrichBrowserSummary(entry, aliases) {
  const alias = getOwnProfileAlias(aliases, entry.browserId);
  const activeTabs = (entry.tabs || []).filter((t) => t.active);
  return {
    browserId: entry.browserId,
    alias: alias || null,
    profileEmail: entry.profileEmail || null,
    extensionId: entry.extensionId,
    extensionVersion: entry.extensionVersion || null,
    storeBuild: Boolean(entry.storeBuild),
    capabilities: Array.from(entry.capabilities || []),
    tabCount: (entry.tabs || []).length,
    focused: (entry.tabs || []).some((t) => t.windowFocused),
    activeTabSample: activeTabs.slice(0, 3).map((t) => ({
      tabId: t.id,
      title: t.title || '',
      url: t.url || '',
    })),
    connectedAt: entry.connectedAt,
    lastSeenAgoMs: Date.now() - entry.lastSeenAt,
  };
}

export function createProfileRouter({ browsers, reloadingBrowsers, seenBrowserIds }) {
  function resolveTargetBrowser({ browser, tabId, allowAutoSelect = true, allowTrimmedAliasClear = false }) {
    const allIds = new Set([...browsers.keys(), ...reloadingBrowsers.keys()]);
    if (allIds.size === 0) {
      throw new Error(
        'No Chrome profile connected to NullG Chrome Bridge. '
        + 'Open chrome://extensions in your target Chrome profile, enable Developer Mode, '
        + `and click "Load unpacked" -> ${DEFAULT_EXT_DIR} (or click the extension icon to reconnect).`
      );
    }

    const aliases = loadProfileAliases();
    const allCandidates = Array.from(allIds).map((browserId) => {
      const entry = browsers.get(browserId) || null;
      const lock = reloadingBrowsers.get(browserId) || null;
      const aliasSet = new Set();
      const ownAlias = getOwnProfileAlias(aliases, browserId);
      if (ownAlias) {
        aliasSet.add(ownAlias.trim().toLowerCase());
      }
      if (lock && typeof lock.alias === 'string' && lock.alias.trim()) {
        aliasSet.add(lock.alias.trim().toLowerCase());
      }
      const emailSet = new Set();
      if (entry && typeof entry.profileEmail === 'string' && entry.profileEmail.trim()) {
        emailSet.add(entry.profileEmail.trim().toLowerCase());
      }
      if (lock && typeof lock.profileEmail === 'string' && lock.profileEmail.trim()) {
        emailSet.add(lock.profileEmail.trim().toLowerCase());
      }
      const tabIds = new Set();
      if (entry && Array.isArray(entry.tabs)) {
        for (const t of entry.tabs) {
          if (Number.isInteger(t?.id)) tabIds.add(t.id);
        }
      }
      if (lock && lock.tabIds) {
        for (const id of lock.tabIds) {
          if (Number.isInteger(id)) tabIds.add(id);
        }
      }
      const displayLabel = getOwnProfileAlias(aliases, browserId) || lock?.alias || entry?.profileEmail || lock?.profileEmail || 'unnamed';
      return {
        browserId,
        entry,
        lock,
        isReloading: Boolean(lock),
        aliasList: Array.from(aliasSet),
        emailList: Array.from(emailSet),
        tabIds,
        displayLabel,
      };
    });
    const candidateById = new Map(allCandidates.map((c) => [c.browserId, c]));
    const formatCandidate = (c) => `${c.browserId} (${c.displayLabel}${c.isReloading ? ', reloading' : ''})`;
    const formatOfflineId = (bid) => `${bid} (${getOwnProfileAlias(aliases, bid) || 'unnamed'}, disconnected)`;
    const unwrapCandidate = (c) => {
      if (c.isReloading || !c.entry) {
        throw new ExtensionCallError(
          'RELOADING',
          `EXTENSION_RELOADING: Chrome profile ${c.browserId} is currently reloading.`,
          { browserId: c.browserId }
        );
      }
      return c.entry;
    };

    if (browser !== undefined && typeof browser === 'string' && browser.length > 0 && !browser.trim()) {
      throw new Error('INVALID_PARAMS: browser selector must not be whitespace-only.');
    }

    if (browser && String(browser).trim()) {
      const q = String(browser).trim();
      const qLower = q.toLowerCase();
      // Collect ALL exact matches across browserId (exact & whitespace-trimmed), alias, and email
      // (online, reloading, offline configured, and persisted seen browserIds) while keeping distinct raw browserIds
      // separate so legacy IDs differing only by whitespace NEVER collapse aliases or replace each other's connection.
      const knownAllIds = new Set();
      for (const rawId of [...allIds, ...Object.keys(aliases), ...seenBrowserIds, ...loadKnownBrowserIds()]) {
        const entry = toRawBrowserId(rawId);
        if (entry) knownAllIds.add(entry);
      }
      const exactIdMatches = new Set();
      for (const id of knownAllIds) {
        if (id === q || id.toLowerCase() === qLower || id.trim().toLowerCase() === qLower) {
          exactIdMatches.add(id);
        }
      }
      const exactAliasMatches = new Set();
      const exactEmailMatches = new Set();
      for (const c of allCandidates) {
        if (c.aliasList.some((a) => a === qLower)) exactAliasMatches.add(c.browserId);
        if (c.emailList.some((e) => e === qLower)) exactEmailMatches.add(c.browserId);
      }
      for (const [rawBid, a] of Object.entries(aliases)) {
        const bid = toRawBrowserId(rawBid);
        if (bid && typeof a === 'string' && a.trim().toLowerCase() === qLower) {
          exactAliasMatches.add(bid);
        }
      }
      // Guard legacy poisoned profiles.json where an alias impersonates a reserved foreign browserId (prof-*/chrome-*) even after Hub restart.
      let reservedForeignAliasConflict = false;
      if (RESERVED_BROWSER_ID_ALIAS_RE.test(q)) {
        for (const bid of exactAliasMatches) {
          if (bid !== q && bid.toLowerCase() !== qLower) {
            reservedForeignAliasConflict = true;
          }
        }
      }
      const exactMatchedIds = new Set([...exactIdMatches, ...exactAliasMatches, ...exactEmailMatches]);
      if (reservedForeignAliasConflict && exactMatchedIds.size >= 1) {
        const labels = Array.from(exactMatchedIds).map((id) => (
          candidateById.has(id) ? formatCandidate(candidateById.get(id)) : formatOfflineId(id)
        ));
        if (!exactIdMatches.size) {
          labels.push(`${q} (reserved browserId namespace)`);
        }
        throw new Error(
          `Ambiguous browser selector "${browser}" conflicts with reserved browserId namespace: ${labels.join(', ')}`
        );
      }
      if (exactMatchedIds.size > 1) {
        const labels = Array.from(exactMatchedIds).map((id) => (
          candidateById.has(id) ? formatCandidate(candidateById.get(id)) : formatOfflineId(id)
        ));
        throw new Error(
          `Ambiguous browser selector "${browser}" matched ${exactMatchedIds.size} Chrome profiles: ${labels.join(', ')}`
        );
      }
      const formatAnyId = (id) => (
        candidateById.has(id) ? formatCandidate(candidateById.get(id)) : formatOfflineId(id)
      );
      const getWhitespaceSiblings = (bid) => {
        const trimmed = bid.trim();
        const siblings = [];
        for (const id of knownAllIds) {
          if (id !== bid && id.trim() === trimmed) {
            siblings.push(id);
          }
        }
        return siblings;
      };
      // Guard legacy v1.5.16 trimmed profiles.json entries: a trimmed key ("prof-same") could have been
      // written on behalf of a whitespace-differing sibling ("prof-same "), so reject alias routing for
      // trimmed keys whenever any distinct whitespace-colliding sibling exists in knownAllIds.
      const assertUnambiguousTrimmedAliasOwner = (onlyId, matchedViaAlias) => {
        if (allowTrimmedAliasClear || !matchedViaAlias || onlyId !== onlyId.trim()) return;
        const siblings = getWhitespaceSiblings(onlyId);
        if (siblings.length > 0) {
          const groupLabels = [onlyId, ...siblings].map(formatAnyId);
          throw new Error(
            `Ambiguous browser selector "${browser}" references trimmed alias key "${onlyId}" overlapping whitespace-differing Chrome profiles: ${groupLabels.join(', ')}.`
          );
        }
      };
      if (exactMatchedIds.size === 1) {
        const onlyId = exactMatchedIds.values().next().value;
        assertUnambiguousTrimmedAliasOwner(onlyId, exactAliasMatches.has(onlyId));
        if (candidateById.has(onlyId)) {
          return unwrapCandidate(candidateById.get(onlyId));
        }
        throw new Error(
          `Chrome profile "${browser}" (${onlyId}) is disconnected. Connected profiles: `
          + allCandidates.map(formatCandidate).join(', ')
        );
      }
      const reservedForeignFuzzyIds = new Set();
      for (const c of allCandidates) {
        if (c.aliasList.some((a) => (
          RESERVED_BROWSER_ID_ALIAS_RE.test(a)
          && a !== c.browserId.toLowerCase()
          && a.includes(qLower)
        ))) {
          reservedForeignFuzzyIds.add(c.browserId);
        }
      }
      for (const [rawBid, a] of Object.entries(aliases)) {
        const bid = toRawBrowserId(rawBid);
        if (bid && typeof a === 'string') {
          const norm = a.trim().toLowerCase();
          if (norm && RESERVED_BROWSER_ID_ALIAS_RE.test(norm) && norm !== bid.toLowerCase() && norm.includes(qLower)) {
            reservedForeignFuzzyIds.add(bid);
          }
        }
      }
      const fuzzyMatchedIds = new Set();
      const fuzzyAliasMatchedIds = new Set();
      for (const c of allCandidates) {
        const aliasHit = c.aliasList.some((a) => a.includes(qLower));
        const nonAliasHit = c.emailList.some((e) => e.includes(qLower)) || c.browserId.trim().toLowerCase().startsWith(qLower);
        if (aliasHit) {
          fuzzyMatchedIds.add(c.browserId);
          fuzzyAliasMatchedIds.add(c.browserId);
        }
        if (nonAliasHit) {
          fuzzyMatchedIds.add(c.browserId);
        }
      }
      for (const [rawBid, a] of Object.entries(aliases)) {
        const bid = toRawBrowserId(rawBid);
        if (bid && typeof a === 'string' && a.trim().toLowerCase().includes(qLower)) {
          fuzzyMatchedIds.add(bid);
          fuzzyAliasMatchedIds.add(bid);
        }
      }
      for (const id of knownAllIds) {
        if (id.trim().toLowerCase().startsWith(qLower)) {
          fuzzyMatchedIds.add(id);
        }
      }
      if (reservedForeignFuzzyIds.size > 0) {
        const conflictIds = Array.from(new Set([...fuzzyMatchedIds, ...reservedForeignFuzzyIds]));
        throw new Error(
          `Ambiguous browser selector "${browser}" conflicts with reserved browserId namespace: `
          + conflictIds.map(formatAnyId).join(', ')
        );
      }
      if (fuzzyMatchedIds.size > 1) {
        const labels = Array.from(fuzzyMatchedIds).map(formatAnyId);
        throw new Error(
          `Ambiguous browser selector "${browser}" matched ${fuzzyMatchedIds.size} Chrome profiles: `
          + labels.join(', ')
        );
      }
      if (fuzzyMatchedIds.size === 1) {
        const onlyId = fuzzyMatchedIds.values().next().value;
        assertUnambiguousTrimmedAliasOwner(onlyId, fuzzyAliasMatchedIds.has(onlyId));
        if (candidateById.has(onlyId)) {
          return unwrapCandidate(candidateById.get(onlyId));
        }
        throw new Error(
          `Chrome profile "${browser}" (${onlyId}) is disconnected. Connected profiles: `
          + allCandidates.map(formatCandidate).join(', ')
        );
      }
      throw new Error(
        `Chrome profile "${browser}" not found. Connected profiles: `
        + allCandidates.map(formatCandidate).join(', ')
      );
    }

    if (Number.isInteger(tabId)) {
      const owners = allCandidates.filter((c) => c.tabIds.has(tabId));
      if (owners.length === 1) {
        return unwrapCandidate(owners[0]);
      }
      if (owners.length > 1) {
        throw new Error(
          `Multiple Chrome profiles have a tab with id=${tabId}. Pass "browser" explicitly (${owners.map((o) => o.browserId).join(' or ')}) to avoid acting in the wrong account.`
        );
      }
    }

    if (allCandidates.length === 1) {
      return unwrapCandidate(allCandidates[0]);
    }

    if (!allowAutoSelect || reloadingBrowsers.size > 0) {
      throw new Error(
        `Multiple Chrome profiles (${allCandidates.length}) are connected${reloadingBrowsers.size > 0 ? ' or reloading' : ''}. Please specify "browser" (browserId, alias, or email) to ensure account isolation.`
      );
    }

    const liveEntries = Array.from(browsers.values());
    // Prefer the profile that currently has a focused window
    for (const entry of liveEntries) {
      if ((entry.tabs || []).some((t) => t.windowFocused)) {
        return entry;
      }
    }

    // Fall back to most recently active profile
    let latest = null;
    for (const entry of liveEntries) {
      if (!latest || entry.lastSeenAt > latest.lastSeenAt) {
        latest = entry;
      }
    }
    return latest;
  }

  return { resolveTargetBrowser };
}
