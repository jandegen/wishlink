'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { openDatabase } = require('../../src/db');
const { createApp } = require('../../src/app');
const { loadConfig } = require('../../src/config');
const { createRateLimiter } = require('../../src/security');

async function start() {
  const app = createApp({
    db: openDatabase(':memory:'), config: loadConfig({}),
    rateLimiter: createRateLimiter({ max: 1000, windowMs: 1000 }), previewFetcher: async () => null,
  });
  const server = await new Promise((r) => { const sv = app.listen(0, () => r(sv)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const client = () => {
    let cookie = '';
    return async (method, url, body) => {
      const res = await fetch(base + url, {
        method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      const sc = res.headers.getSetCookie().find((c) => c.startsWith('wl_session='));
      if (sc) cookie = sc.split(';')[0];
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null };
    };
  };
  return { client, db: app.locals.repo, close: () => server.close() };
}
async function member(s, name) {
  const c = s.client();
  const id = (await c('POST', '/api/auth/register', { username: name, password: 'password1', firstName: name, lastName: 'T' })).body.user.id;
  return { c, id };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const newOf = async (m, ownerId) => (await m.c('GET', `/api/users/${ownerId}/wishes`)).body;

test('new wishes: flagged since the viewer last looked, per list and per viewer', async (t) => {
  const s = await start(); t.after(s.close);
  const [owner, bob, carol] = [await member(s, 'owner1'), await member(s, 'bobby'), await member(s, 'carol')];
  const pub = async (title) => {
    const w = (await owner.c('POST', '/api/wishes', { title })).body.wish;
    await owner.c('PUT', `/api/wishes/${w.id}/published`, { published: true });
    await sleep(3);
    return w;
  };
  const countFor = async (m) => (await m.c('GET', '/api/users')).body.users.find((u) => u.id === owner.id).newCount;
  await pub('Old');

  // a list never opened: everything is new (also what existed before the feature), the baseline survives a refresh
  assert.equal(await countFor(bob), 1);
  const first = await newOf(bob, owner.id);
  assert.deepEqual(first.wishes.map((w) => w.isNew), [true]);
  assert.equal((await bob.c('GET', `/api/users/${owner.id}/wishes?since=${encodeURIComponent(first.since)}`)).body.wishes[0].isNew, true);
  assert.equal((await bob.c('POST', `/api/users/${owner.id}/seen`, { asOf: first.asOf })).status, 204);

  // drafts are not new; publishing makes the wish new for everybody who looked before
  const draft = (await owner.c('POST', '/api/wishes', { title: 'Draft' })).body.wish;
  assert.equal(await countFor(bob), 0);
  await owner.c('PUT', `/api/wishes/${draft.id}/published`, { published: true });
  await pub('Fresh');
  assert.equal(await countFor(bob), 2);
  assert.equal(await countFor(carol), 3); // carol never opened this list: all of it is new

  const view = await newOf(bob, owner.id);
  assert.deepEqual(view.wishes.filter((w) => w.isNew).map((w) => w.title).sort(), ['Draft', 'Fresh']);
  // refreshes with the baseline keep the markers, even after the list was marked as seen
  await bob.c('POST', `/api/users/${owner.id}/seen`, { asOf: view.asOf });
  assert.equal(await countFor(bob), 0);
  const again = (await bob.c('GET', `/api/users/${owner.id}/wishes?since=${encodeURIComponent(view.since)}`)).body;
  assert.equal(again.wishes.filter((w) => w.isNew).length, 2);
  assert.equal((await newOf(bob, owner.id)).wishes.filter((w) => w.isNew).length, 0);

  // a wish published after the response was served stays new even though the list is marked seen as of that response
  const late = await newOf(bob, owner.id);
  await pub('Late');
  await bob.c('POST', `/api/users/${owner.id}/seen`, { asOf: late.asOf });
  assert.equal(await countFor(bob), 1);
  // re-publishing a wish makes it new again; unpublishing does not
  const old = view.wishes.find((w) => w.title === 'Old');
  await bob.c('POST', `/api/users/${owner.id}/seen`, { asOf: (await newOf(bob, owner.id)).asOf });
  await owner.c('PUT', `/api/wishes/${old.id}/published`, { published: false });
  assert.equal(await countFor(bob), 0);
  await sleep(3);
  await owner.c('PUT', `/api/wishes/${old.id}/published`, { published: true });
  assert.equal(await countFor(bob), 1);
});

test('new wishes: own ideas are never new; others\' ideas are; bad input is rejected', async (t) => {
  const s = await start(); t.after(s.close);
  const [owner, bob, carol] = [await member(s, 'owner1'), await member(s, 'bobby'), await member(s, 'carol')];
  const seen = await newOf(bob, owner.id);
  await bob.c('POST', `/api/users/${owner.id}/seen`, { asOf: seen.asOf });
  await sleep(3);
  assert.equal(await carol.c('GET', '/api/users').then((r) => r.body.users.find((u) => u.id === owner.id).newCount), 0); // nothing there yet
  await carol.c('POST', `/api/users/${owner.id}/ideas`, { title: 'Idea' });
  const users = async (m) => (await m.c('GET', '/api/users')).body.users.find((u) => u.id === owner.id).newCount;
  assert.equal(await users(bob), 1);
  assert.equal((await newOf(bob, owner.id)).wishes[0].isNew, true);
  await carol.c('POST', `/api/users/${owner.id}/seen`, { asOf: (await newOf(carol, owner.id)).asOf });
  await bob.c('POST', `/api/users/${owner.id}/ideas`, { title: 'Mine' });
  assert.equal((await newOf(bob, owner.id)).wishes.find((w) => w.title === 'Mine').isNew, false);

  // the owner never gets any of it; unknown input is refused
  assert.equal((await owner.c('POST', `/api/users/${owner.id}/seen`, { asOf: seen.asOf })).status, 404);
  assert.equal((await bob.c('POST', `/api/users/${owner.id}/seen`, { asOf: 'yesterday' })).status, 404);
  assert.equal((await bob.c('POST', '/api/users/999/seen', { asOf: seen.asOf })).status, 404);
  assert.ok(!/newCount|isNew/.test(JSON.stringify((await owner.c('GET', '/api/wishes/mine')).body)));
});

test('changed wishes and ideas are flagged for the others, but not for a plain re-save or for the editor', async (t) => {
  const s = await start(); t.after(s.close);
  const [owner, bob, carol] = [await member(s, 'owner1'), await member(s, 'bobby'), await member(s, 'carol')];
  const w = (await owner.c('POST', '/api/wishes', { title: 'Bike', quantity: 1 })).body.wish;
  await owner.c('PUT', `/api/wishes/${w.id}/published`, { published: true });
  const idea = (await carol.c('POST', `/api/users/${owner.id}/ideas`, { title: 'Lamp' })).body.wish;
  const countFor = async (m) => (await m.c('GET', '/api/users')).body.users.find((u) => u.id === owner.id).newCount;
  const catchUp = async (m) => { await sleep(3); await m.c('POST', `/api/users/${owner.id}/seen`, { asOf: (await newOf(m, owner.id)).asOf }); await sleep(3); };
  await catchUp(bob); await catchUp(carol);
  assert.equal(await countFor(bob), 0);

  // saving without a change flags nothing
  await owner.c('PUT', `/api/wishes/${w.id}`, { title: 'Bike', quantity: 1 });
  assert.equal(await countFor(bob), 0);

  // a real change (here: the quantity) is flagged as changed, not as new
  await owner.c('PUT', `/api/wishes/${w.id}`, { title: 'Bike', quantity: 3 });
  assert.equal(await countFor(bob), 1);
  const view = await newOf(bob, owner.id);
  const bike = view.wishes.find((x) => x.title === 'Bike');
  assert.deepEqual([bike.isNew, bike.isChanged], [false, true]);
  // ... and stays flagged on a refresh with the baseline, until the list was seen
  await bob.c('POST', `/api/users/${owner.id}/seen`, { asOf: view.asOf });
  assert.equal((await bob.c('GET', `/api/users/${owner.id}/wishes?since=${encodeURIComponent(view.since)}`)).body.wishes.find((x) => x.title === 'Bike').isChanged, true);
  assert.equal(await countFor(bob), 0);

  // an idea edited by its suggester: flagged for the others, never for the suggester
  await sleep(3);
  await carol.c('PUT', `/api/ideas/${idea.id}`, { title: 'Lamp XL' });
  assert.equal(await countFor(bob), 1);
  assert.equal(await countFor(carol), 1); // carol still has the bike change unseen, but not her own idea
  assert.equal((await newOf(carol, owner.id)).wishes.find((x) => x.title === 'Lamp XL').isChanged, false);
  assert.equal((await newOf(bob, owner.id)).wishes.find((x) => x.title === 'Lamp XL').isChanged, true);

  // changing the links counts as a change as well
  await catchUp(bob);
  await owner.c('PUT', `/api/wishes/${w.id}`, { title: 'Bike', quantity: 3, links: ['https://example.com/bike'] });
  assert.equal(await countFor(bob), 1);
});
