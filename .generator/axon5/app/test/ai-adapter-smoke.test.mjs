import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

test('the same generated Kotlin port calls a model and recovers an external Agent task after JVM restart', {
    skip: !process.env.AI_ADAPTER_SMOKE_CLASSPATH || !process.env.AI_ADAPTER_SMOKE_MIGRATION,
}, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'medol-ai-port-smoke-'));
    let models = 0;
    let submissions = 0;
    let observations = 0;
    const fixture = createServer(async (req, res) => {
        try {
            assert.equal(req.headers.authorization, 'Bearer upstream-test');
            if (req.method === 'GET') {
                assert.equal(req.url, '/executions/task-1');
                observations++;
                return res.end(JSON.stringify({executionId: 'task-1', status: 'completed', output: {documentNumber: 'AGENT-1'}}));
            }
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            const body = JSON.parse(Buffer.concat(chunks));
            if (req.url === '/model') {
                models++;
                assert.equal(body.model, 'test-model');
                assert.equal(body.tools, undefined);
                assert.deepEqual(JSON.parse(body.messages[1].content), {documentRef: 'test-document'});
                return res.end(JSON.stringify({choices: [{finish_reason: 'stop', message: {content: '{"documentNumber":"MODEL-1"}'}}]}));
            }
            submissions++;
            assert.equal(req.url, '/executions');
            assert.equal(body.operation, 'ExtractDocumentFields@v1');
            assert.deepEqual(body.input, {documentRef: 'test-document'});
            if (body.invocationId.endsWith('000000000003')) return req.socket.destroy();
            res.end(JSON.stringify({invocationId: body.invocationId, executionId: 'task-1', status: 'accepted'}));
        } catch (error) {
            res.statusCode = 500;
            res.end(error.message);
        }
    });
    t.after(async () => {
        if (fixture.listening) await new Promise(resolve => fixture.close(resolve));
        await rm(directory, {recursive: true, force: true});
    });
    fixture.listen(0, '127.0.0.1');
    await once(fixture, 'listening');
    const base = `http://127.0.0.1:${fixture.address().port}`;
    for (const phase of ['dispatch', 'resume']) {
        await promisify(execFile)('java', ['--class-path', process.env.AI_ADAPTER_SMOKE_CLASSPATH,
            fileURLToPath(new URL('./AiAdapterSmoke.java', import.meta.url)), base, join(directory, 'invocations'),
            process.env.AI_ADAPTER_SMOKE_MIGRATION, phase], {timeout: 25000});
    }
    assert.deepEqual([models, submissions, observations], [1, 2, 1]);
});
