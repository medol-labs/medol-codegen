const operationsInputs = require('../../operations/app/project-inputs');

module.exports = context => {
    if (['requirements', 'documentation'].includes(context.settings.mode)) return;
    operationsInputs(context);
    const {settings, required} = context;
    required(settings.docsInput ?? settings.input);
    required(settings.medolDocs);
    required(settings.wordTemplate ?? settings.word?.template);
};
