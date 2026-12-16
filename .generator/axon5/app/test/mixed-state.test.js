const test = require('node:test');
const assert = require('node:assert/strict');
const {isSelfTransition} = require('../model-helpers');

test('only skip assignments when every possible source equals the target', () => {
    const same = {from: 'Open', to: 'Open'};
    assert.equal(isSelfTransition(same), true);
    assert.equal(isSelfTransition({...same, fromStates: ['Open', 'Paused']}), false);
    assert.equal(isSelfTransition({...same, fromStates: ['Paused', 'Open']}), false);
    assert.equal(isSelfTransition({to: 'Open'}), false);
});
