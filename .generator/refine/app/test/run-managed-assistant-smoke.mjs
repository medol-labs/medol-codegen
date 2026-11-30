// Generate medol/examples/agent-assistants.medol and run npm ci in agent-service first.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const root=pathToFileURL(resolve(process.argv[2] ?? '.', 'agent-service')+'/');
const json=async path=>JSON.parse(await readFile(new URL(path,root),'utf8'));
const {createAgentHandler}=await import(new URL('handler.mjs',root));
const {fakeText}=await import(new URL('node_modules/@tanstack/ai/dist/esm/testing.js',root));
const {chat}=await import(new URL('node_modules/@tanstack/ai/dist/esm/index.js',root));
const manifest=await json('../src/ai/capabilities.generated.json');
const knowledge=await json('model-knowledge.generated.json');
const adapter=fakeText();
let rows=[], last;
const handler=createAgentHandler({manifest,knowledge,configuration:{enabled:false,profiles:[]},adapter,
  authenticate:async()=>({id:'fixture-user'}),loadManaged:async()=>rows,
  runChat:options=>{last=options;return chat(options);}});
const profiles=async()=> (await (await handler(new Request('http://fixture/api/agent/profiles'))).json()).profiles;
const ask=id=>handler(new Request('http://fixture/api/agent/chat',{method:'POST',body:JSON.stringify({
  assistantId:id,threadId:crypto.randomUUID(),runId:crypto.randomUUID(),messages:[{id:'question',role:'user',content:'Explain order placement'}],
  tools:[],context:[],state:{},forwardedProps:{},
})}));
const model='BusinessModelAssistant', ops='SalesOperationsAssistant';
assert.deepEqual(await profiles(),[]);
assert.equal((await ask(model)).status,403);
rows=[{assistantName:model,enabled:true,grantedCapabilities:[]}];
adapter.setResponses([{text:'Sales.PlaceOrder emits OrderPlaced.'}]);
const answer=await ask(model);
assert.equal(answer.status,200);
assert.match(await answer.text(),/TEXT_MESSAGE_CONTENT/);
assert.match(last.systemPrompts.join(' '),/Sales\.PlaceOrder/);
assert.deepEqual(last.tools,[]);
const row={assistantName:ops,enabled:true,grantedCapabilities:['query:Sales.OrderCatalog#orderId']};
rows.push(row);
const query=manifest.capabilities.find(c=>c.reference.context==='Sales'&&c.kind==='query');
assert.deepEqual((await profiles()).find(p=>p.id===ops).queryFields,{[query.id]:['orderId']});
const toolNames=async()=>{
  adapter.setResponses([{text:'Acknowledged.'}]);
  const response=await ask(ops);
  assert.equal(response.status,200);
  await response.text();
  return last.tools.map(t=>t.name);
};
assert.ok((await toolNames()).includes(query.id));
row.grantedCapabilities=[];
assert.ok(!(await toolNames()).includes(query.id));
row.enabled=false;
assert.equal((await ask(ops)).status,403);
console.log('Managed assistant smoke passed: enable, model knowledge, SSE, query grant, revoke, disable.');
