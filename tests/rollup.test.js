'use strict';

// The grouping rules behind topology-aware alerts: which dying hosts are one outage and
// which are separate. Pure functions over an in-memory graph, so no servers here.

const assert = require('node:assert/strict');
const { describe, test } = require('node:test');

const { buildIndex, planGroups } = require('../lib/rollup');

// A monitored node needs a check; infrastructure nodes do not.
function node(id, parent, monitored = false) {
  const base = { id, name: id, parent: parent || null };
  return monitored ? { ...base, check: { type: 'ping', host: '127.0.0.1' } } : base;
}

const NODES = [
  node('wan'),
  node('fw', 'wan'),
  node('sw1', 'fw'),
  node('nas-01', 'sw1', true),
  node('db-01', 'sw1', true),
  node('web-01', 'sw1', true),
  node('sw2', 'fw'),
  node('cam-01', 'sw2', true),
  node('fw-mgmt', 'fw', true),
];

const index = buildIndex(NODES);

// The hosts in `ids` are offline; everything else is answering.
const down = (ids) => (id) => (ids.includes(id) ? 'offline' : 'online');

describe('alert grouping', () => {
  test('indexes nodes by id and children by parent', () => {
    assert.equal(index.byId.size, NODES.length);
    assert.deepEqual(index.children.get('fw').map((n) => n.id), ['sw1', 'sw2', 'fw-mgmt']);
    assert.deepEqual(index.children.get('wan').map((n) => n.id), ['fw']);
    assert.equal(index.children.get('nas-01'), undefined, 'a leaf has no children entry');
  });

  test('ignores a parent that does not exist', () => {
    const stray = buildIndex([node('wan'), node('vanished', 'ghost', true)]);

    assert.equal(stray.children.has('ghost'), false);
    assert.equal(stray.byId.get('vanished').parent, 'ghost');
  });

  test('a missing parent leaves its child single when it is down alone', () => {
    // 'ghosted' hangs off a parent the file does not contain, so walking up stops there. Only
    // under-ghosted is down here, so ghosted is still answering and nothing may claim either.
    const broken = buildIndex([
      node('wan'),
      node('ghosted', 'ghost', true),
      node('under-ghosted', 'ghosted', true),
    ]);

    const ids = ['under-ghosted'];
    const plan = planGroups(broken, ids, down(ids));

    assert.deepEqual(plan.groups, []);
    assert.deepEqual(plan.singles, ids);
  });

  test('collapses every monitored host under a failing switch, at any depth', () => {
    const ids = ['nas-01', 'db-01', 'web-01'];
    const plan = planGroups(index, ids, down(ids));

    assert.equal(plan.groups.length, 1);
    assert.equal(plan.groups[0].root.id, 'sw1');
    assert.deepEqual(plan.groups[0].members.sort(), [...ids].sort());
    assert.deepEqual(plan.singles, []);
  });

  test('one host under a switch is not an outage to group', () => {
    // sw2 has a single monitored child, so losing it is not "the switch is down".
    const ids = ['cam-01'];
    const plan = planGroups(index, ids, down(ids));

    assert.deepEqual(plan.groups, []);
    assert.deepEqual(plan.singles, ids);
  });

  test('a monitored parent that is down covers a single child behind it', () => {
    // An AP with one device behind it: the AP's own down page names the device, so the device
    // does not send a second page of its own. other-01 stays up so wan cannot explain the outage.
    const tree = [
      node('wan'),
      node('ap', 'wan', true),
      node('phone', 'ap', true),
      node('other-01', 'wan', true),
    ];
    const ids = ['ap', 'phone'];
    const plan = planGroups(buildIndex(tree), ids, down(ids));

    assert.equal(plan.groups.length, 1);
    assert.equal(plan.groups[0].root.id, 'ap');
    assert.deepEqual(plan.groups[0].members, ['phone']);
    assert.deepEqual(plan.singles, []);
  });

  test('keeps hosts single when their switch only partly failed', () => {
    // web-01 is still answering, so sw1 explains nothing.
    const ids = ['nas-01', 'db-01'];
    const plan = planGroups(index, ids, down(ids));

    assert.deepEqual(plan.groups, []);
    assert.deepEqual(plan.singles, ids);
  });

  test('a monitored node explains only when it is offline itself', () => {
    const pair = [
      node('wan'),
      node('core', 'wan', true),
      node('app-01', 'core', true),
      node('app-02', 'core', true),
      node('other-01', 'wan', true),
    ];
    const pairIndex = buildIndex(pair);

    const withCore = planGroups(pairIndex, ['core', 'app-01', 'app-02'], down(['core', 'app-01', 'app-02']));
    assert.equal(withCore.groups.length, 1);
    assert.equal(withCore.groups[0].root.id, 'core');
    assert.deepEqual(withCore.groups[0].members.sort(), ['app-01', 'app-02']);
    // The monitored root is named by the group, not also announced as its own single.
    assert.deepEqual(withCore.singles, []);

    // With core answering, its children failing on their own are not explained by it, and
    // wan still has other-01 up.
    const withoutCore = planGroups(pairIndex, ['app-01', 'app-02'], down(['app-01', 'app-02']));
    assert.deepEqual(withoutCore.groups, []);
    assert.deepEqual(withoutCore.singles.sort(), ['app-01', 'app-02']);
  });

  test('picks the biggest explaining ancestor, and the nearest one on a tie', () => {
    const ids = ['nas-01', 'db-01', 'web-01', 'cam-01', 'fw-mgmt'];
    const plan = planGroups(index, ids, down(ids));

    assert.equal(plan.groups.length, 1, 'one outage, not one per branch');
    // fw covers five hosts and sw1 three; wan covers the same five as fw but is further up.
    assert.equal(plan.groups[0].root.id, 'fw');
    assert.deepEqual(plan.groups[0].members.sort(), [...ids].sort());
    // fw's monitored child fell with the rest and is not repeated as a single.
    assert.deepEqual(plan.singles, []);
  });

  test('mixes a group with singles when only part of the tree explains', () => {
    const ids = ['nas-01', 'db-01', 'web-01', 'cam-01'];
    const plan = planGroups(index, ids, down(ids));

    assert.deepEqual(
      plan.groups.map((group) => group.root.id),
      ['sw1'],
    );
    // cam-01's switch has no second host to blame, and fw still has fw-mgmt answering.
    assert.deepEqual(plan.singles, ['cam-01']);
  });
});
