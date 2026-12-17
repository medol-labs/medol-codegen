const assert = require('node:assert/strict');
const test = require('node:test');
const {buildFrontendModel} = require('../model-builder');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const ejs = require('ejs');

test('binding form offers the directory only for the exported local inference entry', () => {
    const context = 'ModelInference';
    const fields = [{name:'bindingId', type:'UUID', idAttribute:true, technicalAttribute:true},
        {name:'providerKey', type:'String'}, {name:'capabilityId', type:'UUID'}];
    const inference = {context, command:'DefineBinding', entry:'DefineIntegratedBinding', inputs:['capabilityId','modelRevisionId']};
    const source = {
        domain:'Demo', contexts:[{name:context, title:context}], aggregates:[], transitions:[],
        capabilityImports:[{name:'ModelIntegration'}, {name:context}],
        deployments:[{name:'Support', contexts:[context,'ModelIntegration']}],
        modelIntegration:{deployments:[{name:'Support', inference}]},
        slices:[{id:'define', name:'DefineBinding', title:'Define Binding', context, chapter:context,
            commands:[{id:'cmd', name:'DefineBinding', title:'Define Binding', concept:'InferenceBinding',
                startsLifecycle:true, fields, dependencies:[{id:'evt',direction:'OUTBOUND',elementType:'EVENT'}]}],
            events:[{id:'evt',title:'Binding Defined',fields,dependencies:[
                {id:'cmd',direction:'INBOUND',elementType:'COMMAND'}, {id:'view',direction:'OUTBOUND',elementType:'READMODEL'}]}],
            readmodels:[{id:'view',title:'Inference Binding Catalog', listElement:true,fields,
                dependencies:[{id:'evt',direction:'INBOUND',elementType:'EVENT'}]}]}]
    };
    function render() {
        const resource = buildFrontendModel(source).resources[0];
        return ejs.render(readFileSync(join(__dirname,'../templates/src/pages/command-form.tsx.tpl'),'utf8'),
            {resource,command:resource.createCommand});
    }
    assert.match(render(), /directory \? "DefineIntegratedBinding" : "defineBinding"/);
    assert.match(render(), /inferencebinding\/models\?mode=/);
    const limits = {name:'Limits', kind:'object', fields:[{name:'timeoutSeconds', type:'Int'}]};
    source.valueTypes = [{name:'Policy', kind:'object', fields:[{name:'limits', type:'Limits', valueType:limits}]}];
    fields.push({name:'policy', type:'Policy'});
    const form = render();
    assert.match(form, /name="policy\.limits\.timeoutSeconds"/);
    assert.doesNotMatch(form, /name="policy\.limits"/);
    source.modelIntegration.deployments[0].name = 'Other';
    assert.doesNotMatch(render(), /DefineIntegratedBinding/);
});

test('directory enum wire values match Axon in schemas, arrays and nested endpoints', () => {
    const {buildDomainModel, withResolvedValueTypes} = require('../domain-model');
    const actions = {name:'ModelAction',context:'ModelIntegration',kind:'enum',values:['Invoke','Submit']};
    const source = {capabilityImports:[{name:'ModelIntegration'}],valueTypes:[actions,
        {name:'ModelEndpoint',kind:'object',fields:[{name:'action',type:'ModelAction'}]}],
        slices:[{commands:[{fields:[{name:'supportedActions',type:'ModelAction',cardinality:'Multiple'}]}]}]};
    const resolved = withResolvedValueTypes(source);
    assert.deepEqual(resolved.valueTypes[1].fields[0].valueType.values,['INVOKE','SUBMIT']);
    assert.deepEqual(resolved.slices[0].commands[0].fields[0].valueType.values,['INVOKE','SUBMIT']);
    assert.match(buildDomainModel({...source,slices:[]}).valueTypes[0].schema,/INVOKE/);
    assert.deepEqual(withResolvedValueTypes({...source,capabilityImports:[]}).valueTypes[0].values,['Invoke','Submit']);
});
