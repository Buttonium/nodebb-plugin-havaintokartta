'use strict';

const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { Module } = require('node:module');

const rows = new Map();
const db = {
  async getObject(key) { return rows.get(key) || null; },
  async getObjectField(key, field) { return rows.get(key)?.[field]; },
  async setObject(key, fields) { rows.set(key, { ...rows.get(key), ...fields }); },
  async setObjectField(key, field, value) { await this.setObject(key, { [field]: value }); },
  async deleteObjectField(key, field) { delete rows.get(key)[field]; },
  async incrObjectField(key, field) {
    const count = (rows.get(key)?.[field] || 0) + 1;
    rows.set(key, { ...rows.get(key), [field]: count });
    return count;
  },
};

const routes = {};
const topics = {};
const posts = {};
const guestAccess = new Map();
const privileges = { topics: { async canRead(tid, uid) {
  assert.equal(uid, 0);
  return guestAccess.get(String(tid)) !== false;
} } };
const originalLoad = Module._load;
Module._load = function load(name, parent, isMain) {
  if (name === 'nconf') return { get() {} };
  if (name === './src/database') return db;
  if (['./src/groups', './src/user', './src/topics'].includes(name)) return {};
  if (name === './src/api') return { topics };
  if (name === './src/posts') return posts;
  if (name === './src/privileges') return privileges;
  if (name === './src/routes/helpers') return {
    setupApiRoute(_router, method, path, guards, handle) {
      Object.assign(routes, { method, path, guards, handle });
    },
  };
  return originalLoad.call(this, name, parent, isMain);
};
after(() => { Module._load = originalLoad; });

process.env.NODEBB_API_KEY = 'test-hub-token';
process.env.NODEBB_UUTISET_CATEGORY_ID = '7';
const hooks = require('../lib/news-topics');
const ensureLoggedIn = () => {};
const key = 'a'.repeat(64);
function formatApiResponse(status, res, body) { Object.assign(res, { status, body }); }
async function post(body = {}, idempotencyKey = key) {
  const res = {};
  await routes.handle({
    uid: 3, get: () => idempotencyKey,
    body: { cid: 7, title: 'News', content: 'Article link', ...body },
  }, res);
  return res;
}

beforeEach(async () => {
  rows.clear();
  guestAccess.clear();
  await hooks.mount({ router: {}, middleware: { ensureLoggedIn }, helpers: { formatApiResponse } });
});

test('only the configured Hub key, news category and server-approved inputs reach the write controller', async () => {
  assert.equal(routes.method, 'post');
  assert.equal(routes.path, '/havaintokartta/news/topic');
  assert.ok(routes.guards.includes(ensureLoggedIn));
  const requireApiKey = require('../lib/auth').requireApiKey;
  assert.ok(routes.guards.includes(requireApiKey));
  requireApiKey({ headers: { authorization: 'Bearer another-token' } }, {}, err => assert.equal(err.status, 401));
  topics.create = () => assert.fail('Unexpected topic creation');
  assert.equal((await post({ cid: 8 })).status, 400);
  assert.equal((await post({}, 'bad key')).status, 400);
  assert.equal((await post({ previousTid: 'not-a-topic' })).status, 400);
  topics.create = async (req, body) => {
    assert.deepEqual(Object.fromEntries(Object.entries(body)), { title: 'News', cid: 7, content: 'Article link' });
    assert.equal(req.uid, 3);
    return { queued: true };
  };
  await post({ uid: 1, tid: 2, fromQueue: true });
});

test('concurrent creates and a lost response recover the same topic only after its main post exists', async () => {
  const topic = { tid: 12, slug: '12/news' };
  let created = 0;
  let nextTid = 12;
  topics.create = async (req, body) => {
    const payload = { data: { ...body, uid: req.uid }, topic: { ...topic, tid: nextTid++ } };
    await hooks.beforeTopicCreate(payload);
    created++;
    await db.setObject('topic:12', { cid: 7, ...topic, mainPid: 0 });
    throw new Error('lost response');
  };
  const outcomes = await Promise.allSettled([post(), post()]);
  assert.equal(outcomes.filter(x => x.status === 'rejected' && /lost response/.test(x.reason)).length, 1);
  assert.equal(outcomes.find(x => x.status === 'fulfilled').value.status, 409);
  assert.equal(created, 1);
  assert.equal((await post()).status, 409);
  await db.setObject('topic:12', { mainPid: 20 });
  await db.setObject('post:20', { tid: 13 });
  assert.equal((await post()).status, 409);
  await db.setObject('post:20', { tid: 12 });
  assert.deepEqual(await post({ title: 'Updated headline' }), { status: 200, body: topic });
  await db.setObject('topic:12', { deleted: 1 });
  assert.deepEqual(await post(), { status: 200, body: { tid: 12, deleted: true } });
  rows.delete('topic:12');
  assert.deepEqual(await post(), { status: 200, body: { tid: 12, deleted: true } });
  assert.equal(created, 1);
});

test('validation failure can be corrected; queue retries and concurrent approvals publish only once', async () => {
  topics.create = async () => { throw new Error('Rejected before topic allocation'); };
  await assert.rejects(post(), /Rejected/);
  let queueEntry;
  let submissions = 0;
  topics.create = async (req, body) => {
    queueEntry = await hooks.beforeQueueSave({ type: 'topic', id: 'topic-123', data: { ...body, uid: req.uid } });
    submissions++;
    return { queued: true };
  };
  assert.equal((await post()).status, 202);
  assert.equal((await post()).status, 409);
  assert.equal(submissions, 1);

  const topic = { tid: 54, slug: '54/news' };
  const approve = async () => {
    const { data: entry } = await hooks.beforeQueueSubmit({ data: JSON.parse(JSON.stringify(queueEntry)) });
    const payload = { data: entry.data, topic };
    await hooks.beforeTopicCreate(payload);
    await db.setObject('topic:54', { ...topic, cid: 7, mainPid: 55 });
    await hooks.afterTopicPost(payload);
  };
  const results = await Promise.allSettled([approve(), approve()]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter(result => result.status === 'rejected' && /pending/.test(result.reason)).length, 1);
  assert.deepEqual(await post(), { status: 200, body: topic });
});

test('ordinary forum posts and user-provided queue markers cannot claim Hub discussions', async () => {
  const data = { fromQueue: true, hubNewsKey: key };
  const entry = await hooks.beforeQueueSave({ type: 'topic', data });
  await hooks.beforeQueueSubmit({ data: entry });
  await hooks.beforeTopicCreate({ data: entry.data, topic: { tid: 99, slug: '99/other' } });
  await hooks.afterTopicPost({ data });
  assert.deepEqual([...rows.keys()], []);
});

test('a moderator declining a queued discussion prevents resubmission', async () => {
  let queueEntry;
  topics.create = async (_req, body) => {
    queueEntry = await hooks.beforeQueueSave({ type: 'topic', data: body });
    return { queued: true };
  };
  assert.equal((await post()).status, 202);
  await hooks.onQueueRemoval({ data: queueEntry });
  topics.create = () => assert.fail('Declined discussion was resubmitted');
  assert.equal((await post()).status, 403);
});

async function saveTopic(data, topic) {
  const payload = { data, topic };
  await hooks.beforeTopicCreate(payload);
  await db.setObject(`topic:${topic.tid}`, { ...topic, mainPid: topic.tid + 1 });
  await db.setObject(`post:${topic.tid + 1}`, { tid: topic.tid });
  await hooks.afterTopicPost(payload);
  return topic;
}

function assertHidden(response) {
  assert.equal(response.status, 403);
  assert.ok(response.body instanceof Error);
  assert.doesNotMatch(response.body.message, /private-title/);
}

test('the first create and its replays return a link only while a guest can read the news topic', async () => {
  let created = 0;
  const topic = { tid: 21, slug: '21/private-title', cid: 7 };
  topics.create = async (_req, data) => {
    created++;
    return saveTopic(data, topic);
  };
  guestAccess.set('21', false);
  assertHidden(await post());
  assertHidden(await post());
  guestAccess.set('21', true);
  await db.setObject('topic:21', { slug: '21/public-title' });
  assert.deepEqual(await post(), { status: 200, body: { tid: 21, slug: '21/public-title' } });
  assert.equal(created, 1);
});

test('moderation can move and retitle a queued topic without publishing the new slug on the Hub', async () => {
  let queued;
  topics.create = async (_req, data) => {
    queued = await hooks.beforeQueueSave({ type: 'topic', data });
    return { queued: true };
  };
  assert.equal((await post()).status, 202);
  const entry = JSON.parse(JSON.stringify(queued));
  Object.assign(entry.data, { title: 'Private title', cid: 9 });
  await hooks.beforeQueueSubmit({ data: entry });
  await saveTopic(entry.data, { tid: 41, slug: '41/private-title', cid: entry.data.cid });
  topics.create = () => assert.fail('Unexpected second submission');
  assertHidden(await post());
  await db.setObject('topic:41', { cid: 7, slug: '41/public-title' });
  assert.deepEqual(await post(), { status: 200, body: { tid: 41, slug: '41/public-title' } });
});

test('a live predecessor keeps the same topic, including while its category is inaccessible', async () => {
  topics.create = () => assert.fail('Unexpected replacement');
  const request = { previousTid: '50' };
  await db.setObject('topic:50', { tid: 50, cid: 9, slug: '50/private-title' });
  assertHidden(await post(request));
  await db.setObject('topic:50', { cid: 7 });
  guestAccess.set('50', false);
  assertHidden(await post(request));
  guestAccess.set('50', true);
  await db.setObject('topic:50', { slug: '50/public-title' });
  const visible = await post(request);
  assert.equal(visible.status, 200);
  assert.equal(String(visible.body.tid), '50');
  assert.equal(visible.body.slug, '50/public-title');
  assert.equal(visible.body.existing, true);
});

for (const state of ['deleted', 'purged']) {
  test(`a ${state} predecessor can be replaced once`, async () => {
    if (state === 'deleted') await db.setObject('topic:61', { deleted: 1 });
    let created = 0;
    topics.create = async (_req, data) => {
      created++;
      return saveTopic(data, { tid: 62, slug: '62/new', cid: 7 });
    };
    const request = { previousTid: '61' };
    assert.deepEqual(await post(request), { status: 200, body: { tid: 62, slug: '62/new' } });
    assert.deepEqual(await post(request), { status: 200, body: { tid: 62, slug: '62/new' } });
    assert.equal(created, 1);
  });
}

for (const retryBeforeApproval of [true, false]) {
  test(`a restored original blocks queued replacement approval (Hub retries first: ${retryBeforeApproval})`, async () => {
    const request = { previousTid: '71' };
    const original = { tid: 71, cid: 7, slug: '71/original', deleted: 1 };
    await db.setObject('topic:71', original);
    let queued;
    topics.create = async (_req, data) => {
      queued = await hooks.beforeQueueSave({ type: 'topic', id: 'topic-71', data });
      return { queued: true };
    };
    assert.equal((await post(request)).status, 202);
    assert.equal((await post(request)).status, 409);
    await db.setObjectField('topic:71', 'deleted', 0);
    if (retryBeforeApproval) assert.equal((await post(request)).body.existing, true);
    let removed = false;
    posts.removeFromQueue = async id => { assert.equal(id, 'topic-71'); removed = true; };
    await assert.rejects(hooks.beforeQueueSubmit({ data: JSON.parse(JSON.stringify(queued)) }), /original discussion was restored/);
    assert.equal(removed, true);
    assert.equal(await db.getObject('topic:72'), null);
    const replay = await post(request);
    assert.equal(replay.status, 200);
    assert.equal(replay.body.slug, '71/original');
    assert.equal(replay.body.existing, true);
  });
}
