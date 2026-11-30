const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {applicationWriterMethods} = require('../application-writer');

function generatorForDeployment(currentDeployment) {
    return {
        fullModel: {
            capabilityImports: [{name: 'IdentityAccessManagement'}],
            contexts: [{name: 'IdentityAccessManagement'}],
            deployments: [
                {name: 'Support', contexts: [{name: 'DictionaryMaintenance'}, {name: 'IdentityAccessManagement'}]},
                {name: 'RuntimeAgent', contexts: [{name: 'RuntimeAgentOperations'}, {name: 'IdentityAccessManagement'}]},
                {name: 'Platform', contexts: [{name: 'TrainingOrchestration'}]}
            ]
        },
        model: {
            contexts: currentDeployment.contexts
        },
        currentDeployment
    };
}

test('writes embedded IAM artifacts for every deployment that includes IAM', () => {
    assert.equal(
        applicationWriterMethods._shouldWriteIamIntoCurrentModule.call(generatorForDeployment({
            name: 'Support',
            contexts: [{name: 'DictionaryMaintenance'}, {name: 'IdentityAccessManagement'}]
        })),
        true
    );
    assert.equal(
        applicationWriterMethods._shouldWriteIamIntoCurrentModule.call(generatorForDeployment({
            name: 'RuntimeAgent',
            contexts: [{name: 'RuntimeAgentOperations'}, {name: 'IdentityAccessManagement'}]
        })),
        true
    );
    assert.equal(
        applicationWriterMethods._shouldWriteIamIntoCurrentModule.call(generatorForDeployment({
            name: 'Platform',
            contexts: [{name: 'TrainingOrchestration'}]
        })),
        false
    );
});

test('packages project-supplied active dictionary entries only in the dictionary deployment', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dictionary-seed-'));
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));
    const active = {valueCode: 'CURRENT'};
    fs.writeFileSync(path.join(root, 'seed.json'), JSON.stringify({
        dictionaries: [{dictionaryCode: 'EXAMPLE', values: [active, {valueCode: 'LEGACY', active: false}]}]
    }));
    const writes = new Map();
    for (const dictionaryOwner of [true, false]) {
        writes.clear();
        const generator = generatorForDeployment({contexts: [
            {name: 'IdentityAccessManagement'}, ...(dictionaryOwner ? [{name: 'DictionaryMaintenance'}] : [])
        ]});
        generator.model.rootPackage = 'example';
        generator.workspace = {root, config: {generators: {axon5: {dictionarySeed: 'seed.json'}}}};
        generator.destinationPath = value => value;
        generator.templatePath = value => value;
        generator.fs = {write: (name, value) => writes.set(name, value), copy() {}, copyTpl() {}};
        applicationWriterMethods._writeIamArtifacts.call(generator, {modulePath: 'module', migrationFileName: 'migration.sql'});
        const seed = writes.get('module/src/main/resources/dictionary/bootstrap/dictionary-seed.json');
        if (dictionaryOwner) assert.deepEqual(JSON.parse(seed).dictionaries[0].values, [active]);
        else assert.equal(seed, undefined);
    }
});
