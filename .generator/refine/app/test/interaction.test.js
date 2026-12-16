const test = require('node:test');
const assert = require('node:assert/strict');
const core = import('../templates/root/src/providers/interaction-core.ts');
const classify = row => row.status;
const options = { timeoutMs: 1000, classify };

test('subscribe before snapshot, coalesce simultaneous signals and close on terminal result', async () => {
    const {executeAndAwait} = await core;
    let refresh, reads = 0, closes = 0;
    const result = await executeAndAwait({
        ...options, submit: async () => 'job',
        subscribe(callback) { refresh = callback; return () => closes++; },
        async read(id) {
            assert.equal(id, 'job');
            if (++reads === 1) { refresh(); refresh(); return null; }
            return {status:'success'};
        }
    });
    assert.equal(result.status, 'success');
    assert.equal(reads, 2);
    assert.equal(closes, 1);
});

test('timeout aborts a stalled read and original key resumes without submitting twice', async () => {
    const {executeAndAwait, awaitResult} = await core;
    let calls = 0, signal;
    const result = await executeAndAwait({
        ...options, timeoutMs:10, submit:async () => ++calls,
        read(_, s) { signal = s; return new Promise(() => {}); }
    });
    assert.deepEqual(result, {id:1,status:'pending'});
    assert.ok(signal.aborted);
    for (const status of ['success','failure','cancelled']) {
        const resumed = await awaitResult(result.id, {...options,read:async () => ({status})});
        assert.equal(resumed.status,status);
    }
    assert.equal(calls,1);
});

test('invalid deadlines, rejection, forbidden reads and observer cancellation propagate', async () => {
    const {executeAndAwait, awaitResult} = await core;
    await assert.rejects(executeAndAwait({timeoutMs:-1}),RangeError);
    await assert.rejects(executeAndAwait({...options,submit:async () => {throw Error('rejected');}}),/rejected/);
    await assert.rejects(awaitResult(1,{...options,read:async () => {throw Error('403');}}),/403/);
    const ac = new AbortController();
    const result = awaitResult(1,{...options,read:async () => null,signal:ac.signal});
    ac.abort();
    await assert.rejects(result,{name:'AbortError'});
});

test('split SSE frames, comments and unrelated events never expose payload', async () => {
    const {consumeUpdates} = await core;
    const chunks = [': heartbeat\n\nevent: rea','dy\r\ndata: 1\r\n','\r\nevent: other\n\nevent:refresh\ndata: 1\n\n'];
    const response = new Response(new ReadableStream({start(c) {
        chunks.forEach(x => c.enqueue(new TextEncoder().encode(x)));
        c.close();
    }}),{headers:{'Content-Type':'text/event-stream;charset=UTF-8'}});
    const seen = [];
    await consumeUpdates(response,(...args) => seen.push(args),()=>{});
    assert.deepEqual(seen,[[],[]]);
});

test('one authenticated stream per URL, 204 falls back to polling, last observer cleans up', async t => {
    const {updates} = await core;
    t.mock.timers.enable({apis:['setInterval']});
    global.window = new EventTarget();
    t.after(() => { delete global.window; });
    const fetch = t.mock.method(global,'fetch',async () => new Response(null,{status:204}));
    const subscribe = updates('/items',async () => ({Authorization:'Bearer token','X-Tenant-Id':'abc'}),'auth');
    let calls = 0;
    const a = subscribe(() => calls++);
    const b = subscribe(() => calls++);
    await new Promise(setImmediate);
    assert.equal(fetch.mock.callCount(),1);
    const [url,init] = fetch.mock.calls[0].arguments;
    assert.equal(url,'/items/_interaction/updates');
    assert.equal(init.headers.Authorization,'Bearer token');
    assert.equal(init.headers['X-Tenant-Id'],'abc');
    t.mock.timers.tick(3000);
    assert.equal(calls,2);
    a();
    assert.ok(!init.signal.aborted);
    b();
    assert.ok(init.signal.aborted);
    t.mock.timers.tick(3000);
    assert.equal(calls,2);
});

test('reconnect reconciles a missed update and stream denial falls back to authorized queries', async t => {
    const {updates} = await core;
    t.mock.timers.enable({apis:['setInterval','setTimeout']});
    global.window = new EventTarget();
    t.after(() => { delete global.window; });
    let attempts = 0, calls = 0;
    t.mock.method(global,'fetch',async () => {
        attempts++;
        if (attempts === 1) throw Error('offline');
        if (attempts === 2) return new Response('event:ready\ndata:1\n\n',{headers:{'Content-Type':'text/event-stream'}});
        return new Response(null,{status:403});
    });
    const close = updates('/another',async () => ({}),'auth')(() => calls++);
    t.after(close);
    await new Promise(setImmediate);
    t.mock.timers.tick(1000);
    await new Promise(setImmediate);
    assert.equal(calls,1);
    t.mock.timers.tick(1000);
    await new Promise(setImmediate);
    t.mock.timers.tick(30000);
    assert.equal(attempts,3);
    assert.equal(calls,11);
    close();
});

test('interaction settings merge fields by default, read model, provider and invocation', async () => {
    const {parseInteractionConfig, resolveInteraction} = await core;
    const config = parseInteractionConfig(JSON.stringify({
        default:{mode:'POLLING',intervalMs:5000,timeoutMs:2500},
        resources:{Queue:{mode:'SUBSCRIBE',timeoutMs:1000}, 'other.Queue':{mode:'MANUAL',reconcileMs:60000}}
    }));
    assert.equal(resolveInteraction({},{}).mode,'MANUAL');
    assert.equal(resolveInteraction({}, {}, true).mode,'SUBSCRIBE');
    assert.equal(resolveInteraction(config,{resource:'Catalog'},true).mode,'POLLING');
    assert.equal(resolveInteraction(config,{provider:'main',resource:'Queue'}).mode,'SUBSCRIBE');
    assert.equal(resolveInteraction(config,{resource:'Queue',provider:'other'}).mode,'MANUAL');
    assert.deepEqual(resolveInteraction(config,{resource:'Queue',provider:'other',mode:'POLLING', timeoutMs:0}),
        {mode:'POLLING',intervalMs:5000,reconcileMs:60000,timeoutMs:0,waitPollMs:500});
    assert.equal(resolveInteraction(config,{resource:'Queue'}).timeoutMs,1000);
});

test('invalid settings never start timers or dispatch a command', async () => {
    const {parseInteractionConfig,createInteraction} = await core;
    for (const raw of ['bad','null','{"resources":[]}', '{"default":{"mode":"UNKNOWN"}}',
        '{"resources":{"A":{"intervalMs":0}}}', '{"default":{"timeoutMs":-1}}','{"default":{"waitPollMs":1.5}}',
        '{"default":{"reconcileMs":2147483648}}','{"default":{"typo":true}}']) {
        assert.throws(() => parseInteractionConfig(raw));
    }
    const client = createInteraction({}, false, assert.fail);
    await assert.rejects(client.executeAndAwait({submit:assert.fail,timeoutMs:-1}), RangeError);
});

test('manual and polling overrides open no streams and dispose their own timer', async t => {
    const {updates,createInteraction} = await core;
    t.mock.timers.enable({apis:['setInterval']});
    const client = createInteraction({default:{mode:'SUBSCRIBE'},resources:{A:{mode:'POLLING',intervalMs:1500}}},
        false, (url,settings) => updates(url,assert.fail,'auth',settings));
    let count = 0;
    const stop = client.observeReadModel('/a',{resource:'A'})(() => count++);
    const manual = client.observeReadModel('/a',{resource:'A',mode:'MANUAL'})(assert.fail);
    t.mock.timers.tick(1499);
    assert.equal(count,0);
    t.mock.timers.tick(1);
    assert.equal(count,1);
    stop(); manual();
    t.mock.timers.tick(3000);
    assert.equal(count,1);
});

test('command waits inherit the resource budget and accept a zero budget for the same command', async () => {
    const {createInteraction} = await core;
    let submits = 0, reads = 0, closed = 0;
    const client = createInteraction({resources:{Job:{mode:'SUBSCRIBE',timeoutMs:1000}}},false,
        (url,settings) => {
            assert.equal(url,'/jobs');
            assert.equal(settings.timeoutMs,1000);
            return () => () => closed++;
        });
    const args = {resource:'Job', listUrl:'/jobs',submit:async () => ++submits,
        read:async () => {reads++; return {status:'success'};},classify};
    assert.deepEqual(await client.executeAndAwait({...args,timeoutMs:0}),{id:1,status:'pending'});
    assert.equal(reads,0);
    assert.equal((await client.awaitResult(1,args)).status,'success');
    assert.equal(submits,1);
    assert.equal((await client.executeAndAwait(args)).status,'success');
    assert.equal(closed,2);
    assert.equal((await client.executeAndAwait({...args,mode:'MANUAL'})).status,'success');
    assert.equal(closed,2);
});

test('shared stream preserves different per-call fallback intervals', async t => {
    const {updates,resolveInteraction} = await core;
    t.mock.timers.enable({apis:['setInterval']});
    global.window = new EventTarget();
    const fetch = t.mock.method(global,'fetch',async () => new Response(null,{status:204}));
    const subscribe = intervalMs => updates('/shared',async () => ({}),'auth',
        resolveInteraction({}, {mode:'SUBSCRIBE',intervalMs}));
    let fast = 0, slow = 0;
    const a = subscribe(1000)(() => fast++);
    const b = subscribe(2000)(() => slow++);
    try {
        await new Promise(setImmediate);
        t.mock.timers.tick(1000);
        assert.deepEqual([fast,slow],[1,0]);
        a();
        t.mock.timers.tick(1000);
        assert.deepEqual([fast,slow],[1,1]);
        assert.equal(fetch.mock.callCount(),1);
    } finally { a(); b(); delete global.window; }
});

test('confirmed ID survives read denial and abort during submission, unconfirmed errors stay untouched', async () => {
    const {executeAndAwait, ObservationError} = await core;
    const accepted = [];
    const args = {...options,submit:async () => 'accepted',onAccepted:id=>accepted.push(id)};
    const forbidden = Object.assign(Error('denied'),{statusCode:403});
    const states = [];
    await assert.rejects(executeAndAwait({...args,onStatus:s=>states.push(s),read:async()=>{throw forbidden}}),
        e=>e instanceof ObservationError && e.id==='accepted' && e.cause===forbidden && e.statusCode===403);
    assert.ok(states.includes('UNAUTHORIZED'));
    const ac = new AbortController();
    await assert.rejects(executeAndAwait({...args,signal:ac.signal,submit:async()=>{ac.abort();return 'second'}}),
        e=>e.id==='second' && e.name==='AbortError');
    assert.deepEqual(accepted,['accepted','second']);
    await assert.rejects(executeAndAwait({...args,submit:async()=>{throw forbidden}}),e=>e===forbidden);
});

test('an initial fetch joined by an invalidation always has a trailing refresh', async () => {
    const {refreshQueue} = await core;
    let calls=0, finish, busy=true;
    const queue=refreshQueue(async()=>{
        calls++;
        if (busy) await new Promise(resolve=>finish=resolve);
    },()=>busy);
    const result=queue.refresh();
    queue.refresh(); queue.refresh();
    busy=false;
    finish();
    await result;
    assert.equal(calls,2);
    queue.close();
    await queue.refresh();
    assert.equal(calls,2);
});

test('session invalidation stops an in-flight wait and preserves its key', async () => {
    const {createInteraction}=await core;
    const session=new AbortController();
    const client=createInteraction({},false,assert.fail,()=>session.signal);
    let signal;
    const result=client.awaitResult('job',{...options,read:(_,s)=>{signal=s;return new Promise(()=>{})}});
    await new Promise(setImmediate);
    session.abort();
    await assert.rejects(result,e=>e.id==='job' && e.name==='AbortError');
    assert.ok(signal.aborted);
});

test('throwing and rejecting listeners cannot interrupt shared stream delivery',async t=>{
    const {updates}=await core;
    global.window=new EventTarget();
    t.mock.method(global,'fetch',async()=>new Response('event:ready\ndata:1\n\n',{headers:{'content-type':'text/event-stream'}}));
    const sub=updates('/isolate',async()=>({}),'auth');
    let delivered=0;
    const errors=[];
    const stop=[sub(()=>{throw Error('sync')},{onError:e=>errors.push(e)}),
        sub(async()=>{throw Error('async')},{onError:e=>errors.push(e)}),sub(()=>delivered++)];
    try {
        await new Promise(setImmediate);
        assert.equal(delivered,1);
        assert.equal(errors.length,2);
    } finally {stop.forEach(f=>f());delete global.window;}
});

test('new refresh and wait groups override flat keys within each level only',async()=>{
    const {resolveInteraction,parseInteractionConfig}=await core;
    const config=parseInteractionConfig(JSON.stringify({
        default:{mode:'MANUAL',refresh:{mode:'SUBSCRIBE',reconcileMs:5000},wait:{timeoutMs:900,pollMs:300}},
        resources:{Page:{timeoutMs:1200,refresh:{intervalMs:2000}},'main.Page':{mode:'POLLING'}}
    }));
    assert.deepEqual(resolveInteraction(config,{resource:'Page',provider:'main',timeoutMs:1,wait:{timeoutMs:0}}),
        {mode:'POLLING',timeoutMs:0,intervalMs:2000,reconcileMs:5000,waitPollMs:300});
    assert.throws(()=>parseInteractionConfig('{"default":{"wait":{"pollMs":0}}}'));
    assert.throws(()=>parseInteractionConfig('{"default":{"refresh":{"timeoutMs":500}}}'));
});

test('shared snapshots release readers independently and never cross provider scopes',async()=>{
    const {createInteraction}=await core;
    const client=createInteraction({},false,assert.fail);
    const pending=[];
    const read=(_,signal)=>new Promise(resolve=>pending.push({resolve,signal}));
    const ac=new AbortController();
    const args={...options,resource:'Page',read};
    const first=client.awaitResult(1,{...args,signal:ac.signal});
    const second=client.awaitResult(1,args);
    const third=client.awaitResult(1,{...args,provider:'other'});
    assert.equal(pending.length,2);
    ac.abort();
    await assert.rejects(first,{name:'AbortError'});
    assert.ok(!pending[0].signal.aborted);
    pending.forEach(p=>p.resolve({status:'success'}));
    assert.equal((await second).status,'success');
    assert.equal((await third).status,'success');
});

test('data access denial ends polling and reports unauthorized',async t=>{
    const {updates,resolveInteraction}=await core;
    t.mock.timers.enable({apis:['setInterval']});
    const states=[];
    let calls=0;
    const stop=updates('/poll',assert.fail,'auth',resolveInteraction({}, {mode:'POLLING',intervalMs:100}))(
        async()=>{calls++;throw {statusCode:403}}, {onStatus:s=>states.push(s)});
    t.mock.timers.tick(100);
    await new Promise(setImmediate);
    t.mock.timers.tick(1000);
    stop();
    assert.equal(calls,1);
    assert.deepEqual(states,['POLLING','UNAUTHORIZED']);
});

test('ordinary observers pause in background and reconcile once visible',async t=>{
    const {updates,resolveInteraction}=await core;
    t.mock.timers.enable({apis:['setInterval']});
    global.document=Object.assign(new EventTarget(),{hidden:true});
    let calls=0;
    const stop=updates('/items',assert.fail,'auth',resolveInteraction({}, {mode:'POLLING'}))(()=>calls++);
    try {
        t.mock.timers.tick(6000);
        assert.equal(calls,0);
        document.hidden=false;
        document.dispatchEvent(new Event('visibilitychange'));
        assert.equal(calls,1);
        stop();
        document.dispatchEvent(new Event('visibilitychange'));
        assert.equal(calls,1);
    } finally {stop();delete global.document;}
});

test('an explicit wait consumes only hints from the stream and owns its poll schedule',async t=>{
    const {createInteraction,updates}=await core;
    t.mock.timers.enable({apis:['setInterval']});
    global.window=new EventTarget();
    t.mock.method(global,'fetch',async()=>new Response(null,{status:403}));
    const states=[];
    const client=createInteraction({},false,(url,p)=>updates(url,async()=>({}),'auth',p));
    let reads=0;
    const ac=new AbortController();
    const result=client.awaitResult('a',{...options,signal:ac.signal,mode:'SUBSCRIBE',listUrl:'/wait',
        onStatus:s=>states.push(s),read:async()=>{reads++;return null}});
    try {
        await new Promise(setImmediate);
        t.mock.timers.tick(6000);
        assert.equal(reads,1);
        assert.deepEqual(states,['CONNECTING','POLLING']);
    } finally {
        ac.abort();
        await assert.rejects(result,{name:'AbortError'});
        assert.equal(states.at(-1),'STOPPED');
        delete global.window;
    }
});

test('resource subscriptions wait for a visible pending snapshot and close on session abort', async () => {
    const {createInteraction} = await core;
    const session = new AbortController();
    const events = [];
    const client = createInteraction({}, true, url => (refresh, controls) => {
        events.push(url);
        controls.onStatus('SUBSCRIBED');
        refresh();
        return () => events.push('closed');
    }, () => session.signal);
    let count = 0;
    await assert.rejects(client.executeAndAwait({
        ...options, waitPollMs: 1, resourceUrl: id => '/records/' + id, submit: async () => 'abc',
        async read() {
            events.push('read');
            if (++count === 1) return null;
            if (count === 3) session.abort();
            return {status:'pending'};
        }
    }), {name:'AbortError'});
    assert.deepEqual(events, ['read', 'read', '/records/abc', 'read', 'closed']);
});
