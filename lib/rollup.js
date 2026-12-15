'use strict';

// Topology helpers for alert grouping: which nodes hang off which ancestor, and which
// single ancestor explains a set of simultaneous failures.

function buildIndex(nodes) {
  const byId = new Map();
  const children = new Map();
  for (const node of nodes) byId.set(node.id, node);
  for (const node of nodes) {
    if (!node.parent || !byId.has(node.parent)) continue;
    if (!children.has(node.parent)) children.set(node.parent, []);
    children.get(node.parent).push(node);
  }
  return { byId, children };
}

function ancestorsOf(index, id) {
  const chain = [];
  let cursor = index.byId.get(id);
  while (cursor && cursor.parent && index.byId.has(cursor.parent)) {
    cursor = index.byId.get(cursor.parent);
    chain.push(cursor);
  }
  return chain;
}

// Monitored nodes anywhere below `id`, at any depth.
function hostsUnder(index, id) {
  const found = [];
  const stack = [...(index.children.get(id) || [])];
  while (stack.length) {
    const node = stack.pop();
    if (node.check) found.push(node);
    stack.push(...(index.children.get(node.id) || []));
  }
  return found;
}

// A node explains a set of failures if it is monitored and down itself, or if every
// monitored host below it has gone quiet — the shape of a dead switch or firewall.
function explains(index, root, statusOf) {
  if (root.check) return statusOf(root.id) === 'offline';
  const hosts = hostsUnder(index, root.id);
  return hosts.length >= 2 && hosts.every((host) => statusOf(host.id) === 'offline');
}

// Groups failing hosts under the biggest ancestor that explains them, so an outage behind
// one device becomes a single alert. Anything unclaimed stays an individual alert.
function planGroups(index, downIds, statusOf) {
  const candidates = new Map();
  for (const id of downIds) {
    for (const ancestor of ancestorsOf(index, id)) {
      const entry = candidates.get(ancestor.id) || { root: ancestor, members: [] };
      entry.members.push(id);
      candidates.set(ancestor.id, entry);
    }
  }

  // A monitored parent that is down itself explains one child behind it too: its own page names
  // that child, so the child does not send a second page of its own. A parent without a check
  // still needs two failing hosts below it before it can explain an outage.
  const rootDown = (entry) => Boolean(entry.root.check) && downIds.includes(entry.root.id);

  // Biggest group first; equal sizes keep the nearest ancestor, the least speculative claim.
  const ordered = [...candidates.values()]
    .filter((entry) => explains(index, entry.root, statusOf))
    .filter((entry) => entry.members.length > 1 || (rootDown(entry) && entry.members.length === 1))
    .sort((a, b) => b.members.length - a.members.length);

  const claimed = new Set();
  const groups = [];
  for (const entry of ordered) {
    const members = entry.members.filter((id) => !claimed.has(id));
    if (!members.length) continue;
    if (members.length < 2 && !rootDown(entry)) continue;
    if (rootDown(entry) && claimed.has(entry.root.id)) continue;
    groups.push({ root: entry.root, members });
    for (const id of members) claimed.add(id);
    // A monitored parent that fell with its children is covered by the group message.
    claimed.add(entry.root.id);
  }

  return { groups, singles: downIds.filter((id) => !claimed.has(id)) };
}

module.exports = { buildIndex, planGroups };
